# Document intake (policy OCR + extraction)

Reads English insurance policy PDFs and photos and returns structured fields for the SRS review screen
(FR-OCR-1..5). Runs as a CLI, a Python function, or a small HTTP service the Node/Express API calls.

## How it works
```
text PDF ──► pdfplumber (text + tables) ───────────────┐
scan/photo ► preprocess ► OCR model (RapidOCR, then     │
             Tesseract) ► text + per-box confidence ────┤
                                                        ▼
                       chat model (Groq) ► JSON schema ► evidence check ► validation (plain code)
                                                        ▲
photo/scan only: vision model reads the image too ──────┘ (second opinion on key fields)
```
- **PDF text:** pdfplumber, one text per page in reading order. Each table is written once, as `cell | cell` rows where it
  sits on the page (the raw text layer runs table columns together; appending the table again doubled the content).
- **OCR model:** RapidOCR (PaddleOCR models on ONNX; `rapidocr-onnxruntime` on Python ≤ 3.12, `rapidocr` 3.x on newer).
  pip-only, runs locally, ~3 s per page, gives a confidence per text box. Tesseract is used if RapidOCR is unavailable.
  If no OCR engine works, the Groq vision model reads the image for the fields AND transcribes it (`vision_transcript`),
  so its text can still be searched in the chat. A photo uploaded together with a PDF (a card + a benefits sheet) is
  transcribed and joins the PDF's text; its values get confidence 0.75 and go to `needs_review`.
- **Chunks:** `full_text_chunks` are ≤ 1,500 chars, cut at real section headings (numbered titles, SECTION/PART/ANNEXURE,
  known names such as Exclusions); the heading stays in the chunk text. ALL-CAPS names and places are not headings.
- **Chat model:** `TEXT_MODEL`, then `TEXT_MODEL_FALLBACK` on error or invalid JSON twice (retries 429 with backoff, retries Groq `json_validate_failed`).
- **Evidence check:** each extracted value is looked up in the source text. Its confidence is the OCR confidence of the matching
  boxes; a value that cannot be found is 0.4 (misread or invented). Numbers must match a *whole* number (`500` does not match `5,00,000`).
- **Vision cross-check** (`VISION_CROSSCHECK`, photos/scans only): the vision model reads the same pages. If it disagrees on
  policy number, member ID, phone, amounts or dates, the field goes to `needs_review` and the note shows both readings.
  This catches OCR mistakes the OCR is confident about (e.g. a dropped `/`).
- **Validation (code, not the LLM):** phone, dates (day-first), amounts, policy number, policy type, required fields, Aadhaar masking.
  Failing values are left as extracted and flagged, never silently fixed.
- Several files of one policy (3 photos, or a PDF + a photo) are merged into **one** extraction. Results are cached by file hash.

## Setup
```bash
cd ocr
python -m venv .venv
.venv\Scripts\activate            # Windows   (source .venv/bin/activate on Linux/macOS)
pip install -r requirements.txt
echo GROQ_API_KEY=your_key > .env # git-ignored
```
Tesseract is optional (RapidOCR needs nothing else installed).

## Use
```bash
python extract.py policy.pdf
python extract.py page1.jpg page2.jpg --no-chunks     # several photos of ONE policy
python -m pytest                                      # 55 tests, Groq mocked, synthetic documents only
uvicorn service:app --host 127.0.0.1 --port 8001      # HTTP service
```
```js
// from the Express API (Node 18+)
const form = new FormData();
for (const f of files) form.append("files", new Blob([f.buffer]), f.originalname);
const res = await fetch("http://127.0.0.1:8001/extract", { method: "POST", body: form });
const extraction = await res.json();   // store as an `extraction` row, show the review screen
```
`POST /render/summary-pdf` `{markdown, title, subtitle, footer}` returns the claim summary as an A4 PDF, built in memory
(MuPDF shapes Telugu / Hindi / Tamil / Kannada with its own Noto fonts; text is escaped, never treated as HTML).
`POST /extract?mode=text` (used for medical reports) returns only `full_text_chunks`, `source`, `pages` and `warnings`:
no policy-field extraction and no Groq text call. `POST /extract` returns 415 (unsupported type), 413 (file > 20 MB), 422 (bad input / nothing readable). The service has no
authentication: keep it on localhost. Uploads go to a temp folder and are deleted before the response.

