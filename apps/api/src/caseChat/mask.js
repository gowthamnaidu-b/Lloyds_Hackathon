// PII minimisation for text sent to AI providers (FR-AIG-5): mobile numbers, Aadhaar-like
// numbers and the case's known policy/member numbers become placeholders such as <MOBILE_1>,
// and are put back in the reply. Placeholders are stable per case, so the same number always
// gets the same placeholder in documents, questions and history.

const PATTERNS = [
  { kind: "MOBILE", re: /(?<![\d])(?:\+?91[\s-]?)?[6-9]\d{4}[\s-]?\d{5}(?!\d)/g },
  { kind: "AADHAAR", re: /(?<!\d)[2-9]\d{3}[\s-]?\d{4}[\s-]?\d{4}(?!\d)/g },
];

const squash = (s) => String(s).replace(/[\s-]/g, "");

/**
 * @param {Record<string,string>} map  persisted placeholder -> original value (mutated)
 * @param {{ kind: string, value: string }[]} known  identifiers known for this case (policy no., member id)
 */
export function createMasker(map = {}, known = []) {
  const byValue = new Map(Object.entries(map).map(([ph, v]) => [squash(v), ph]));
  const counters = {};
  for (const ph of Object.keys(map)) {
    const m = ph.match(/^<([A-Z]+)_(\d+)>$/);
    if (m) counters[m[1]] = Math.max(counters[m[1]] ?? 0, Number(m[2]));
  }
  const placeholderFor = (kind, value) => {
    const key = squash(value);
    if (byValue.has(key)) return byValue.get(key);
    counters[kind] = (counters[kind] ?? 0) + 1;
    const ph = `<${kind}_${counters[kind]}>`;
    map[ph] = value;
    byValue.set(key, ph);
    return ph;
  };
  const knownValues = known.filter((k) => k.value && String(k.value).trim().length >= 5).sort((a, b) => String(b.value).length - String(a.value).length);

  function mask(text) {
    let s = String(text ?? "");
    for (const k of knownValues) {
      const v = String(k.value).trim();
      if (s.includes(v)) s = s.split(v).join(placeholderFor(k.kind, v));
    }
    for (const { kind, re } of PATTERNS) s = s.replace(re, (m) => placeholderFor(kind, m.trim()));
    return s;
  }

  function unmask(text) {
    return String(text ?? "").replace(/<([A-Z]+)_(\d+)>/g, (ph) => map[ph] ?? ph);
  }

  /** For streams: feed chunks, get text that is safe to emit (holds back a partial "<MOB…"). */
  function createStreamUnmasker() {
    let carry = "";
    return {
      push(chunk) {
        const s = carry + chunk;
        const open = s.lastIndexOf("<");
        if (open !== -1 && !s.slice(open).includes(">") && s.length - open <= 16) {
          carry = s.slice(open);
          return unmask(s.slice(0, open));
        }
        carry = "";
        return unmask(s);
      },
      flush() {
        const out = unmask(carry);
        carry = "";
        return out;
      },
    };
  }

  return { mask, unmask, createStreamUnmasker, map };
}
