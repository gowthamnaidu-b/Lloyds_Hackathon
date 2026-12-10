# Policy Nestham — Hackathon Build Plan

**Deadline:** Thu 10 Dec 2026, **09:30 IST** · **Source of truth:** SRS.md v1.4 (§1.5 status, §9.2 as delivered).
This file is the team's checklist; if it disagrees with the SRS, update the SRS first.

---

## 1. What we built (session-only, nothing stored)

| Piece | Where | Status |
|---|---|---|
| Find policy: official insurer site by name → policy-download / login page | `apps/api/src/policyResearch/` | ✅ live-tested (IndiaFirst Life, ManipalCigna, Star Health, PM-JAY) |
| Consent before the first upload (server-enforced) | `apps/api/src/caseChat/` | ✅ |
| Policy + medical reports → OCR service → chunks → Gemini embeddings (in memory) | `caseChat/ingest.js` + `vishnu-ocr-with-pdfplumber-for-pdf/` | ✅ |
| Question → hybrid retrieval → cited, streamed answer (EN / TE / HI), indicative claim estimate, advice refusal | `caseChat/answer.js` | ✅ live-tested |
| Minimal chat page in the Trust's colours and fonts | `caseChat/ui/chat.html` (served at `/`) | ✅ |
| Session erased on New chat / tab close / 30 min idle / restart | `caseChat/store.js` | ✅ |
| Fictional sample documents | `samples/` | ✅ |
| Offline tests (no API quota) | `npm test` (Node) · `pytest` (OCR) | ✅ |

Deliberately **not** built (SRS §1.5): login, beneficiary register, saved policies, reminders, dashboards, separate claim engine, voice.

---

## 2. Run
```bash
npm run ocr      # terminal 1: OCR service :8001
npm start        # terminal 2: http://localhost:4100
```

## 3. Demo script (≈ 2 min, files in `samples/`)
1. **Find policy** → "Manipal Cigna" → *Open manipalcigna.com ↗*.
2. **Policy** → Agree → `1_policy_synthetic.pdf`.
3. **Reports** → `2_discharge_summary_and_bill.pdf`, `3_lab_report_photo.png`.
4. "Was my room rent within the limit?" → "Is my surgery covered? How much may be paid?"
5. తెలుగు → "ఏవి కవర్ కావు?"
6. "Which policy should I buy?" → refused.
7. **New chat** → data gone.

## 4. Before 09:30 — checklist
- [ ] Gemini free quota resets overnight: avoid heavy testing after midnight; one full rehearsal in the morning.
- [ ] Rehearse once with both services running; time it.
- [ ] Look up the demo insurers once (Find policy caches the official sites; no customer data).
- [ ] Record a backup screen video of the demo.
- [ ] Phone hotspot ready in case venue Wi-Fi blocks the AI APIs.
- [ ] Slides: problem → how it works → privacy (session-only, consent, PII masking) → demo → what's next.
- [ ] Commit (keys stay in `.env`, which is git-ignored; real policy PDFs are git-ignored too).

## 5. Known limits (say them if asked)
- Documents and questions go to Gemini / Groq free tiers: fictional or consented documents only.
- Photo OCR on Python 3.14 uses AI transcription (RapidOCR needs Python ≤ 3.12); PDFs are read fully.
- Claim amounts are indicative estimates by the AI; the insurer/TPA decides.
