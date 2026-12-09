# RuralCare — Hackathon Build Plan

**Start:** Wed 9 Dec 2026, 15:00 IST · **Hard deadline:** Thu 10 Dec 2026, **09:30 IST** (~18.5 h)
**Scope source:** SRS.md v1.2 §9.2 is the source of truth; this file is the team's working checklist. If they disagree, update the SRS first. Everything outside §9.2 is "future work" for the pitch.

---

## 1. What we demo at 09:30 (the definition of done)

One end-to-end story, in under 5 minutes, using **fictional sample data only** (NFR-SEC-4c):

1. Staff logs in → picks language (EN / TE / HI).
2. Registers beneficiary "Lakshmi Devi" (fictional) → records consent.
3. Uploads a **photo of a PM-JAY card / policy schedule** → Gemini extracts policy no, provider, mobile, SI, dates → **review screen** → confirm.
4. Adds a second (private health) policy **by hand** (no-document path).
5. Chat in **Telugu**: "నా పాలసీ ఏమి కవర్ చేస్తుంది?" → grounded answer with source chip.
6. Uploads a **hospital bill** → line-by-line **indicative estimate** (room-rent proportionate deduction, co-pay, non-payables, balance SI) + **missing-documents checklist** + disclaimer.
7. Asks "Which policy should I buy?" → **politely refused** (guardrail).
8. Asks a question **by voice in Hindi** → answer read aloud.
9. Shows the **"Renewal due in 7 days"** banner / staff list.

If something below isn't needed for this story, it waits.

---

## 2. Deliberate simplifications vs. the SRS (state these in the pitch)

| SRS says | Tonight we do | Why |
|---|---|---|
| Redis + BullMQ | In-memory rate limiter + cache inside the AI gateway; extraction runs inline | No time to operate a queue; interface stays the same |
| MinIO / R2 | Local `uploads/` folder | Same reason; swap behind a `storage` module later |
| pgvector RAG over KB docs | Structured KB (JSON seed → Postgres) + keyword `search_kb`; pgvector is a **stretch** goal | Structured terms are what the estimator needs anyway |
| Bhashini / Sarvam voice | Browser **Web Speech API** (`te-IN`, `hi-IN`, `en-IN`) | No keys or approval needed (SRS §9.2 item 6) |
| Column encryption, ClamAV, tus uploads | Skipped, listed as pilot hardening | Not demo-visible |
| shadcn/ui | Tailwind only | Setup time |
| PDF export | Print stylesheet + `window.print()` | Same result, 15 min instead of 2 h |

Kept as in the SRS: React+Vite, Express, PostgreSQL (Docker, `pgvector/pgvector:pg16` image), Gemini primary + Groq fallback behind one **AI gateway** module, a deterministic rules engine, disclaimers, guardrails, and PII masking of chat text.

---

## 3. Repo layout

```
apps/
  api/                 Express (ESM)
    src/ai/            gateway.js, providers/gemini.js, providers/groq.js, schemas/
    src/rules/         estimator.js (+ estimator.test.js), checklist.js
    src/routes/        auth, beneficiaries, policies, documents, claims, chat, reminders
    src/db/            schema.sql, seed.sql (KB: PM-JAY, Aarogyasri, 1 private insurer, checklists, IRDAI non-payables, glossary)
  web/                 React + Vite + Tailwind + react-i18next (en/te/hi)
    src/pages/         Login, Beneficiaries, BeneficiaryCase (policies + chat), Review
    src/components/    Chat, MicButton, UploadButton, EstimateCard, Checklist
infra/docker-compose.yml   postgres (pgvector) only
samples/               fictional policy card, policy schedule, hospital bill (PNG/PDF)
.env.example           GEMINI_API_KEY, GROQ_API_KEY, DATABASE_URL, JWT_SECRET
```

---

## 4. Timeline (IST) with checkpoints

