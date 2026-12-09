# RuralCare — Software Requirements Specification

**Rural Insurance Awareness, Policy Tracking and Claims Support Platform**
Prepared for: Prashanti Balamandira Trust (Challenge 3)
Version: 1.0 (draft) · Date: 2026-12-09

---

## 1. Introduction

### 1.1 Purpose
This document specifies the requirements for **RuralCare**, a multilingual web chatbot that helps rural families and Trust field staff to:

1. digitise insurance policies (government schemes and private policies),
2. understand coverage, exclusions, renewal dates and the claim process in English, Telugu or Hindi, by text or voice,
3. estimate how much of a medical bill a policy is likely to cover, using OCR of medical reports,
4. prepare the correct document checklist for a claim, and
5. get renewal reminders.

### 1.2 Scope
**In scope**
- A web chatbot (desktop and mobile browsers) for two kinds of users: **field staff** (the main users) and **beneficiaries** (self-service).
- OCR and AI extraction from policy documents (photo or PDF).
- Manual entry of policy details when the customer has no document.
- A per-beneficiary **case context**: all extracted policy and medical data, used to ground the chatbot.
- OCR of medical bills and reports, and a rules-based **indicative** claim estimate.
- Claim document checklists for health, accident, life, crop and livestock claims.
- Renewal reminders.
- Text and voice chat in English, Telugu and Hindi.
- Only free, open-source AI components.

**Out of scope (by the challenge brief or by decision)**
- Selling, recommending, comparing or approving insurance products. The system never says "buy X" or "your claim is approved".
- Filing claims with insurers, TPAs or government portals on the user's behalf.
- Logging into insurer or scheme portals with user OTPs. When there is no document, details are entered by hand (see FR-POL-2).
- Payment handling of any kind.

### 1.3 Definitions
| Term | Meaning |
|---|---|
| Beneficiary | A rural family member whose policies are tracked |
| Field staff / help agent | Trust volunteer or employee who helps beneficiaries |
| Case context | The structured record of a beneficiary's policies, extracted documents and chat history that the chatbot uses as its "memory" |
| Sum insured (SI) | The maximum amount a policy pays in a policy period |
| Balance SI | SI minus claims already paid in the current period |
| Sub-limit | A cap on a specific expense (e.g. room rent 1% of SI per day) |
| Co-pay | The percentage of each claim the insured must pay |
| Waiting period | The time after policy start before certain conditions are covered |
| TPA | Third-Party Administrator that processes health claims |
| PM-JAY | Ayushman Bharat Pradhan Mantri Jan Arogya Yojana |
| PMFBY | Pradhan Mantri Fasal Bima Yojana (crop insurance) |
| PMJJBY / PMSBY | Government life and accident insurance schemes |
| OCR | Optical Character Recognition |
| VLM / LLM | Vision-language model / large language model |
| RAG | Retrieval-augmented generation |

### 1.4 References
- Challenge 3 problem statement, Prashanti Balamandira Trust
- Digital Personal Data Protection Act, 2023 (India) and DPDP Rules, 2025
- IRDAI health insurance master circulars (claim settlement timelines, standard exclusions)

---

## 2. Overall Description

### 2.1 Product perspective
RuralCare is a new, standalone system. It follows the Trust's internal stack:

| Layer | Technology |
|---|---|
| Frontend | React, Vite, JavaScript (ES6+), React Router, Zustand, Axios, Tailwind CSS, shadcn/ui, React Hook Form |
| API backend | Node.js, Express.js |
| AI service | Python, FastAPI (OCR, LLM, speech and translation models are Python-native) |
| Database | PostgreSQL with the `pgvector` extension |
| Cache / queues / sessions | Redis (BullMQ for background jobs) |
| File storage | Cloudflare R2 (S3 API); MinIO locally for development |

### 2.2 High-level architecture

```mermaid
flowchart LR
  subgraph Browser
    UI[React chatbot UI<br/>text + mic + camera upload]
  end
  UI -- HTTPS / SSE --> API[Node.js / Express API<br/>auth, RBAC, cases, policies,<br/>reminders, audit]
  API --> PG[(PostgreSQL + pgvector)]
  API --> RD[(Redis<br/>sessions, BullMQ)]
  API --> R2[(Cloudflare R2 / MinIO<br/>encrypted documents)]
  API -- jobs --> AIS[Python AI service - FastAPI]
  subgraph AIS_box[AI service - all open source]
    OCR[OCR: PaddleOCR / Tesseract]
    VLM[Document VLM: Qwen2.5-VL]
    LLM[Chat LLM via Ollama / vLLM]
    MT[Translation: IndicTrans2]
    ASR[Speech-to-text: IndicConformer / Whisper]
    TTS[Text-to-speech: Indic Parler-TTS]
    EMB[Embeddings: bge-m3]
    SX[Web search: SearxNG<br/>public pages only]
  end
  AIS --- AIS_box
  API --> RULES[Claim estimation<br/>rules engine - deterministic]
```

