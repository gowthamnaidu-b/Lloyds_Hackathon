# Policy Nestham

Session-based insurance chatbot for **Prashanthi Balamandira Trust** (Lloyds Hackathon, Challenge 3).
Field staff help a customer find and download their policy, upload it with medical reports, and ask
questions in English, Telugu, Hindi, Tamil or Kannada, by typing or by voice, and hear answers read aloud.
Answers come only from that customer's documents, with sources.

**Nothing is stored.** Each chat is one in-memory session; it is erased on *New chat*, when the tab
closes, after 30 minutes idle, or when the server restarts. No database, no files, no history.

## How it works
1. **Find policy:** type the insurer's name. Policy Nestham finds the insurer's official website (web search plus checks: brand domain, IRDAI registration / .gov.in, no look-alikes) and opens its "download policy / customer login" page. The customer enters the OTP there; staff download the PDF.
2. **Policy / Reports:** after the customer's consent, uploads are read by the OCR service (PDF text with tables kept as rows; scans and photos by OCR, or by the Groq vision model when no OCR engine is installed), split into chunks and embedded (Gemini) into that session's in-memory knowledge base.
3. **Ask:** small cases (most: a policy schedule and a few reports) are given to the model whole; long policy wordings are searched (semantic + keyword) with the medical reports always included. Gemini answers with `[S1]`-style citations (Groq as backup), checks policy type, waiting-period dates, member-specific rules, exclusions and limits, refuses product advice, and shows claim amounts as an *indicative estimate* with every step.
4. **Voice:** 🎤 records a question and writes it in the box (Groq Whisper, Gemini as backup) to check before sending. 🔊 *Read aloud* on every answer uses the browser's own voice for the language, or Gemini TTS when the browser has none. Mobile and policy numbers are not sent to the speech service.
5. **Claim summary (PDF):** a short, claim-focused page in the chosen language, for the family to keep for when they file the claim (the chat itself is gone when the session ends): the policy at a glance, the questions asked in this chat with one-line answers, what is covered (with a line on accidents), what is not, claim conditions and limits (waiting periods, room/ICU limits, co-pay, time limits), documents to keep ready, and whom to contact. *Download PDF* (rendered locally with proper Telugu / Hindi / Tamil / Kannada text, ~40–50 KB), or *Send on WhatsApp*: from the Trust's own number when the admin has set it up (see below), otherwise from WhatsApp on the staff member's device (on a phone the PDF is shared directly; elsewhere WhatsApp opens a chat with the patient's number and the downloaded PDF is attached there).

## Run with Docker (recommended)
You need **Docker** with Compose ([Docker Desktop](https://www.docker.com/products/docker-desktop/) on Windows / macOS,
or Docker Engine on Linux). Nothing else: no Node.js or Python install.

**1. Add the keys (once).**
```bash
cp .env.example .env
```
Open `.env` and fill in the three free-tier keys:

| Key | Get it at | Used for |
|---|---|---|
| `GEMINI_API_KEY` | https://aistudio.google.com/apikey | answers, embeddings, reading photos, read-aloud |
| `GROQ_API_KEY` | https://console.groq.com/keys | document fields and photo reading, voice input, backup answers |
| `TAVILY_API_KEY` | https://app.tavily.com | *Find the policy online* |

**2. Start.**
```bash
docker compose up --build -d
```
The first build takes a few minutes. It starts two containers: `api` (the app) and `ocr` (document reader, local
photo OCR and PDF maker; only the app can reach it).

**3. Open http://localhost:4100**

Useful commands:

| What | Command |
|---|---|
| See if both are running (`healthy`) | `docker compose ps` |
| Watch the logs | `docker compose logs -f` |
| Stop | `docker compose down` |
| After changing code or `.env` | `docker compose up --build -d` |

**Use it from phones on the Trust's Wi-Fi:** in `.env` set `RURALCARE_BIND=0.0.0.0`, run `docker compose up -d`, then
open `http://<this computer's IP>:4100` on the phone. There is no login, so do this only on the Trust's own network.
The microphone (🎤) only works on `localhost` or over HTTPS. On other devices, put the app behind an HTTPS reverse proxy
to use voice input.

### WhatsApp sender (admin, for production)
By default, **Send on WhatsApp** uses WhatsApp on the staff member's own phone or computer. To send the claim-summary PDF
**from the Trust's own WhatsApp number** instead, the admin fills in `.env` once. The number is never typed in the app.

1. In [Meta Business](https://business.facebook.com) → WhatsApp Manager, add the Trust's number to the **WhatsApp Cloud API**.
2. Copy the number's **Phone number ID**, and create a permanent **access token** (System user → Generate token, with
   `whatsapp_business_messaging` permission).
3. Optional but recommended: create a message template with a **Document** header (for example `claim_summary`) and get
   it approved. Without a template, WhatsApp only delivers to patients who messaged the Trust's number in the last 24 hours.
4. In `.env`:
   ```
   WHATSAPP_SENDER_NUMBER=+91 90000 00000
   WHATSAPP_PHONE_NUMBER_ID=<phone number ID>
   WHATSAPP_ACCESS_TOKEN=<token>
   WHATSAPP_TEMPLATE_NAME=claim_summary
   WHATSAPP_TEMPLATE_LANG=en
   ```
5. `docker compose up -d`. The WhatsApp dialog now shows **Send the PDF from +91 90000 00000**. Staff type only the
   patient's mobile number. That number is used for this one message and is not stored or logged.

## Run without Docker (development)
Needs Node.js 22+ and Python 3. Local photo OCR is optional: without it, photos and scans are read by the Groq vision model.
```bash
cp .env.example .env          # add the keys as above
npm install
cd ocr && python3 -m venv .venv && .venv/bin/pip install -r requirements.txt && cd ..
# on Python 3.13+: skip rapidocr-onnxruntime in requirements.txt; `pip install rapidocr` gives local OCR there
```
Then, in two terminals: `npm run ocr` (document service on :8001) and `npm start` (app on http://localhost:4100).

## Tests
No API keys or quota used:
```bash
npm test
cd ocr && .venv/bin/python -m pytest
```
Answer-quality check (uses the real AIs and the running app; an LLM judge scores every answer against the ground truth):
```bash
node --env-file=.env eval/judge.mjs
```
See [eval/README.md](eval/README.md).

## Demo (about 2 minutes, fictional files in `samples/`)
1. **Find policy** → "Manipal Cigna" → *Open manipalcigna.com ↗* (shows the official login page).
2. **Policy** → agree to consent → `samples/1_policy_synthetic.pdf`.
3. **Reports** → `samples/2_discharge_summary_and_bill.pdf` (and `3_lab_report_photo.png`).
4. Ask: "Was my room rent within the limit?" → "Is my surgery covered? How much may be paid?"
5. Switch to తెలుగు and ask "ఏవి కవర్ కావు?" → answer in Telugu.
6. Ask "Which policy should I buy?" → refused.
7. Press **Claim summary (PDF)** → the short summary; *Download PDF* or *Send on WhatsApp*.
8. Switch to ಕನ್ನಡ, tap 🎤 and ask by voice → the question appears in the box → ➤.
9. **New chat** → everything about that customer is gone.

More cases (a family floater with a knee replacement inside the waiting period, a dengue bill photo, a life policy with a hospital bill, a government scheme card): see [samples/README.md](samples/README.md).

## Repo
| Path | What |
|---|---|
| `apps/api/src/server.js` | Server: chat page + APIs |
| `apps/api/src/caseChat/` | Session chatbot: consent, uploads → chunks → embeddings, retrieval, grounded streaming answers ([README](apps/api/src/caseChat/README.md)) |
| `apps/api/src/policyResearch/` | Find policy: official-site discovery and the plan-terms research agent ([README](apps/api/src/policyResearch/README.md)) |
| `ocr/` | Document service (Python): PDF text, photo OCR, policy fields, claim-summary PDFs |
| `docker-compose.yml`, `apps/api/Dockerfile`, `ocr/Dockerfile` | The two containers |
| `samples/` | Fictional test documents (`make_samples.py` generates 4–12) |
| `eval/` | LLM-as-judge answer evaluation: cases, ground truth, harness |
| `SRS.md`, `PLAN.md` | Requirements and build plan |

## Privacy notes
- Documents, questions and voice recordings are sent to Gemini and Groq (free tiers may keep what they receive). Use fictional or consented documents only. Voice needs the same consent as uploads.
- Mobile numbers, Aadhaar-like numbers and policy numbers are replaced with placeholders before any AI call.
- The only file the server writes is `apps/api/data/providers.json` (a Docker volume): which official website belongs to which insurer (public information, no customer data).
- The patient's WhatsApp number is used only for the one message it is typed for; it is not stored or logged.
