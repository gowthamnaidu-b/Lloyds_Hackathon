// Keeps personal identifiers out of everything that leaves the server during research
// (FR-POL-5, NFR-SEC-4d): web search queries, fetched URLs and the agent prompt.
// The LLM is never told the policy number or mobile; this guard is the second line of
// defence in case they leak in through a staff-typed plan name or a model mistake.

const compact = (s) => String(s ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");

const GENERIC_PATTERNS = [
  { kind: "mobile_number", re: /(?<!\d)(?:\+?91[\s-]?)?[6-9]\d{4}[\s-]?\d{5}(?!\d)/ },
  { kind: "aadhaar_like_number", re: /(?<!\d)[2-9]\d{3}[\s-]?\d{4}[\s-]?\d{4}(?!\d)/ },
];

export function createPiiGuard({ policyNumber, mobile } = {}) {
  const secrets = [];
  if (policyNumber) secrets.push({ kind: "policy_number", raw: String(policyNumber), compact: compact(policyNumber) });
  if (mobile) secrets.push({ kind: "mobile_number", raw: String(mobile), compact: compact(mobile) });

  /** Returns a list of identifier kinds found in `text` (empty = clean). */
  function check(text) {
    const s = String(text ?? "");
    const found = new Set();
    const upper = s.toUpperCase();
    const squashed = compact(s);
    for (const sec of secrets) {
      if (!sec.compact) continue;
      // Separator-insensitive match for longer identifiers; exact match for short ones
      // so that e.g. a 4-digit policy number does not trip on years or amounts.
      const hit = sec.compact.length >= 6 ? squashed.includes(sec.compact) : upper.includes(sec.raw.toUpperCase());
      if (hit) found.add(sec.kind);
    }
    for (const { kind, re } of GENERIC_PATTERNS) if (re.test(s)) found.add(kind);
    return [...found];
  }

  function redact(text) {
    let s = String(text ?? "");
    for (const sec of secrets) {
      if (sec.raw) s = s.split(sec.raw).join(`<${sec.kind.toUpperCase()}>`);
    }
    for (const { kind, re } of GENERIC_PATTERNS) s = s.replace(new RegExp(re.source, "g"), `<${kind.toUpperCase()}>`);
    return s;
  }

  return { check, redact };
}