### 2.3 User classes
| Role | Description | Main actions |
|---|---|---|
| **Field staff** | Trained volunteer with a smartphone or laptop, works in the field with poor connectivity | Registers beneficiaries, uploads documents, enters policies by hand, runs claim estimates, prints checklists, chats on the beneficiary's behalf |
| **Beneficiary** | Low digital literacy, prefers Telugu or Hindi voice | Asks about their own policies by voice or text, sees renewal dates and checklists |
| **Supervisor** | Trust coordinator | Reviews staff work, sees dashboards, manages reminders |
| **Admin** | Trust IT or content owner | Manages users, the scheme and plan knowledge base, checklists, glossary and translations |

### 2.4 Operating environment
- Modern browsers (Chrome on Android 9+ is the main target). The UI must work on 360 px wide screens.
- Must work on 2G/3G links: compressed images, resumable uploads, streamed responses.
- AI service: one Linux server with a GPU (minimum 24 GB VRAM recommended for VLM + LLM; see NFR-PERF-5 for a CPU-only fallback).

### 2.5 Design and implementation constraints
- **C-1** Must not sell, recommend or approve insurance products. Every claim estimate is labelled *indicative*.
- **C-2** All AI components must be free and open source (or open-weight with a licence that allows this use). No paid AI APIs.
- **C-3** Must follow the DPDP Act 2023: explicit consent, purpose limitation, data minimisation, the right to erasure. Health and financial data are treated as sensitive.
- **C-4** Field-assisted use is the main mode. Every screen must work when staff operate it for the beneficiary.
- **C-5** All LLM output shown to users must come from the case context or the curated knowledge base. The model must not invent policy terms.

### 2.6 Assumptions and dependencies
- **A-1** When no document exists, staff collect policy details from the customer and enter them by hand.
- **A-2** Exact used/remaining sum insured is known only if it appears on a document (e.g. a policy schedule, e-card or claim statement) or the customer tells staff. Otherwise the system shows "balance unknown — assuming full SI" and says so.
- **A-3** The Trust curates the knowledge base (scheme rules, checklists, glossary). Seed content for the main schemes is part of this project.
- **A-4** Model names in this document are current choices. Any open model of equal or better quality may replace them.

---

## 3. User Journey

```mermaid
flowchart TD
  A[Staff or beneficiary opens chatbot<br/>picks language: EN / TE / HI] --> B[Login + select or register beneficiary<br/>record consent]
  B --> C{Has policy document?}
  C -- Yes --> D[Upload photo / PDF]
  D --> E[OCR + VLM extraction<br/>policy no, provider, mobile,<br/>plan, SI, dates, members, nominee]
  E --> F[Staff reviews and confirms fields]
  C -- No --> G[Manual entry form<br/>policy no, provider, mobile, plan,<br/>SI, balance, dates]
  G --> H[Optional: public lookup of plan/scheme<br/>terms via SearxNG, staff confirms]
  F --> I[(Case context<br/>policies + coverage terms)]
  H --> I
  I --> J[Upload medical bills / reports]
  J --> K[OCR + extraction<br/>diagnosis, procedure, line items, amounts]
  K --> L[Rules engine: indicative claimable amount<br/>+ missing-document checklist]
  L --> M[Chatbot answers questions<br/>text or voice, in chosen language]
  I --> M
  I --> N[Renewal reminders]
```

---

## 4. Functional Requirements

Priority: **M** = Must (MVP), **S** = Should, **C** = Could.

### 4.1 Authentication, roles and consent (FR-AUTH)
| ID | Requirement | Pri |
|---|---|---|
| FR-AUTH-1 | Staff, supervisors and admins log in with email or phone + password. Passwords are hashed with Argon2. Access tokens are short-lived JWTs with refresh tokens in httpOnly cookies. | M |
| FR-AUTH-2 | Role-based access: staff see only beneficiaries assigned to them or their village cluster; supervisors see their team; admins see everything. | M |
| FR-AUTH-3 | Beneficiaries can log in for self-service with mobile number + OTP (needs an SMS gateway, see Open Question 1) or with a PIN that staff set. | S |
| FR-AUTH-4 | Before any data is stored, the system records the beneficiary's consent: a notice is read aloud or shown in their language, consent is captured as a checkbox plus either a voice clip or staff attestation, with a timestamp and the staff ID. | M |
| FR-AUTH-5 | A beneficiary can withdraw consent. Their documents and personal data are then deleted within 7 days, and only an anonymised audit stub remains. | M |
| FR-AUTH-6 | Sessions expire after 30 minutes of inactivity on shared devices. | M |

### 4.2 Beneficiary management (FR-BEN)
| ID | Requirement | Pri |
|---|---|---|
| FR-BEN-1 | Create a beneficiary household: head of family, members (name, age, gender, relation), village, mandal/block, district, mobile, preferred language. | M |
| FR-BEN-2 | Search beneficiaries by name, mobile, village or policy number. Search tolerates spelling differences across scripts (e.g. "Lakshmi" / "లక్ష్మి" / "लक्ष्मी"). | M |
| FR-BEN-3 | Aadhaar numbers are never stored in full. Only the last 4 digits are kept, if needed. | M |

