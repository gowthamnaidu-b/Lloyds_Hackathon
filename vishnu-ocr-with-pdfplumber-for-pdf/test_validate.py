from datetime import date

from validate import (
    AADHAAR_MASK, mask_aadhaar, parse_amount, parse_date, parse_percent,
    cross_check, validate_extraction, validate_phone, validate_policy_number,
)

TODAY = date(2026, 12, 9)


def test_phone():
    assert validate_phone("98765 43210") == "9876543210"
    assert validate_phone("+91-98765-43210") == "9876543210"
    assert validate_phone("919876543210") == "9876543210"
    assert validate_phone("5876543210") is None      # must start 6-9
    assert validate_phone("98765") is None
    assert validate_phone(None) is None


def test_dates():
    assert parse_date("01/04/2026") == "2026-04-01"   # day first
    assert parse_date("1 April 2026") == "2026-04-01"
    assert parse_date("01-Apr-2026") == "2026-04-01"
    assert parse_date("2026-04-01") == "2026-04-01"
    assert parse_date("sometime") is None


def test_amounts():
    assert parse_amount("₹5,00,000") == 500000
    assert parse_amount("Rs. 5,00,000/-") == 500000
    assert parse_amount("1250.50") == 1250.5
    assert parse_amount("five lakh") is None
    assert parse_percent("10%") == 10
    assert parse_percent("150") is None


def test_policy_number():
    assert validate_policy_number(" POL-123/45 ") == "POL-123/45"
    assert validate_policy_number("POL 123") is None
    assert validate_policy_number("  ") is None


def test_aadhaar_masking():
    assert mask_aadhaar("ID 2345 6789 0123 end") == f"ID {AADHAAR_MASK} end"
    assert mask_aadhaar("234567890123") == AADHAAR_MASK
    assert mask_aadhaar("+919876543210") == "+919876543210"  # phone kept
    assert mask_aadhaar("0123 4567 8901") == "0123 4567 8901"  # Aadhaar never starts 0/1


def test_clean_record_has_no_flags():
    rec, notes = validate_extraction({
        "document_type": "private_policy", "policy_or_card_number": "POL123",
        "insurer_or_scheme": "Demo Insurer", "phone": "98765 43210", "policy_start": "01/01/2026", "policy_end": "31/12/2027",
        "sum_insured": "₹5,00,000", "co_pay_percent": "10%",
    }, today=TODAY)
    assert rec["needs_review"] == [] and notes == {}
    assert rec["phone"] == "9876543210"
    assert rec["policy_end"] == "2027-12-31"
    assert rec["sum_insured"] == 500000 and rec["co_pay_percent"] == 10


def test_bad_values_are_flagged_not_fixed():
    rec, notes = validate_extraction({
        "document_type": "private_policy", "policy_or_card_number": "POL 123",
        "phone": "12345", "sum_insured": "lots", "policy_start": "garbage",
    }, today=TODAY)
    for field in ("policy_or_card_number", "phone", "sum_insured", "policy_start"):
        assert field in rec["needs_review"]
    assert rec["phone"] == "12345" and rec["sum_insured"] == "lots"  # untouched


def test_end_before_start_and_expired():
    rec, _ = validate_extraction({
        "document_type": "private_policy", "policy_or_card_number": "P1",
        "policy_start": "01/01/2026", "policy_end": "01/01/2025"}, today=TODAY)
    assert "policy_end" in rec["needs_review"]
    rec, notes = validate_extraction({
        "document_type": "private_policy", "policy_or_card_number": "P1",
        "policy_start": "01/01/2025", "policy_end": "31/12/2025"}, today=TODAY)
    assert "policy_end" in rec["needs_review"] and "expired" in notes["policy_end"]


def test_model_review_flags_kept_and_missing_number_flagged():
    rec, _ = validate_extraction({"document_type": "other", "needs_review": ["policyholder_name"]},
                                 today=TODAY)
    assert "policyholder_name" in rec["needs_review"]
    assert "policy_or_card_number" in rec["needs_review"]


def test_aadhaar_masked_in_output_and_policy_number_flagged():
    rec, _ = validate_extraction({"document_type": "other", "policy_or_card_number": "234567890123",
                                  "policyholder_name": "A 2345 6789 0123"}, today=TODAY)
    assert AADHAAR_MASK in rec["policyholder_name"]
    assert "policy_or_card_number" in rec["needs_review"]


def test_shape_is_forced_to_schema():
    rec, _ = validate_extraction({"insured_members": "bad", "exclusions": None, "junk": 1}, today=TODAY)
    assert rec["insured_members"] == [] and rec["exclusions"] == [] and "junk" not in rec


def test_required_fields_flagged_when_missing():
    rec, notes = validate_extraction({"document_type": "private_policy"}, today=TODAY)
    for f in ("policy_or_card_number", "insurer_or_scheme", "phone"):
        assert f in rec["needs_review"] and "required" in notes[f]


def test_low_confidence_flagged_but_good_confidence_not():
    base = {"document_type": "private_policy", "policy_or_card_number": "P1",
            "insurer_or_scheme": "X", "phone": "9876543210", "plan_name": "Gold"}
    rec, notes = validate_extraction(base, today=TODAY, confidence={"plan_name": 0.55, "phone": 0.99})
    assert rec["needs_review"] == ["plan_name"] and "0.55" in notes["plan_name"]
    rec, notes = validate_extraction(base, today=TODAY, confidence={"plan_name": 0.4},
                                     evidence_notes={"plan_name": "value not found in the source text"})
    assert notes["plan_name"] == "value not found in the source text"


def test_policy_type_and_premium():
    rec, _ = validate_extraction({"policy_type": "motor", "premium": "abc"}, today=TODAY)
    assert "policy_type" in rec["needs_review"] and "premium" in rec["needs_review"]
    rec, _ = validate_extraction({"policy_type": "health", "premium": "₹12,500"}, today=TODAY)
    assert "policy_type" not in rec["needs_review"] and rec["premium"] == 12500


def test_cross_check_catches_punctuation_and_amount_differences():
    rec = {"policy_or_card_number": "DEMOHLT/2026/00125", "sum_insured": 500, "phone": "9876543210",
           "policy_start": "2026-01-01"}
    other = {"policy_or_card_number": "DEMO/HLT/2026/00125", "sum_insured": "Rs. 5,00,000/-",
             "phone": "+91 98765 43210", "policy_start": "01/01/2026"}
    out = cross_check(rec, other)
    assert set(out) == {"policy_or_card_number", "sum_insured"}  # phone and date agree after normalising


def test_cross_check_ignores_fields_one_side_did_not_read():
    assert cross_check({"policy_or_card_number": "A1", "phone": None}, {"policy_or_card_number": None,
                                                                         "phone": "9876543210"}) == {}


def test_ambiguous_dot_amounts_are_not_guessed():
    assert parse_amount("5,00.000") is None      # OCR misread of 5,00,000
    assert parse_amount("500.000") is None
    assert parse_amount("1250.50") == 1250.5     # two decimals is a normal amount
    rec, _ = validate_extraction({"sum_insured": "500.000"}, today=TODAY)
    assert "sum_insured" in rec["needs_review"] and rec["sum_insured"] == "500.000"


def test_model_raised_flags_get_an_explanation():
    rec, notes = validate_extraction({"document_type": "other", "needs_review": ["plan_name"]}, today=TODAY)
    assert "plan_name" in rec["needs_review"] and "extraction model" in notes["plan_name"]
