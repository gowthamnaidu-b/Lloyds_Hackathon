// Split document text into overlapping chunks for retrieval. Chunks keep their page number
// so answers can cite "policy schedule, page 3".

const TARGET = 900; // characters per chunk (~200 tokens)
const OVERLAP = 150; // carried over so a sentence split across chunks is still findable

function normalise(text) {
  return String(text ?? "")
    .replace(/\r/g, "")
    .replace(/[ \t\f\v ]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Break one page's text into pieces of at most `target` chars, preferring paragraph/sentence ends. */
function splitPage(text, target) {
  const pieces = [];
  let rest = text;
  while (rest.length > target) {
    const window = rest.slice(0, target);
    let cut = Math.max(window.lastIndexOf("\n\n"), window.lastIndexOf("\n"));
    if (cut < target * 0.5) cut = Math.max(window.lastIndexOf(". "), window.lastIndexOf("; "));
    if (cut < target * 0.5) cut = window.lastIndexOf(" ");
    if (cut < target * 0.3) cut = target;
    pieces.push(rest.slice(0, cut + 1).trim());
    rest = rest.slice(cut + 1);
  }
  if (rest.trim()) pieces.push(rest.trim());
  return pieces;
}

/**
 * @param {{ page?: number, section?: string, text: string }[]} units  pages or sections of one document
 * @returns {{ text: string, page: number|null, section: string|null, ord: number }[]}
 */
export function chunkDocument(units, { target = TARGET, overlap = OVERLAP } = {}) {
  const chunks = [];
  for (const u of units) {
    const text = normalise(u.text);
    if (text.length < 20) continue; // blank or near-blank pages
    const pieces = splitPage(text, target);
    pieces.forEach((p, i) => {
      // Prefix the tail of the previous piece (same page) so context carries over.
      const prev = i > 0 ? pieces[i - 1].slice(-overlap) : "";
      const lead = prev ? `${prev.slice(prev.indexOf(" ") + 1)} ` : "";
      chunks.push({ text: `${lead}${p}`.trim(), page: u.page ?? null, section: u.section ?? null, ord: chunks.length });
    });
  }
  return chunks;
}