### 4.3 Policy capture (FR-POL)
| ID | Requirement | Pri |
|---|---|---|
| FR-POL-1 | **With document:** upload one or more images or a PDF (camera capture supported). Images are compressed and deskewed in the browser before upload. | M |
| FR-POL-2 | **Without document:** a manual entry form with required fields — policy number, provider/scheme, registered mobile number — and optional fields: plan name, policy type, sum insured, balance SI, start date, end/renewal date, insured members, nominee, premium, agent/branch contact. | M |
| FR-POL-3 | Policy types supported: health (individual/floater), government health scheme (PM-JAY, state schemes such as Aarogyasri), life, PMJJBY, accident/PMSBY, crop (PMFBY), livestock, other. | M |
| FR-POL-4 | Provider and plan names are picked from an admin-maintained list (with "Other" allowed), so that coverage terms can be linked from the knowledge base. | M |
| FR-POL-5 | **Optional public lookup:** after manual entry, the agent may search *public* web pages (insurer brochures, policy wordings, scheme guidelines) through a self-hosted SearxNG instance to fill in general coverage terms for that plan. Results show source URLs and must be confirmed by staff before saving. The system never logs into portals and never sends the policy number or mobile number to a search engine. | S |
| FR-POL-6 | Each policy field stores its **provenance**: `ocr`, `manual`, `web_lookup` or `kb_default`, plus a confidence score and a link to the source document or page. | M |
| FR-POL-7 | Duplicate check: warn if the same policy number + provider already exists. | M |
| FR-POL-8 | Edit history: every change to a policy is versioned with who, when and what changed. | M |

### 4.4 Policy document OCR and extraction (FR-OCR)
| ID | Requirement | Pri |
|---|---|---|
| FR-OCR-1 | Pipeline: image preprocessing (deskew, denoise, crop) → OCR (PaddleOCR, which supports English, Telugu and Devanagari; Tesseract as fallback) → layout-aware extraction with a document VLM (Qwen2.5-VL) into a fixed JSON schema. | M |
| FR-OCR-2 | Required extracted fields: **policy number, provider, registered mobile number**. Best-effort fields: plan name, policy type, insured names, SI, period start/end, premium, nominee, waiting periods, co-pay, room-rent limit, listed exclusions, helpline number, TPA name. | M |
| FR-OCR-3 | Output is validated: policy number format per provider (regex in the knowledge base), mobile = 10 digits starting with 6–9, dates parsed and checked (end after start), amounts are numeric. | M |
| FR-OCR-4 | A **review screen** shows the document image beside the extracted fields. Fields below the confidence threshold (default 0.8) are highlighted. Nothing is saved to the case context until staff confirm. | M |
| FR-OCR-5 | Multi-page PDFs and multiple photos of one policy are merged into one extraction. | M |
| FR-OCR-6 | Processing runs as a background job. The user sees progress in the chat ("Reading your document… 2 of 3 pages"). | M |
| FR-OCR-7 | Target: ≥ 95% field accuracy on the required fields for clear scans and ≥ 85% for phone photos, measured on the evaluation set (see Stage 9). | S |

### 4.5 Case context / session memory (FR-CTX)
| ID | Requirement | Pri |
|---|---|---|
| FR-CTX-1 | Each beneficiary has a persistent **case context** in PostgreSQL: household, policies (with coverage terms), uploaded documents, extraction results, claim estimates and checklist status. | M |
| FR-CTX-2 | Each chat session is tied to one beneficiary. When the session starts, the system builds a compact **context pack** (structured JSON summary, not raw OCR text) and gives it to the LLM. Raw OCR text is retrieved on demand through RAG over that beneficiary's own document chunks. | M |
| FR-CTX-3 | Active session state (recent turns, current language, pending actions) is kept in Redis with a TTL. The full transcript is stored in PostgreSQL. | M |
| FR-CTX-4 | Long conversations are summarised every N turns so the prompt stays within the model's context window. | M |
| FR-CTX-5 | Strict isolation: retrieval and tools are always filtered by `beneficiary_id`. One beneficiary's data never appears in another's session. | M |

