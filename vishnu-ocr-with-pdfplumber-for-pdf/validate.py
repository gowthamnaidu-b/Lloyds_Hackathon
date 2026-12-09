"""Plain-code validation of LLM output. The LLM is never trusted for these checks.

Rule: a value that fails a check is left exactly as extracted and its field name is
added to needs_review. Nothing is silently corrected. Values that pass are only
normalised in format (e.g. phone -> 10 digits, date -> ISO).
"""
import re
from datetime import date, datetime

from config import (
    CONFIDENCE_THRESHOLD, DOCUMENT_TYPES, POLICY_TYPES, REQUIRED_FIELDS, SCHEMA_TEMPLATE,
)

AADHAAR_MASK = "[AADHAAR MASKED]"
# 12 digits, optionally grouped 4-4-4. Aadhaar never starts with 0 or 1.
# Not preceded by a digit or '+' so "+91XXXXXXXXXX" phone numbers are left alone.
_AADHAAR_RE = re.compile(r"(?<![\d+])[2-9]\d{3}[ -]?\d{4}[ -]?\d{4}(?!\d)")

_DATE_FORMATS = (
    "%Y-%m-%d", "%d/%m/%Y", "%d-%m-%Y", "%d.%m.%Y", "%d/%m/%y", "%d-%m-%y",
    "%d %b %Y", "%d-%b-%Y", "%d %B %Y", "%d-%B-%Y", "%d %b, %Y", "%d %B, %Y",
    "%b %d, %Y", "%B %d, %Y",
)


# ---------- Aadhaar masking ----------
def mask_aadhaar(text):
    """Mask 12-digit Aadhaar-like numbers in a string."""
    if not isinstance(text, str):
        return text
    return _AADHAAR_RE.sub(AADHAAR_MASK, text)


def mask_deep(obj):
    """Apply mask_aadhaar to every string inside nested dicts/lists."""
    if isinstance(obj, str):
        return mask_aadhaar(obj)
    if isinstance(obj, list):
        return [mask_deep(x) for x in obj]
    if isinstance(obj, dict):
        return {k: mask_deep(v) for k, v in obj.items()}
    return obj


# ---------- field validators: each returns the normalised value, or None if invalid ----------
def validate_phone(value):
    """10 digits starting 6-9 after removing spaces, dashes and +91."""
    if value is None:
        return None
    s = re.sub(r"[\s\-()]", "", str(value))
    if s.startswith("+91"):
        s = s[3:]
    elif len(s) == 12 and s.startswith("91"):
        s = s[2:]
    return s if re.fullmatch(r"[6-9]\d{9}", s) else None


def parse_date(value):
    """Parse common Indian date formats (day first) to ISO 'YYYY-MM-DD'; None if unparseable."""
    if value is None:
        return None
    s = str(value).strip()
    for fmt in _DATE_FORMATS:
        try:
            return datetime.strptime(s, fmt).date().isoformat()
        except ValueError:
            continue
    return None


def parse_amount(value):
    """Numeric amount; strips commas, spaces, rupee sign, Rs/INR and trailing '/-'."""
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return value
    if re.search(r"[.]\d{3}$", str(value).strip().rstrip("/-").strip()):
        return None  # '5,00.000' / '500.000': thousands separator or decimal? Do not guess.
    s = re.sub(r"(?i)rs\.?|inr|₹|/-|,|\s", "", str(value))
    if not re.fullmatch(r"\d+(\.\d+)?", s):
        return None
    f = float(s)
    return int(f) if f.is_integer() else f


def parse_percent(value):
    """Numeric percentage 0-100; strips '%'."""
    if isinstance(value, str):
        value = value.replace("%", "")
    n = parse_amount(value)
    return n if n is not None and 0 <= n <= 100 else None


def validate_policy_number(value):
    """Non-empty, no spaces inside after trimming. Returns trimmed value or None."""
    if value is None:
        return None
    s = str(value).strip()
    return s if s and not re.search(r"\s", s) else None


# ---------- whole-record validation ----------
def normalise_shape(data):
    """Force the LLM output into the schema: all keys present, right container types, no extras."""
    out = {}
    src = data if isinstance(data, dict) else {}
    for key, default in SCHEMA_TEMPLATE.items():
        val = src.get(key, default)
        if isinstance(default, list) and not isinstance(val, list):
            val = []
        out[key] = val
    members = []
    for m in out["insured_members"]:
        if isinstance(m, dict):
            members.append({k: m.get(k) for k in ("name", "relation", "dob_or_age")})
    out["insured_members"] = members
    out["exclusions"] = [str(e) for e in out["exclusions"] if e]
    out["needs_review"] = [str(f) for f in out["needs_review"]]
    if out["document_type"] not in DOCUMENT_TYPES:
        out["document_type"] = None
    return out


