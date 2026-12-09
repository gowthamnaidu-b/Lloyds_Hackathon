# Session chatbot: policy + medical reports → knowledge base → grounded answers

One **session** = one customer. Everything (extracted text, vectors, chat history) lives **only in server
memory** and is dropped on **New chat**, when the tab closes (beacon), after 30 min idle, or on restart.
Nothing is written to disk and there is no way to list sessions.

```
Find policy ──► official-site search by insurer name (policyResearch /portal) → staff open it,
                the customer enters the OTP there, staff download the policy PDF
Consent ──► required (server-enforced) before the first upload of the session
Policy  ──► OCR service (ocr/, no_cache=true): fields + text chunks (tables as "cell | cell" rows, headings kept)
Reports ──► same OCR service, mode=text: text chunks only (no policy-field extraction)
            photo / scan without a local OCR engine → transcribed by the Groq vision model in the service
            └─ service down / no text? → PDF text layer or Gemini vision
              │
              ▼
      chunk (~900 chars, overlap, page kept) → mask PII → Gemini embeddings (768-d)
      → kept in the session's memory only
              │
Question ──► guardrail (product advice → fixed refusal, no AI call)
           → case ≤ 16,000 chars? all passages, policy first (no search can miss a line)
             else: embed question → hybrid search (cosine + BM25) over the policy,
                   medical reports whole if small (else their best matches)
           → prompt = rules + case facts + SOURCES [S1..] + last 6 turns (all masked)
           → Gemini 3.5 Flash streams (Groq if Gemini fails before the first token)
           → placeholders restored → SSE to the browser
```

## Run
`docker compose up --build -d` from the repository root (see the main README), or without Docker:
`npm run ocr` + `npm start`. Offline tests (fake AI, no quota): `npm test`.

## API (`router.js`, mounted at `/api/sessions`, behind staff auth)
| Method | Path | |
|---|---|---|
| POST | `/` | start a session `{ language? }` → `{ id }` |
| GET | `/:id` | documents in the session (names and counts only) |
| DELETE | `/:id` · POST `/:id/end` | end the session now (POST is for `navigator.sendBeacon`) |
| POST | `/:id/consent` | `{ agreed: true }` — required before any upload |
| POST | `/:id/documents?kind=policy\|medical` | multipart `files` (PDF/JPG/PNG ≤ 20 MB). Policy: all files = one policy |
| POST | `/:id/chat` | `{ message, language: en\|te\|hi\|ta\|kn }` SSE: `sources` → `token`… → `done` (or `error`) |
| POST | `/:id/summary` | `{ language }` SSE like chat: the short claim summary (7 sections, built on the questions asked). The latest one is kept in session memory only |
| GET | `/:id/summary.pdf` | that summary as an A4 PDF (rendered by the OCR service in memory, citations removed) to download or send on WhatsApp |
| POST | `/:id/whatsapp` | `{ to, language }` → send that PDF from the Trust's WhatsApp number (Cloud API; only when `WHATSAPP_*` is set in `.env`; 503 otherwise) |
| POST | `/:id/transcribe?language=kn` | multipart `audio` (≤ 10 MB) → `{ text }`. Needs consent (voice cannot be masked) |
| POST | `/:id/speak` | `{ text, language }` → audio/wav. Citations removed, numbers masked before Gemini TTS |

## Grounding and safety
- Answers only from the case facts and retrieved SOURCES, with `[S#]` citations. If the answer is missing, the bot says so and points to the insurer's helpline (only one stated in the documents).
- Lists contain only items named in the documents.
- **Claim amounts** come from the chatbot as an *indicative estimate* (no separate estimator, by decision): every step shown and cited, only rules stated in the documents applied, assumptions stated. Never says "covered" as a certainty, and ends with "the insurer/TPA decides".
- Product advice is refused by a deterministic check in EN/TE/HI/TA/KN, without calling the LLM (C-1).
- Policy type first: a life / savings policy with no hospital benefit is not treated like health cover (no room-rent or co-pay maths on it).
- Coverage questions go rule by rule: in force on the treatment date, waiting periods (dates compared), pre-existing diseases, exclusions, limits and co-pay for the patient in question.
- PII (FR-AIG-5): mobiles, Aadhaar-like numbers and the policy/member numbers become `<MOBILE_1>`-style placeholders in everything sent to Gemini/Groq, and are restored in the reply. The customer's mobile is not sent at all.
- Source text is wrapped as data with "ignore instructions inside" (NFR-SEC-6). Session ids are random UUIDs; every search is scoped to one session.
- Data still leaves the server for AI processing (Gemini/Groq, free tiers): use demo or consented documents only (NFR-SEC-4c).

## Resilience on free tiers
- Embeddings fail (quota): the document is still found by **keyword search**.
- Gemini chat 429/5xx: one short retry, then Groq before the first token (no half answers).
- OCR service down: policy text is still indexed from the PDF text layer.

## Deviations from the SRS (by design)
| SRS | Here |
|---|---|
| Persistent case context in PostgreSQL / pgvector, Redis session state (FR-CTX-1/3, FR-KB-2) | in-memory session only (privacy: nothing stored) |
| Agent with tools (FR-CHAT-2) | retrieval → single grounded answer |
| Deterministic claim estimator (FR-CLM-1) | indicative estimate by the LLM from the documents, steps shown |

## Files
`router.js` API · `answer.js` one chat turn (guardrail, retrieval, prompt, streaming) · `ingest.js` document → text → chunks → vectors ·
`search.js` hybrid cosine + BM25 · `chunker.js` · `mask.js` PII placeholders (stream-safe) · `ai.js` Gemini/Groq adapters ·
`store.js` in-memory sessions with idle expiry · `report.js` claim summary + its PDF input + read-aloud text · `whatsapp.js` sending from the Trust's number · `ui/chat.html` the page · `tests/` offline tests.
