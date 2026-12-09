// Turn uploads into knowledge-base chunks for one session. Policies and medical reports both go
// through the same OCR service (ocr/; reports in text-only mode), whose text chunks feed the
// embeddings. Local reading is the fallback when that service is down or returns no text
// (e.g. photos on a machine without its OCR engine):
//   PDF text layer (unpdf) → otherwise Gemini vision transcription.
// The OCR service is always called with no_cache=true: sessions store nothing.
// Every chunk is masked (mobiles, Aadhaar, policy numbers) before it is embedded.

import crypto from "node:crypto";
import { extractText, getDocumentProxy } from "unpdf";
import { extractWithOcrService } from "../policyResearch/ocrClient.js";
import { chunkDocument } from "./chunker.js";
import { createMasker } from "./mask.js";

// Policy fields we keep as structured "case facts" (always given to the LLM, no retrieval needed).
const FACT_KEYS = [
  "insurer_or_scheme", "plan_name", "policy_type", "policy_or_card_number", "policyholder_name", "insured_members", "phone",
  "sum_insured", "policy_start", "policy_end", "premium", "nominee", "member_id", "tpa_name", "helpline_number",
  "room_rent_limit", "co_pay_percent", "waiting_periods", "exclusions",
];

const isPdf = (f) => f.mimetype === "application/pdf" || /\.pdf$/i.test(f.originalname ?? "");
const hasText = (units) => units.some((u) => String(u.text ?? "").trim().length >= 20);

async function pdfPages(buffer) {
  const pdf = await getDocumentProxy(new Uint8Array(buffer));
  const { text } = await extractText(pdf, { mergePages: false });
  return text.map((t, i) => ({ page: i + 1, text: t }));
}

/** Fallback reader: PDF text layer, else Gemini vision transcription. */
export async function readLocally(file, { transcriber, signal } = {}) {
  const warnings = [];
  if (isPdf(file)) {
    const pages = await pdfPages(file.buffer).catch(() => []);
    const chars = pages.reduce((n, p) => n + p.text.trim().length, 0);
    // A real text layer has far more than ~30 characters per page; less means a scan.
    if (pages.length && chars >= Math.max(50, 30 * pages.length)) return { units: pages, method: "pdf_text", pages: pages.length, warnings };
  }
  if (!transcriber) throw Object.assign(new Error("This file needs AI transcription (scan or photo), but no Gemini key is configured."), { status: 422 });
  const text = await transcriber.transcribe(file.buffer, isPdf(file) ? "application/pdf" : file.mimetype, { signal });
  const pages = text.split("\f").map((t, i) => ({ page: i + 1, text: t }));
  if (!hasText(pages)) throw Object.assign(new Error("No readable text found in the document."), { status: 422 });
  return { units: pages, method: "ai_transcription", pages: pages.length, warnings };
}

/** Run the OCR service; returns its extraction and text units, or the reason it could not be used. */
async function viaOcr(files, ocr, signal, mode = "policy") {
  try {
    const x = await ocr(files, { signal, noCache: true, mode });
    const units = (x.full_text_chunks ?? []).map((c) => ({ page: c.page ?? null, section: c.section ?? null, text: c.text }));
    return { x, units, problem: hasText(units) ? null : "the document reader returned no text (photo or scan)" };
  } catch (err) {
    if (signal?.aborted) throw err;
    return { x: null, units: [], problem: `the document reader is unavailable (${err.message})` };
  }
}

async function localUnits(files, opts) {
  const units = [];
  for (const f of files) units.push(...(await readLocally(f, opts)).units);
  return units;
}

/** Medical report (one file): OCR-service text (no policy fields); fallback local reading. */
export async function readReport(file, { ocr = extractWithOcrService, transcriber, signal } = {}) {
  const r = await viaOcr([file], ocr, signal, "text");
  if (!r.problem) return { units: r.units, method: `ocr_service:${r.x.source ?? "?"}`, pages: r.x.pages ?? null, warnings: [] };
  const local = await readLocally(file, { transcriber, signal });
  return { ...local, warnings: [`Read locally because ${r.problem}.`] };
}

/** Policy document (one or more files of ONE policy): OCR fields + text; fallback local text. */
export async function readPolicy(files, { ocr = extractWithOcrService, transcriber, signal } = {}) {
  const r = await viaOcr(files, ocr, signal);
  const x = r.x;
  const fields = x ? Object.fromEntries(FACT_KEYS.filter((k) => x[k] !== null && x[k] !== undefined && !(Array.isArray(x[k]) && !x[k].length)).map((k) => [k, x[k]])) : null;
  const base = { fields, needs_review: x?.needs_review ?? [], confidence: x?.confidence ?? {}, pages: x?.pages ?? null };
  if (!r.problem) return { ...base, units: r.units, method: `ocr_service:${x.source ?? "?"}`, warnings: x.warnings ?? [] };
  const units = await localUnits(files, { transcriber, signal });
  return { ...base, units, method: "local_text", pages: base.pages ?? units.length, warnings: [`Text read locally because ${r.problem}.${fields ? "" : " Policy fields were not extracted."}`] };
}

/** "Page 3" says nothing about the content; real headings ("SECTION 5. EXCLUSIONS") do. */
export const sectionLabel = (section) => (section && !/^Page \d+$/.test(section) ? section : "");

/** Known identifiers of this case, so they are masked even where the regex would miss them. */
export function knownIdentifiers(c) {
  const f = c.policy?.fields ?? {};
  return [
    { kind: "POLICY", value: f.policy_or_card_number },
    { kind: "MEMBER", value: f.member_id },
  ].filter((k) => k.value);
}

/**
 * Add one document to the case knowledge base. Embedding failures (quota) do not lose the
 * document: its chunks are kept without vectors and found by keyword search.
 */
export async function addDocument(store, caseId, doc, { embedder, signal, onPolicyFields } = {}) {
  return store.update(caseId, async (c, chunks) => {
    if (doc.fields && onPolicyFields) onPolicyFields(c, doc);
    const masker = createMasker(c.pii_map, knownIdentifiers(c));
    const pieces = chunkDocument(doc.units);
    if (!pieces.length) throw Object.assign(new Error("No readable text found in the document."), { status: 422 });

    let vectors = null;
    const warnings = [...(doc.warnings ?? [])];
    if (embedder) {
      try {
        // The section heading goes into the embedded text: a chunk of exclusion items should
        // be found for "what is not covered?" even if the word "exclusion" is not in it.
        vectors = await embedder.embedDocuments(pieces.map((p) => `${doc.title}${sectionLabel(p.section) ? ` — ${p.section}` : ""}\n${masker.mask(p.text)}`), { signal });
      } catch (err) {
        if (signal?.aborted) throw err;
        warnings.push(`Embeddings unavailable (${err.status ?? err.message}); keyword search only for this document.`);
      }
    } else warnings.push("No embedding model configured; keyword search only.");

    const docId = crypto.randomUUID();
    const record = {
      id: docId,
      title: doc.title,
      kind: doc.kind,
      file_names: doc.fileNames ?? [],
      source_url: doc.sourceUrl ?? null,
      method: doc.method,
      pages: doc.pages ?? null,
      chunk_count: pieces.length,
      embedded: Boolean(vectors),
      warnings,
      added_at: new Date().toISOString(),
    };
    c.documents.push(record);
    pieces.forEach((p, i) =>
      chunks.push({ id: `${docId}:${i}`, docId, docTitle: doc.title, kind: doc.kind, page: p.page, section: p.section, heading: sectionLabel(p.section), text: p.text, vector: vectors?.[i] ?? null }),
    );
    return record;
  });
}