| Time | Phase | Deliverable / checkpoint |
|---|---|---|
| **15:00–15:45** | **P0 Setup** | API keys in `.env` (Gemini from AI Studio, Groq). Monorepo scaffold, Docker Postgres up, `GET /health`. Vite app renders. |
| **15:45–18:00** | **P1 Data + CRUD** | Schema + seed KB. Login (1 staff user, JWT). Beneficiary create/search, consent capture, **manual policy form** with validation (mobile 6–9 + 10 digits, end > start, duplicate check). i18n skeleton EN/TE/HI. ✅ *Checkpoint 18:00: register Lakshmi + manual policy in the UI.* |
| **18:00–20:00** | **P2 AI gateway + Policy OCR** | `gateway.extractDocument()` → Gemini Flash vision with `responseSchema`, Groq fallback on 429, cache by file SHA-256. Review screen (image beside fields, < 0.8 confidence highlighted), confirm → saves with provenance. ✅ *Checkpoint 20:00: sample policy photo → confirmed policy.* |
| 20:00–20:45 | Dinner + merge | Everyone merges to `main`; full smoke test. |
| **20:45–23:30** | **P3 Chatbot** | Agent loop with function calling (`list_policies`, `get_policy_terms`, `search_kb`, `get_claim_checklist`, `get_renewals`, `run_claim_estimate`, `explain_term`). SSE streaming. System prompt: grounded-only, reply in user's language, glossary, refuse recommendations/approval promises. Quick-reply chips. PII masking of mobile/policy no. ✅ *Checkpoint 23:30: EN + TE grounded answers; "which policy to buy" refused.* |
| **23:30–02:00** | **P4 Bills + Estimator** | Bill extraction schema (line items + category). **Rules engine** per SRS §8 with unit tests (room-rent ratio, co-pay, non-payables, deductible, balance SI, PM-JAY package path, range when terms unknown). Checklist generator (health cashless / reimbursement / accident / life / crop). EstimateCard in chat + disclaimer in 3 languages. ✅ *Checkpoint 02:00: bill upload → estimate + missing docs.* |
| **02:00–03:15** | **P5 Voice + Reminders** | MicButton (Web Speech, editable transcript), speak-reply button (`speechSynthesis`). Renewals query (30/15/7/1 days) → staff list + chat banner. Print view for estimate/checklist. |
| **03:15** | 🔒 **FEATURE FREEZE** | Only bug fixes after this. |
| 03:15–06:15 | Sleep (in shifts if needed) | Keep at least one person rested for the presentation. |
| **06:15–08:15** | **P6 Polish + Demo prep** | Run the demo script 3×. Pre-warm the extraction cache with the sample files (protects against rate limits on stage). Record a **backup screen video** of the full demo. README with setup steps. 5-slide deck: problem → solution → architecture → demo → roadmap/privacy. |
| 08:15–09:15 | Buffer | Fix only demo-breaking bugs. Commit + push + tag `v-demo`. |
| **09:30** | **Submit / present** | |

**Rule:** if a phase misses its checkpoint by > 45 min, drop that phase's stretch items (§6) and move on.

---

## 5. Team split (4 people; collapse tracks if fewer)

| Track | Owner | P1 | P2 | P3 | P4 | P5–P6 |
|---|---|---|---|---|---|---|
| **A — Backend core** | | schema, seed, auth, beneficiary/policy APIs | document upload, confirm-extraction API | chat tools (DB side) | checklist API, claim cases | reminders API, README |
| **B — AI** | | gateway skeleton, Gemini + Groq adapters | extraction schemas, fallback, cache | agent loop, SSE, prompts, guardrails, PII mask | bill extraction schema | prompt tuning for TE/HI |
| **C — Frontend** | | shell, login, beneficiary + policy forms, i18n | review screen | chat UI, chips, source chips | EstimateCard, Checklist | mic/speaker, banner, print view |
| **D — Rules + Content + Demo** | | KB seed content: PM-JAY, Aarogyasri, 1 private insurer, IRDAI non-payables, checklists, glossary TE/HI | **make fictional sample docs** (policy card, schedule, hospital bill) | red-team prompts list | **rules engine + tests** | demo script, slides, backup video |

Interfaces to agree on at 15:30 (so tracks don't block each other): the extraction JSON schema, the `policy.terms_json` shape, and the estimator input/output shape.

---

## 6. Cut list (drop in this order if behind)

1. pgvector RAG over KB PDFs (stretch, never in critical path)
2. Print/PDF view
3. Staff vs. beneficiary view toggle, thumbs up/down
4. Groq fallback for **vision** (keep it for chat)
5. Hindi UI strings (keep Hindi *chat replies* — Gemini does those for free)
6. Voice output (keep voice input)

**Never cut:** review-before-save, disclaimer, no-recommendation guardrail, the estimator, consent screen. These are the Trust's actual concerns.

---

## 7. Demo risks

| Risk | Mitigation |
|---|---|
| Gemini free-tier 429 on stage | Extraction cache by file hash pre-warmed with sample files; Groq chat fallback; backup video |
| Venue Wi-Fi bad | Phone hotspot; run everything on localhost; backup video |
| Telugu extraction wrong on stage | Use the clean, rehearsed sample files; review screen lets staff fix it (that's a feature — show it) |
| Someone asks "is this real data?" | Banner: "Demo — fictional data". Explain NFR-SEC-4c (free tiers may train on data → paid tier before real rollout) |

---

## 8. Before 15:45 — blockers to clear now

- [ ] Gemini API key (https://aistudio.google.com) → `.env`
- [ ] Groq API key (https://console.groq.com) → `.env`
- [ ] Confirm team size + owners in §5
- [ ] `git status` shows `README.md` and `ruralcare-v2-regional.zip` deleted (not yet committed): decide whether to keep that deletion
