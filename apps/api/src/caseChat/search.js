// Hybrid retrieval over one case's chunks:
//   semantic  = cosine similarity of Gemini embeddings (works across EN / TE / HI)
//   lexical   = BM25 over words (exact terms like "co-pay", "UIN", numbers; and the fallback
//               when embeddings are unavailable because of free-tier quota)
// Both are scaled to 0..1 and blended. Search is always scoped to ONE case (FR-CTX-5).

const STOP = new Set("a an the of to in on for and or is are was be by with as at from this that it its your you my our we what which who how when where does do did can will shall under any all not no".split(" "));

export function tokenize(text) {
  return String(text ?? "")
    .toLowerCase()
    .normalize("NFKC")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t && (t.length > 1 || /\d/.test(t)) && !STOP.has(t));
}

export function cosine(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

function bm25Scores(chunks, query, k1 = 1.4, b = 0.75) {
  const q = [...new Set(tokenize(query))];
  if (!q.length || !chunks.length) return chunks.map(() => 0);
  const docs = chunks.map((c) => tokenize(c.text));
  const avg = docs.reduce((s, d) => s + d.length, 0) / docs.length || 1;
  const df = new Map(q.map((t) => [t, docs.filter((d) => d.includes(t)).length]));
  return docs.map((d) => {
    const tf = new Map();
    for (const t of d) if (df.has(t)) tf.set(t, (tf.get(t) ?? 0) + 1);
    let s = 0;
    for (const t of q) {
      const f = tf.get(t);
      if (!f) continue;
      const idf = Math.log(1 + (docs.length - df.get(t) + 0.5) / (df.get(t) + 0.5));
      s += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * d.length) / avg)));
    }
    return s;
  });
}

/**
 * @param {{ id, text, vector?: number[], docId }[]} chunks
 * @param {{ query: string, queryVector?: number[]|null, k?: number, perDoc?: number }} opts
 * @returns ranked chunks with { score, semantic, lexical }
 */
export function hybridSearch(chunks, { query, queryVector = null, k = 6, perDoc = 4, semanticWeight = 0.7, minScore = 0.12 }) {
  if (!chunks.length) return [];
  const lex = bm25Scores(chunks, query);
  const lexMax = Math.max(...lex) || 1;
  const useSemantic = Boolean(queryVector) && chunks.some((c) => c.vector);
  const sem = chunks.map((c) => (useSemantic && c.vector ? Math.max(0, cosine(queryVector, c.vector)) : 0));
  // Cosine for related text sits ~0.5–0.8; stretch the range so it is comparable with BM25.
  const semMax = Math.max(...sem) || 1;
  const semMin = Math.min(...sem.filter((x) => x > 0), semMax);
  const w = useSemantic ? semanticWeight : 0;

  const scored = chunks.map((c, i) => {
    const s = useSemantic && c.vector ? (sem[i] - semMin * 0.9) / (semMax - semMin * 0.9 || 1) : 0;
    const l = lex[i] / lexMax;
    return { ...c, semantic: sem[i], lexical: lex[i], score: w * s + (1 - w) * l };
  });
  scored.sort((a, b) => b.score - a.score);

  // Keep a few documents in play: at most `perDoc` chunks from one document.
  const out = [];
  const per = new Map();
  for (const c of scored) {
    if (c.score < minScore) break;
    const n = per.get(c.docId) ?? 0;
    if (n >= perDoc) continue;
    per.set(c.docId, n + 1);
    out.push(c);
    if (out.length >= k) break;
  }
  return out;
}
