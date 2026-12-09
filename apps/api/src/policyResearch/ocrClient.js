// Bridge to the document-intake OCR service (ocr/, Python):
//   uvicorn service:app --host 127.0.0.1 --port 8001
// It returns extracted policy fields (schema_version 1.0); we map them onto the inputs the
// research / portal lookup needs. The service has no auth, so it must stay on localhost and
// only this server talks to it.

import { POLICY_TYPES } from "./input.js";

export class OcrServiceError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.code = "ocr_failed";
    this.status = status;
  }
}

/** Send the uploaded files of ONE policy to the OCR service and return its extraction JSON.
 *  mode "text" (medical reports): page text chunks only, no policy-field extraction. */
export async function extractWithOcrService(files, { baseUrl = process.env.OCR_SERVICE_URL || "http://127.0.0.1:8001", noCache = false, mode = "policy", signal, timeoutMs = 180000 } = {}) {
  const form = new FormData();
  for (const f of files) form.append("files", new Blob([f.buffer], { type: f.mimetype }), f.originalname || "document");
  const timeout = AbortSignal.timeout(timeoutMs);
  let res;
  try {
    const query = new URLSearchParams({ ...(noCache && { no_cache: "true" }), ...(mode !== "policy" && { mode }) }).toString();
    res = await fetch(`${baseUrl}/extract${query ? `?${query}` : ""}`, {
      method: "POST",
      body: form,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    if (timeout.aborted) throw new OcrServiceError("Reading the document took too long. Try fewer pages or a clearer photo.", 504);
    throw new OcrServiceError("The document reader (OCR service) is not running. Start it on port 8001.", 503);
  }
  const body = await res.json().catch(() => ({}));
  // 413 too large, 415 unsupported type, 422 unreadable: pass the service's message through.
  if (!res.ok) throw new OcrServiceError(typeof body.detail === "string" ? body.detail : `Document reader failed (HTTP ${res.status}).`, [413, 415, 422].includes(res.status) ? res.status : 502);
  return body;
}

/** Claim summary Markdown → PDF bytes, rendered by the same local service (in memory, nothing stored). */
export async function renderSummaryPdf({ markdown, title, subtitle, footer }, { baseUrl = process.env.OCR_SERVICE_URL || "http://127.0.0.1:8001", signal, timeoutMs = 30000 } = {}) {
  const timeout = AbortSignal.timeout(timeoutMs);
  let res;
  try {
    res = await fetch(`${baseUrl}/render/summary-pdf`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ markdown: markdown.slice(0, 20000), title, subtitle: subtitle.slice(0, 300), footer: footer.slice(0, 400) }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new OcrServiceError("The PDF maker (OCR service) is not running. Start it with npm run ocr.", 503);
  }
  if (!res.ok) throw new OcrServiceError(`Could not make the PDF (HTTP ${res.status}).`, 502);
  return Buffer.from(await res.arrayBuffer());
}

const str = (v) => (v === null || v === undefined ? "" : String(v).trim());

/** Map OCR fields onto research inputs. Only the provider is needed; the rest are hints. */
export function researchInputFromExtraction(x = {}) {
  const type = str(x.policy_type).toLowerCase();
  return {
    provider: str(x.insurer_or_scheme),
    planName: str(x.plan_name) || null,
    policyType: POLICY_TYPES.includes(type) ? type : null,
    policyNumber: str(x.policy_or_card_number),
    mobile: str(x.phone),
  };
}

// Fields shown on the review screen, in order (FR-OCR-4). Long text (full_text_chunks) stays server-side.
const REVIEW_FIELDS = [
  "insurer_or_scheme", "plan_name", "policy_type", "policy_or_card_number", "phone", "policyholder_name", "insured_members",
  "sum_insured", "policy_start", "policy_end", "premium", "nominee", "member_id", "tpa_name", "helpline_number",
  "room_rent_limit", "co_pay_percent", "waiting_periods", "exclusions", "document_type",
];

/** What the browser gets: fields with confidence / review flags, minus the raw document text. */
export function reviewView(x = {}) {
  const flagged = new Set(x.needs_review ?? []);
  return {
    schema_version: x.schema_version,
    source: x.source,
    pages: x.pages,
    cached: Boolean(x.cached),
    run_id: x.run_id ?? null,
    warnings: x.warnings ?? [],
    fields: REVIEW_FIELDS.filter((k) => k in x).map((k) => ({
      key: k,
      value: x[k],
      confidence: x.confidence?.[k] ?? null,
      needs_review: flagged.has(k),
      note: x.validation_notes?.[k] ?? null,
      cross_check: x.cross_check?.[k] ?? null,
    })),
    needs_review: [...flagged],
    model_versions: x.model_versions ?? null,
    text_chunks: Array.isArray(x.full_text_chunks) ? x.full_text_chunks.length : 0,
  };
}