### 4.6 Medical report OCR and claim estimation (FR-MED, FR-CLM)
| ID | Requirement | Pri |
|---|---|---|
| FR-MED-1 | Upload hospital bills, discharge summaries, prescriptions, lab reports and estimates (pre-authorisation quotes). | M |
| FR-MED-2 | Extract: patient name, hospital name and whether it is a network/empanelled hospital (matched against the KB), admission/discharge dates, length of stay, diagnosis (free text + ICD-10 code where possible), procedures, and bill line items with category (room, ICU, surgeon/doctor fees, OT, medicines, consumables, diagnostics, implants, other) and amount. | M |
| FR-MED-3 | Check that the patient on the bill matches an insured member (fuzzy name match + age). Flag mismatches. | M |
| FR-CLM-1 | A **deterministic rules engine** (not the LLM) computes the indicative claimable amount. Inputs: confirmed policy terms + extracted bill line items. Rules include: balance SI, deductible, room-rent cap with proportionate deduction, ICU cap, disease/procedure sub-limits, co-pay, non-payable items list (IRDAI consumables list), waiting periods (initial 30 days, specific-disease, pre-existing), exclusions, pre/post-hospitalisation windows, and PM-JAY package rates where applicable. | M |
| FR-CLM-2 | The output shows each line item as payable / partly payable / not payable, with the rule applied and an explanation in the user's language. It ends with: estimated covered amount, estimated out-of-pocket amount, and the remaining balance SI after this claim. | M |
| FR-CLM-3 | If a needed term is unknown (e.g. room-rent limit not captured), the engine uses the KB default for that plan if one exists. Otherwise it gives a **range** and lists the assumptions it made. | M |
| FR-CLM-4 | Every estimate carries the disclaimer: *"This is an indicative estimate to help you prepare. The final decision is made only by the insurer/TPA."* (in the selected language). | M |
| FR-CLM-5 | **Claim checklist generator:** for the claim type (health cashless, health reimbursement, accident, death/life, crop, livestock), list the required documents and mark which ones are already uploaded, which are missing, and the deadlines (e.g. intimate within 24–48 hours of hospitalisation; PMFBY crop loss within 72 hours; reimbursement within 30 days of discharge — values come from the KB per plan). | M |
| FR-CLM-6 | The checklist and estimate can be exported as a printable one-page PDF in the selected language. | S |
| FR-CLM-7 | Crop and livestock claims: checklist and deadlines only (no amount estimate in MVP). | M |

### 4.7 Chatbot (FR-CHAT)
| ID | Requirement | Pri |
|---|---|---|
| FR-CHAT-1 | A web chat interface: message list, text box, mic button, camera/upload button, language switcher, and quick-reply chips (e.g. "My policies", "When is renewal?", "What documents for claim?", "Check my bill"). | M |
| FR-CHAT-2 | An agent built on an open LLM (served by Ollama or vLLM) with **tool calling**. Tools: `get_case_context`, `list_policies`, `get_policy_terms`, `search_kb` (RAG), `search_beneficiary_docs` (RAG), `start_document_upload`, `run_claim_estimate`, `get_claim_checklist`, `get_renewals`, `explain_term`, `web_lookup_public` (staff only, FR-POL-5). | M |
| FR-CHAT-3 | Answers must be grounded in tool results. When the answer is not in the case context or KB, the bot says it does not know and suggests contacting the insurer helpline (number from the policy or KB). | M |
| FR-CHAT-4 | Guardrails: refuse product recommendations, comparisons ("which policy is better?"), purchase guidance and claim-approval promises, and redirect politely. Implemented as a system prompt plus an output classifier check. | M |
| FR-CHAT-5 | Answers use simple language (about 6th-grade reading level), short sentences, and the glossary terms in the local language, with the English term in brackets the first time (e.g. "బీమా మొత్తం (Sum Insured)"). | M |
| FR-CHAT-6 | Responses are streamed (SSE) so users see text appear on slow links. | M |
| FR-CHAT-7 | Help-agent mode: staff can switch between "speaking as staff" (sees internal fields, confidence, provenance) and "beneficiary view" (simplified). | S |
| FR-CHAT-8 | Every answer that uses policy data shows a small "source" chip (e.g. "From: Policy schedule, page 1") that opens the document. | S |
| FR-CHAT-9 | Users can thumbs-up/down an answer with an optional comment. This feedback feeds the evaluation set. | S |

### 4.8 Multilingual support (FR-LANG)
| ID | Requirement | Pri |
|---|---|---|
| FR-LANG-1 | Full UI in English, Telugu and Hindi (i18n resource files reviewed by native speakers). | M |
| FR-LANG-2 | The chatbot accepts input in any of the three languages, including code-mixed text and romanised Telugu/Hindi (e.g. "naa policy renewal eppudu?"). | M |
| FR-LANG-3 | Strategy: the LLM reasons in English over the English case context. User input is translated to English with IndicTrans2 when the LLM's own understanding is weak, and the reply is translated back to the user's language. A curated glossary is enforced so insurance terms are translated consistently. | M |
| FR-LANG-4 | Knowledge-base articles are stored in all three languages (translated by machine, then reviewed by people). | S |

### 4.9 Voice (FR-VOICE)
| ID | Requirement | Pri |
|---|---|---|
| FR-VOICE-1 | Push-to-talk speech input in Telugu, Hindi and English. Audio is recorded in the browser (Opus/WebM), sent to the AI service and transcribed with AI4Bharat IndicConformer (or Whisper large-v3 as fallback). | M |
| FR-VOICE-2 | The transcript is shown to the user and can be edited before sending. | M |
| FR-VOICE-3 | Bot replies can be played as speech with AI4Bharat Indic Parler-TTS, with an auto-play setting per user. Numbers, dates and amounts are spoken naturally (e.g. "₹1,50,000" → "ఒక లక్ష యాభై వేల రూపాయలు"). | M |
| FR-VOICE-4 | Audio files are not stored after transcription unless they are a consent recording (FR-AUTH-4). | M |