## Output (schema_version 1.0)
| Key | Meaning | SRS |
|---|---|---|
| schema fields (`policy_or_card_number`, `insurer_or_scheme`, `phone`, `sum_insured`, `policy_start/end`, `plan_name`, `policy_type`, `premium`, `nominee`, `helpline_number`, `tpa_name`, `member_id`, `room_rent_limit`, `co_pay_percent`, `waiting_periods`, `exclusions`, `insured_members`, `policyholder_name`, `document_type`) | Values, normalised when valid (phone 10 digits, dates ISO, amounts numeric); `null` when not stated | FR-OCR-2 |
| `needs_review` | Fields staff must check: required and missing, failed a rule, confidence < 0.8, or cross-check disagreement | FR-OCR-3/4 |
| `confidence` | `{field: 0..1}`. Empty for the vision-only path (no OCR evidence) | FR-OCR-4, `extraction.confidence_json` |
| `field_provenance` | `{field: {source: "ocr", engine, confidence}}`; the app sets `manual` / `web_lookup` / `kb_default` | FR-POL-6 |
| `validation_notes`, `cross_check` | Why each field was flagged; what the vision model read instead | review screen |
| `model_versions` | `{ocr, llm, vision_crosscheck}` | `extraction.model_versions` |
| `cached` | `true` when the saved result for this exact file (and config) was returned: OCR and the AI were NOT run | FR-AIG-4 |
| `source`, `pages`, `warnings`, `schema_version` | `pdf_text`, `rapidocr`, `tesseract`, `vision`, or joined with `+` | |
| `full_text_chunks` | `[{section, page, text}]` for retrieval/chat | FR-CTX-2 |

Required fields (flagged when missing): policy number, provider, mobile (FR-OCR-2).
All model IDs and thresholds are in `config.py`.

## Seeing what ran
`service.py` logs each stage to the console (file sizes, OCR engine, rows/chars/confidence, Groq model + prompt size + reply size, timings,
cache hits). It never logs document text or extracted values. Run the CLI with `python -c "import logging; logging.basicConfig(level=logging.INFO)"`
style logging or just use the service. A cache hit logs `cache  HIT ... OCR and AI models were NOT run`; pass `?no_cache=true` to force a fresh read.
The cache key = file hash(es) + a fingerprint of the config (model IDs, prompt, thresholds, cross-check flag), so config edits invalidate it.

## Compatibility with the SRS
| SRS | Status |
|---|---|
| FR-OCR-1 pipeline | **Different on purpose:** OCR model + Groq chat model (not Gemini). Preprocessing is server-side, not in-browser. Tesseract is English only |
| FR-OCR-2/3 fields and validation | Done. Per-provider policy-number regex waits for the knowledge base |
| FR-OCR-4 confidence + review | Confidence and flags are returned; **the review screen (React) is not built** |
| FR-OCR-5 merge multi-page | Done |
| FR-OCR-6 background job + progress | Not done: the call is synchronous (a photo takes roughly 5-20 s) |
| FR-AIG-4 cache by file hash | Done (local `.cache/`) |
| FR-AIG-1/2 gateway with provider fallback | Groq only. A Gemini adapter is not written |
| FR-MED medical bills | Not built |
| Telugu / Hindi documents | Out of scope for now (English only) |

## Known limitations
- **OCR confidence is not correctness.** On a tilted, blurred test photo RapidOCR dropped a `/` and read `5,00,000` as `5,00.000`
  with 0.95 confidence. The vision cross-check and the ambiguous-amount rule caught both here, but a cross-check depends on a
  *preview* model (`VISION_MODEL`) that can disappear; if it fails the extraction continues and `warnings` says so.
- RapidOCR often drops spaces between words (`DemoStarHealth`). The chat model is told to restore spacing, but names and plan
  names can still come back run together. Always have staff confirm.
- `llama-3.3-70b-versatile` returned 404 on our Groq account (2026-12-09), so `TEXT_MODEL` is `openai/gpt-oss-120b` with
  `openai/gpt-oss-20b` as fallback. Check the Groq console before relying on any model ID.
- Evidence check expects values copied as written. A reworded `waiting_periods` is flagged as "not found" even if correct.
- Dates are read day-first (`03/04/2026` is 3 April). A sideways photo without EXIF data is not auto-rotated.
- Aadhaar masking works on text, not image pixels: photos showing an Aadhaar number are still sent to Groq (vision) as-is.
  A real 12-digit policy number can be masked by mistake; it is then flagged.
- Documents and extracted fields stay local except what is sent to Groq. Free-tier prompts may be used by the provider: use
  synthetic documents. `.cache/` holds extracted fields on disk (git-ignored).
- Handwriting and other languages are untested.


## Run logs

Every extraction writes `runs/<run_id>/` (newest `RUNS_KEEP` kept; git-ignored):

| File | Content |
|---|---|
| `run.log` | timed stages: config, files, pdfplumber, OCR, prompt size, each Groq call, evidence check, cross-check |
| `summary.json` | `methods` (ran / not run + reason), `groq_calls`, per-field confidence and `found_in_source`, error if failed |
| `pdfplumber_text_N.txt`, `ocr_F_P.txt`, `groq_prompt_*.txt`, `groq_reply_*.json` | only when `RUN_LOG_CONTENT=True` (contains personal data) |

The extraction JSON also carries `run_id` and `methods`; a cache hit gets its own run with `cached_from_run`.
HTTP: `GET /runs`, `GET /runs/{run_id}`, `GET /runs/{run_id}/log`.
`python verify_not_hardcoded.py 5` runs random fictional policies through the real pipeline and compares with the known truth.