def validate_extraction(data, today=None, confidence=None, evidence_notes=None):
    """Return (record, notes). record['needs_review'] lists fields a human must check;
    notes maps field -> short reason (extra detail for the review UI).

    confidence: {field: 0..1 or None} from the OCR evidence check; fields below
    CONFIDENCE_THRESHOLD are flagged (SRS FR-OCR-4). evidence_notes: {field: reason}.
    """
    today = today or date.today()
    rec = normalise_shape(mask_deep(data))
    review = list(rec["needs_review"])
    # flags the extraction model raised itself ("hard to read"): keep them, and say where they came from
    notes = {f: "the extraction model marked this as hard to read or uncertain" for f in review}

    def flag(field, reason):
        if field not in review:
            review.append(field)
        notes[field] = f"{notes[field]}; {reason}" if field in notes else reason

    if rec["document_type"] is None:
        flag("document_type", "missing or not one of private_policy | govt_scheme_card | other")

    # SRS FR-OCR-2: policy number, provider and registered mobile are required.
    for field in REQUIRED_FIELDS:
        if rec[field] is None:
            flag(field, "required field not found")

    num = rec["policy_or_card_number"]
    if num is not None:
        if AADHAAR_MASK in str(num):
            flag("policy_or_card_number", "looked like a 12-digit Aadhaar number and was masked; re-enter manually")
        elif validate_policy_number(num) is None:
            flag("policy_or_card_number", "empty or contains spaces")
        else:
            rec["policy_or_card_number"] = validate_policy_number(num)

    if rec["phone"] is not None:
        ok = validate_phone(rec["phone"])
        if ok:
            rec["phone"] = ok
        else:
            flag("phone", "must be 10 digits starting with 6-9")

    if rec["policy_type"] is not None and rec["policy_type"] not in POLICY_TYPES:
        flag("policy_type", "not one of " + ", ".join(sorted(POLICY_TYPES)))

    parsed = {}
    for field in ("policy_start", "policy_end"):
        if rec[field] is None:
            continue
        iso = parse_date(rec[field])
        if iso:
            rec[field] = parsed[field] = iso
        else:
            flag(field, "could not parse date")

    if len(parsed) == 2 and parsed["policy_end"] <= parsed["policy_start"]:
        flag("policy_end", "policy end is not after policy start")
    elif "policy_end" in parsed and parsed["policy_end"] < today.isoformat():
        flag("policy_end", "policy has expired")

    for field in ("sum_insured", "premium"):
        if rec[field] is not None:
            n = parse_amount(rec[field])
            if n is None:
                flag(field, "not numeric")
            else:
                rec[field] = n

    if rec["co_pay_percent"] is not None:
        n = parse_percent(rec["co_pay_percent"])
        if n is None:
            flag("co_pay_percent", "not a number between 0 and 100")
        else:
            rec["co_pay_percent"] = n

    for field, c in (confidence or {}).items():
        if c is not None and c < CONFIDENCE_THRESHOLD and rec.get(field) not in (None, [], ""):
            flag(field, (evidence_notes or {}).get(field) or f"low confidence ({c:.2f})")

    rec["needs_review"] = review
    return rec, notes


# ---------- second-opinion comparison (OCR+chat result vs vision model result) ----------
def _strict(value):
    """Whitespace/case-insensitive only. Punctuation matters: 'DEMO/HLT' != 'DEMOHLT'."""
    return re.sub(r"\s", "", str(value)).lower()


_CROSS_FIELDS = {
    "policy_or_card_number": _strict,
    "member_id": _strict,
    "phone": validate_phone,
    "sum_insured": parse_amount,
    "premium": parse_amount,
    "policy_start": parse_date,
    "policy_end": parse_date,
}


def cross_check(record, other):
    """Compare key fields of two independent reads. Returns {field: reason} for disagreements.
    A field one side did not read is not a disagreement."""
    other = normalise_shape(mask_deep(other))
    out = {}
    for field, norm in _CROSS_FIELDS.items():
        a, b = record.get(field), other.get(field)
        if a in (None, "") or b in (None, ""):
            continue
        na = norm(a) if norm(a) is not None else _strict(a)
        nb = norm(b) if norm(b) is not None else _strict(b)
        if na != nb:
            out[field] = f"OCR read {a!r} but the vision model read {b!r}"
    return out