### 4.10 Renewal reminders (FR-REM)
| ID | Requirement | Pri |
|---|---|---|
| FR-REM-1 | A daily job finds policies whose renewal or end date is 30, 15, 7 or 1 day away, and policies that lapsed within the grace period. | M |
| FR-REM-2 | Reminders appear in the staff dashboard ("Renewals due this week" by village) and as a banner in the beneficiary's chat. | M |
| FR-REM-3 | Optional outbound channels: SMS through a configurable gateway, or email. Channels are pluggable because they have a cost. | C |
| FR-REM-4 | Government scheme renewal windows (e.g. PMJJBY/PMSBY auto-debit before 31 May, PMFBY seasonal enrolment cut-offs) are seeded in the KB and remind all enrolled beneficiaries. | S |

### 4.11 Knowledge base and admin (FR-KB, FR-ADM)
| ID | Requirement | Pri |
|---|---|---|
| FR-KB-1 | Admin CRUD for providers, plans, scheme rules (coverage, exclusions, sub-limits, waiting periods, claim deadlines), claim checklists per claim type, network/empanelled hospitals, the IRDAI non-payable items list, and the glossary (EN/TE/HI). | M |
| FR-KB-2 | KB documents (policy wordings, scheme guidelines as PDFs) are uploaded, chunked and embedded with bge-m3 into pgvector for RAG. | M |
| FR-KB-3 | Seed content for at least: PM-JAY, Aarogyasri (Telangana / AP Dr. NTR Vaidya Seva), PMJJBY, PMSBY, PMFBY, livestock insurance, plus the 3–5 private health insurers most common in the Trust's area. | M |
| FR-ADM-1 | User management (create staff, assign villages, deactivate). | M |
| FR-ADM-2 | Dashboard: beneficiaries onboarded, policies captured, claims prepared, renewals due, OCR accuracy (from staff corrections), chatbot feedback. | S |
| FR-ADM-3 | Audit log viewer: every view or change of beneficiary data, with user, time and action. | M |

---

## 5. Non-Functional Requirements

### 5.1 Security and privacy (NFR-SEC)
| ID | Requirement |
|---|---|
| NFR-SEC-1 | TLS 1.2+ everywhere. HSTS on. |
| NFR-SEC-2 | Documents in R2 are encrypted at rest (server-side, plus per-object AES-256-GCM with keys in a KMS or env-secret). Access only through short-lived signed URLs (≤ 5 minutes). |
| NFR-SEC-3 | Sensitive DB columns (mobile, policy number, medical data) are encrypted at column level (`pgcrypto` or app-level). Policy numbers are searchable through a keyed hash index. |
| NFR-SEC-4 | All AI models are self-hosted. No beneficiary data leaves the Trust's infrastructure. The web lookup (FR-POL-5) only sends provider and plan names, never personal identifiers. |
| NFR-SEC-5 | OWASP Top 10 controls: input validation (zod/joi), parameterised queries, rate limiting, CSRF protection, helmet headers, file-type and size checks plus malware scan (ClamAV) on uploads. |
| NFR-SEC-6 | Prompt-injection defence: text from documents and web pages is passed to the LLM as data in delimited blocks, tools are permission-scoped by role, and the LLM cannot call write tools without user confirmation. |
| NFR-SEC-7 | Retention: documents kept while consent is active. Chat transcripts kept for 1 year, then anonymised. Configurable by the admin. |
| NFR-SEC-8 | Append-only audit log, kept for 3 years. |

### 5.2 Performance (NFR-PERF)
| ID | Requirement |
|---|---|
| NFR-PERF-1 | Chat: first token within 3 s (p90) for text questions on the target GPU server. |
| NFR-PERF-2 | Policy OCR + extraction: ≤ 30 s per page (p90). |
| NFR-PERF-3 | Speech-to-text ≤ 3 s for a 10 s clip. TTS starts playing ≤ 3 s after the reply text is ready. |
| NFR-PERF-4 | Supports 50 concurrent chat sessions on a single GPU server (scale out by adding inference nodes). |
| NFR-PERF-5 | CPU-only fallback: Tesseract OCR + a small quantised LLM (3–4B, GGUF via Ollama) for demos without a GPU, with slower but working responses. |
| NFR-PERF-6 | Page weight: first load ≤ 300 KB gzipped JS. Works on 3G (about 400 kbps). |

### 5.3 Usability and accessibility (NFR-USE)
- Large touch targets (≥ 44 px), high contrast, icons beside every text label.
- Every important action reachable in ≤ 3 taps from the chat.
- WCAG 2.1 AA where feasible.
- Tested with at least 5 field staff and 10 beneficiaries before pilot.

