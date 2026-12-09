# RuralCare

Session-based insurance chatbot for **Prashanthi Balamandira Trust** (Lloyds Hackathon, Challenge 3).
Field staff help a customer find and download their policy, upload it with medical reports, and ask
questions in English, Telugu or Hindi. Answers come only from that customer's documents, with sources.

**Nothing is stored.** Each chat is one in-memory session; it is erased on *New chat*, when the tab
closes, after 30 minutes idle, or when the server restarts. No database, no files, no history.

## How it works
1. **Find policy:** type the insurer's name. RuralCare finds the insurer's official website (web search plus checks: brand domain, IRDAI registration / .gov.in, no look-alikes) and opens its "download policy / customer login" page. The customer enters the OTP there; staff download the PDF.
2. **Policy / Reports:** after the customer's consent, uploads are read by the OCR service, split into chunks and embedded (Gemini) into that session's in-memory knowledge base.
3. **Ask:** each question retrieves the best passages (semantic + keyword search) and Gemini answers from them with `[S1]`-style citations (Groq as backup). It refuses product advice, and claim amounts are shown as an *indicative estimate* with every step.

## Setup (once)
Needs Node.js 22+ and Python 3 (Python ≤ 3.12 if you want local photo OCR; newer works for PDFs).

```bash
cp .env.example .env          # then add GEMINI_API_KEY, GROQ_API_KEY, TAVILY_API_KEY (all free tiers)
npm install
cd vishnu-ocr-with-pdfplumber-for-pdf
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt   # on Python 3.13+: install all lines except rapidocr-onnxruntime
cd ..
```

## Run (two terminals)
```bash
npm run ocr      # OCR service on http://127.0.0.1:8001
```
```bash
npm start        # RuralCare on http://localhost:4100
```
Tests (no API keys or quota used): `npm test`

## Demo (about 2 minutes, fictional files in `samples/`)
1. **Find policy** → "Manipal Cigna" → *Open manipalcigna.com ↗* (shows the official login page).
2. **Policy** → agree to consent → `samples/1_policy_synthetic.pdf`.
3. **Reports** → `samples/2_discharge_summary_and_bill.pdf` (and `3_lab_report_photo.png`).
4. Ask: "Was my room rent within the limit?" → "Is my surgery covered? How much may be paid?"
5. Switch to తెలుగు and ask "ఏవి కవర్ కావు?" → answer in Telugu.
6. Ask "Which policy should I buy?" → refused.
7. **New chat** → everything about that customer is gone.

## Repo
| Path | What |
|---|---|
| `apps/api/src/server.js` | Server: chat page + APIs |
| `apps/api/src/caseChat/` | Session chatbot: consent, uploads → chunks → embeddings, retrieval, grounded streaming answers ([README](apps/api/src/caseChat/README.md)) |
| `apps/api/src/policyResearch/` | Find policy: official-site discovery and the plan-terms research agent ([README](apps/api/src/policyResearch/README.md)) |
| `vishnu-ocr-with-pdfplumber-for-pdf/` | OCR service (Python): PDF text, photo OCR, field extraction |
| `samples/` | Fictional test documents |
| `SRS.md`, `PLAN.md` | Requirements and build plan |

## Privacy notes
- Documents and questions are sent to Gemini and Groq (free tiers may keep what they receive). Use fictional or consented documents only.
- Mobile numbers, Aadhaar-like numbers and policy numbers are replaced with placeholders before any AI call.
- The only file the server writes is `apps/api/data/providers.json`: which official website belongs to which insurer (public information, no customer data).