### 5.4 Reliability and availability (NFR-REL)
- 99% uptime during working hours (8 am–8 pm IST).
- Daily PostgreSQL backups with point-in-time recovery. R2 versioning on.
- Uploads are resumable (chunked/tus). Messages typed offline are queued in the browser and sent when the connection returns.

### 5.5 Maintainability (NFR-MNT)
- Monorepo, Docker Compose for local development, GitHub Actions CI (lint, unit tests, build).
- AI models are behind a provider interface so any model (OCR, LLM, ASR, TTS) can be swapped by configuration.
- OpenAPI spec for the Node API and the Python AI service.

### 5.6 AI quality (NFR-AI)
- An evaluation set of at least 100 real (anonymised) policy documents, 50 medical bills, and 200 Q&A pairs across the 3 languages, built during development.
- Release gate: required-field extraction ≥ 90%, grounded-answer rate ≥ 95% (answers supported by context), 0 product recommendations in the red-team set, claim-estimate rule unit-test coverage ≥ 90%.

---

## 6. Data Model (core entities)

```mermaid
erDiagram
  USER ||--o{ BENEFICIARY : manages
  BENEFICIARY ||--o{ MEMBER : has
  BENEFICIARY ||--o{ CONSENT : gives
  BENEFICIARY ||--o{ POLICY : holds
  PLAN ||--o{ POLICY : "terms from"
  PROVIDER ||--o{ PLAN : offers
  POLICY ||--o{ POLICY_MEMBER : covers
  POLICY ||--o{ DOCUMENT : "evidenced by"
  BENEFICIARY ||--o{ CLAIM_CASE : prepares
  CLAIM_CASE ||--o{ DOCUMENT : includes
  CLAIM_CASE ||--o{ BILL_ITEM : "extracted"
  CLAIM_CASE ||--|| CLAIM_ESTIMATE : produces
  CLAIM_CASE ||--o{ CHECKLIST_ITEM : requires
  DOCUMENT ||--o{ EXTRACTION : yields
  DOCUMENT ||--o{ DOC_CHUNK : "embedded as"
  BENEFICIARY ||--o{ CHAT_SESSION : has
  CHAT_SESSION ||--o{ CHAT_MESSAGE : contains
  POLICY ||--o{ REMINDER : triggers
```

Key fields (summary):
- **policy**: id, beneficiary_id, provider_id, plan_id, policy_number_enc, policy_number_hash, registered_mobile_enc, type, sum_insured, balance_si, balance_si_source, start_date, end_date, status, terms_json (co-pay, room-rent cap, sub-limits, waiting periods, exclusions), field_provenance_json, version.
- **document**: id, owner (beneficiary_id), kind (policy, bill, discharge_summary, prescription, lab_report, id_proof, other), r2_key, sha256, pages, language_detected, status.
- **extraction**: id, document_id, schema_version, fields_json, confidence_json, model_versions, reviewed_by, reviewed_at.
- **claim_estimate**: id, claim_case_id, inputs_hash, line_results_json, covered_min, covered_max, out_of_pocket, assumptions_json, rules_version.
- **audit_log**: id, actor_id, action, entity, entity_id, ip, at.

---

## 7. External Interfaces

### 7.1 Main API endpoints (Node/Express)
```
POST   /auth/login | /auth/refresh | /auth/logout
GET    /beneficiaries?q=          POST /beneficiaries
POST   /beneficiaries/:id/consent DELETE /beneficiaries/:id   (erasure)
POST   /documents (multipart/tus) GET  /documents/:id/url
POST   /policies                  PATCH /policies/:id
POST   /policies/:id/confirm-extraction
POST   /claim-cases               POST /claim-cases/:id/estimate
GET    /claim-cases/:id/checklist GET  /claim-cases/:id/export.pdf
POST   /chat/sessions             POST /chat/sessions/:id/messages  (SSE stream)
POST   /voice/transcribe          POST /voice/synthesize
GET    /reminders?due_within=7d
/admin/*  (providers, plans, checklists, glossary, kb-docs, users)
```

### 7.2 AI service endpoints (Python/FastAPI, internal network only)
```
POST /ocr/policy        -> PolicyExtraction JSON
POST /ocr/medical       -> MedicalExtraction JSON
POST /llm/chat          -> streamed tokens + tool calls
POST /embed             -> vectors
POST /translate         -> text (src, tgt)
POST /asr               -> transcript + language
POST /tts               -> audio/ogg
POST /search/public     -> SearxNG results (allow-listed domains)
```

### 7.3 Open-source component list
| Need | Primary choice | Fallback / alternative | Licence check |
|---|---|---|---|
| OCR | PaddleOCR (PP-OCR, en/te/hi) | Tesseract 5 (`eng+tel+hin`), Surya | Apache-2.0 |
| Document understanding | Qwen2.5-VL 7B | MiniCPM-V, Florence-2 + rules | Apache-2.0 (verify per size) |
| Chat LLM | Qwen2.5/Qwen3 7–14B Instruct, or Sarvam-M (Indic-tuned) | Llama 3.x 8B, Gemma | Check each model licence |
| LLM serving | Ollama (dev), vLLM (prod) | llama.cpp | MIT / Apache-2.0 |
| Translation | AI4Bharat IndicTrans2 | NLLB-200 (non-commercial — avoid in prod) | MIT |
| Speech-to-text | AI4Bharat IndicConformer | Whisper large-v3 / IndicWhisper | MIT |
| Text-to-speech | AI4Bharat Indic Parler-TTS | IndicF5, Coqui XTTS (check licence) | Apache-2.0 |
| Embeddings | BAAI bge-m3 | multilingual-e5 | MIT |
| Vector store | pgvector | — | PostgreSQL licence |
| Web search | SearxNG (self-hosted) | — | AGPL-3.0 (run as a separate service) |
| Agent orchestration | LangGraph (Python) or plain tool-calling loop | — | MIT |

> Bhashini (Government of India) offers free ASR/TTS/translation APIs for Indian languages. It is free but not self-hosted, so it is listed as an optional fallback only. Using it would send data off-premise, so it needs a decision against NFR-SEC-4.

---

## 8. Claim Estimation Logic (reference)

```
for each bill line item:
    if item is in non-payable list               -> 0, reason "non-payable consumable"
    if item falls under an exclusion / waiting   -> 0, reason
    if category == room and rent > cap:
        ratio = cap / actual_rent                -> apply ratio to room and linked charges
                                                    (proportionate deduction, unless ICU/exempt)
    apply disease/procedure sub-limit
eligible_total  = sum(payable items)
after_deduct    = max(0, eligible_total - deductible)
after_copay     = after_deduct * (1 - copay%)
covered         = min(after_copay, balance_SI)
out_of_pocket   = bill_total - covered
For PM-JAY: covered = min(package_rate(procedure), balance_SI); no co-pay; cashless at empanelled hospitals.
```
Each step writes an explanation entry, which the chatbot translates and reads out.

---

## 9. Implementation Stages

Each stage ends with a working, demoable build. Week estimates assume a team of 3–4 developers. A compressed hackathon cut is given in §9.2.

### Stage 0 — Foundations (week 1)
- Monorepo: `apps/web` (React/Vite), `apps/api` (Express), `services/ai` (FastAPI), `infra/` (Docker Compose: Postgres+pgvector, Redis, MinIO, Ollama, SearxNG).
- Tailwind + shadcn/ui setup, i18n skeleton (react-i18next) with EN/TE/HI.
- Auth (FR-AUTH-1/2/6), RBAC middleware, audit-log middleware, CI.
- **Exit:** staff can log in, and an empty chat page renders in 3 languages.

### Stage 1 — Beneficiaries, consent, manual policy entry (week 2)
- FR-BEN-1..3, FR-AUTH-4/5, FR-POL-2/3/4/6/7/8.
- Document upload to MinIO/R2 with signed URLs (FR-POL-1, NFR-SEC-2).
- **Exit:** staff register a household, record consent and enter a policy by hand. The data is encrypted and audited.

### Stage 2 — Policy OCR and extraction (weeks 3–4)
- Preprocessing + PaddleOCR + Qwen2.5-VL extraction into a JSON schema. Validators (FR-OCR-1..6).
- BullMQ job queue between the API and the AI service, with progress events.
- Review/confirm screen with side-by-side image and low-confidence highlighting.
- Start collecting the evaluation set (anonymised sample policies from the Trust).
- **Exit:** a photo of a PM-JAY card or a private policy schedule produces confirmed policy number, provider and mobile in under 30 s.

### Stage 3 — Knowledge base and RAG (week 4)
- Admin CRUD for providers, plans, scheme rules, checklists, glossary (FR-KB-1, FR-ADM-1).
- Ingest policy wordings and scheme guidelines → chunk → bge-m3 → pgvector (FR-KB-2).
- Seed content for the priority schemes (FR-KB-3).
- **Exit:** `search_kb("PM-JAY claim documents")` returns the correct passages.

### Stage 4 — Chatbot core, English (weeks 5–6)
- LLM serving through Ollama/vLLM. Agent loop with tools (FR-CHAT-2).
- Case context pack + Redis session + summarisation (FR-CTX-1..5).
- Guardrails: system prompt, refusal rules, output classifier (FR-CHAT-3/4).
- Chat UI with SSE streaming, quick replies, upload button, source chips (FR-CHAT-1/6/8).
- Optional public plan lookup through SearxNG with staff confirmation (FR-POL-5).
- **Exit:** "What does my policy cover?" and "What is excluded?" are answered correctly and grounded, and "Which policy should I buy?" is refused.

### Stage 5 — Medical OCR and claim estimator (weeks 7–8)
- Medical extraction schema and pipeline (FR-MED-1..3).
- Rules engine as a pure, unit-tested JS/TS module (FR-CLM-1..3), with PM-JAY package rate table.
- Checklist generator for all claim types (FR-CLM-5/7). Disclaimer (FR-CLM-4).
- PDF export (FR-CLM-6).
- **Exit:** uploading a hospital bill gives a line-by-line indicative estimate and a missing-documents list, explained in chat.

### Stage 6 — Telugu and Hindi (week 9)
- IndicTrans2 in the AI service, glossary enforcement, romanised/code-mixed input handling (FR-LANG-1..4).
- Native-speaker review of UI strings, glossary and top 50 bot answers.
- **Exit:** the same Stage 4/5 demo works end-to-end in Telugu and in Hindi.

### Stage 7 — Voice (week 10)
- Browser recording (MediaRecorder), IndicConformer ASR, Indic Parler-TTS, number/date normalisation for speech (FR-VOICE-1..4).
- **Exit:** a beneficiary asks "నా పాలసీ ఎప్పుడు రెన్యూ చేయాలి?" by voice and hears the answer spoken back.

### Stage 8 — Reminders and dashboards (week 11)
- Daily renewal job, staff "due this week" view, chat banners, scheme-window reminders (FR-REM-1..4).
- Supervisor/admin dashboard and audit viewer (FR-ADM-2/3).
- **Exit:** policies expiring within 7 days appear in the dashboard and in the beneficiary's chat.

### Stage 9 — Hardening, evaluation and pilot (weeks 12–13)
- Security review (NFR-SEC), load test (NFR-PERF-4), backup/restore drill.
- Run the evaluation set and fix until the NFR-AI gates pass. Red-team the guardrails and prompt injection.
- Usability test with field staff and beneficiaries (NFR-USE). Pilot in 1–2 villages.
- **Exit:** pilot go-live checklist signed off by the Trust.

### 9.1 Stage dependency view
```mermaid
flowchart LR
  S0[0 Foundations] --> S1[1 Beneficiary + manual policy]
  S1 --> S2[2 Policy OCR]
  S0 --> S3[3 Knowledge base]
  S2 --> S4[4 Chatbot core]
  S3 --> S4
  S4 --> S5[5 Medical OCR + estimator]
  S4 --> S6[6 Telugu / Hindi]
  S6 --> S7[7 Voice]
  S1 --> S8[8 Reminders + dashboards]
  S5 --> S9[9 Hardening + pilot]
  S7 --> S9
  S8 --> S9
```
Stages 2 and 3 can run in parallel. Stage 8 can start once Stage 1 is done.

### 9.2 Hackathon / demo cut (if time is 2–5 days)
1. Docker Compose with Postgres, Redis, MinIO, Ollama.
2. Login (one staff user) + beneficiary + manual policy form.
3. Policy photo → PaddleOCR + Qwen2.5-VL → review screen.
4. Chat with tools: list policies, explain coverage, checklist, renewal date. Seeded KB for PM-JAY + 1 private insurer.
5. Hospital bill upload → rules engine estimate (room-rent cap, co-pay, non-payables, balance SI).
6. Telugu/Hindi through IndicTrans2. Voice through Whisper + Indic Parler-TTS.
7. Disclaimers and the "no recommendations" guardrail visible in the demo.

---

## 10. Risks and Mitigations
| Risk | Impact | Mitigation |
|---|---|---|
| OCR errors on poor phone photos or Telugu print | Wrong policy data | Human review screen, confidence thresholds, in-browser capture guidance (alignment frame, blur check) |
| LLM invents policy terms | Misleading advice | Grounding via tools only, "I don't know" policy, source chips, eval gates |
| Claim estimate taken as approval | Trust and legal risk | Deterministic engine, ranges, assumptions shown, mandatory disclaimer, wording reviewed by the Trust |
| Balance SI unknown | Over-estimate | Show "assuming full SI" clearly; prompt staff to capture the latest claim statement |
| GPU cost / availability | Slow or no AI | Quantised models, CPU fallback (NFR-PERF-5), queueing |
| Open-model licence limits | Legal | Licence check per model before production (§7.3) |
| Sensitive health data breach | Severe | Encryption, self-hosting, RBAC, audit, DPDP compliance, minimal retention |
| Scheme rules change | Stale answers | Admin-editable KB with "last reviewed" dates; quarterly content review |

---

## 11. Open Questions
1. **Beneficiary login:** do beneficiaries log in themselves (needs an SMS OTP gateway, which has a cost), or is all use through field staff in the MVP?
2. **Balance SI:** where should "money left to claim" come from when no claim statement is available — customer's word, staff phoning the insurer helpline, or default to full SI?
3. **Hosting:** will the Trust provide a GPU server (on-premise or cloud), or should the MVP target CPU-only?
4. **Priority schemes:** which states and insurers matter most (Telangana Aarogyasri, AP Dr. NTR Vaidya Seva, specific private insurers)? This sets the seed KB.
5. **Outbound reminders:** is SMS or WhatsApp in budget, or are in-app reminders plus staff follow-up enough?
6. **Sample data:** can the Trust share anonymised policy documents and medical bills for the evaluation set?
7. **Timeline:** is this a hackathon build (use §9.2) or a full 13-week project?
