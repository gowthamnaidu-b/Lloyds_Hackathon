# Policy Nestham — Software Requirements Specification

**Rural Insurance Awareness, Policy Tracking and Claims Support Platform**
Prepared for: Prashanti Balamandira Trust (Challenge 3)
Version: 1.4 (draft) · Date: 2026-12-09
Change in 1.1: self-hosted open-source models (24 GB GPU) replaced by free-tier cloud APIs behind a swappable AI gateway. No GPU needed.
Change in 1.4: **session-only, store-nothing design.** Policy Nestham is one in-memory chat session per customer: no database, no accounts or staff login, no beneficiary register, no saved policies, history, reminders or dashboards. Policy and medical reports are both read by the OCR service and embedded into that session's in-memory knowledge base. A consent prompt (server-enforced) precedes the first upload. Claim amounts are answered by the chatbot as indicative, step-by-step estimates (no separate rules engine). §1.5 lists the status of every requirement group; §9.2 describes the build as delivered.
Change in 1.3: voice / speech (speech-to-text, text-to-speech, the mic and read-aloud) removed from scope. Policy Nestham is text chat only; Sarvam is dropped and Bhashini is kept only as a translation fallback. FR-VOICE-1..4 and NFR-PERF-3 are withdrawn (IDs not reused); the old Stage 7 (Voice) is removed and later stages renumbered.
Change in 1.2.1: FR-POL-5 promoted to Must and specified as an agentic lookup with a person-in-the-loop OTP step on the insurer's own portal; Tavily added as the search provider.
Change in 1.2: delivery is a **hackathon build due Thu 10 Dec 2026, 09:30 IST**. §9.2 now holds the binding build plan: demo scope, timeline, team split, cut list, and the deliberate simplifications against this SRS (no Redis/BullMQ, local file storage, browser speech instead of Bhashini/Sarvam, structured KB with pgvector RAG as a stretch goal). The rest of the SRS stays the target design for the pilot. Open Question 7 resolved.

---

## 1. Introduction

### 1.1 Purpose
This document specifies the requirements for **Policy Nestham**, a multilingual, session-based web chatbot that helps Trust field staff and rural families to:

1. find the insurer's official website by name and download the customer's own policy copy there,
2. upload the policy and medical reports into a temporary, per-customer knowledge base,
3. understand coverage, exclusions, waiting periods, claim documents and the claim process in English, Telugu or Hindi, with sources, and
4. get an indicative estimate of how much of a medical bill the policy may cover.

Nothing about the customer is stored: the session is erased when the chat ends.

### 1.2 Scope
**In scope**
- A web chatbot (desktop and mobile browsers), used mainly by **field staff** with the customer present.
- **Find policy**: official-site discovery by insurer name (agentic web search), opening the insurer's own policy-download page (FR-POL-5).
- Customer consent before any document is uploaded.
- OCR and text extraction of policies and medical reports (PDF or photo) through the OCR service.
- A per-session, in-memory knowledge base (chunks + embeddings) used to ground every answer.
- Grounded answers with citations, indicative claim estimates, claim-document lists from the documents, and refusal of product advice.
- Text chat in English, Telugu and Hindi.
- AI through free-tier cloud APIs (Gemini, Groq, Tavily), with no GPU server needed.

**Out of scope (by the challenge brief or by decision)**
- Selling, recommending, comparing or approving insurance products. The system never says "buy X" or "your claim is approved".
- Filing claims with insurers, TPAs or government portals on the user's behalf.
- Logging into insurer or scheme portals with user OTPs. When there is no document, details are entered by hand (see FR-POL-2), and FR-POL-5 gives staff the official portal steps so the beneficiary can download their own policy copy, with the OTP entered only on the insurer's site.
- Payment handling of any kind.
- Voice input and spoken replies (speech-to-text, text-to-speech). Removed in v1.3; field staff read answers out where needed.
- **Storing any customer data** (v1.4): no database, files, chat history, beneficiary register, saved policies, renewal reminders, dashboards or audit trail of customer data.
- Staff login and roles (v1.4): the app runs on localhost or inside the Trust's network.
- A separate deterministic claim estimator (v1.4): indicative estimates come from the chatbot, with every step shown.

**Delivery phasing**
- **Hackathon build (due 2026-12-10 09:30 IST):** the session-only scope in §1.5 and §9.2.
- **Later:** requirements marked *Out of scope* in §1.5 need an approved data-storage design first; the stages in §9 describe that larger build.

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

### 1.5 Requirement status (v1.4, session-only design)
| Requirements | Status | Notes |
|---|---|---|
| FR-AUTH-1/2/3/6 login, roles, beneficiary login, idle timeout | Out of scope / by design | No accounts. Sessions expire after 30 min idle (FR-AUTH-6 intent) |
| FR-AUTH-4 consent | **Built** | Checkbox before the first upload, enforced by the server; not recorded anywhere (nothing is stored) |
| FR-AUTH-5 erasure | **Met by design** | Session data is erased on New chat, tab close, idle timeout or restart |
| FR-BEN-1..3 beneficiary register | Out of scope | Needs storage |
| FR-POL-1 upload policy | **Built** | PDF / JPG / PNG, several files of one policy |
| FR-POL-2/4/6/7/8 manual entry, provider list, provenance, duplicates, versions | Out of scope | Need storage; the policy is read from the document each session |
| FR-POL-5 find policy online | **Built** | Official-site discovery by name, portal page, OTP only on the insurer's site |
| FR-OCR-1..6 extraction | **Built (OCR service)** | Fields + text chunks; review screen not shown (fields only feed the chat) |
| FR-CTX-1/3 persistent case context | Replaced | In-memory session per customer |
| FR-CTX-2/5 context pack, isolation | **Built** | Policy facts + retrieved chunks; every search scoped to one session |
| FR-MED-1..3 medical reports | **Built** | Read by the OCR service; diagnosis, bill items, dates used by the chatbot |
| FR-CLM-1..4 claim estimate | Replaced | Indicative estimate by the chatbot, steps and citations shown, disclaimer always |
| FR-CLM-5 claim documents | **Built (from documents)** | Lists only documents named in the uploaded files |
| FR-CLM-6/7 PDF export, crop/livestock | Out of scope | |
| FR-CHAT-1/3/4/5/6/8 | **Built** | Chat, grounding, guardrail, simple language, streaming, source citations |
| FR-CHAT-2 agent with tools | Partly | Retrieval + single grounded answer |
| FR-CHAT-7/9 view toggle, feedback | Out of scope | |
| FR-LANG-2/3 | **Built** | Replies in EN / TE / HI, glossary terms; UI labels in English |
| FR-REM-1..4 reminders | Out of scope | Need stored policies |
| FR-KB-1..3, FR-ADM-1..3 | Out of scope | No stored knowledge base or admin |
| FR-AIG-1/2/5/7 | **Built (per module)** | Provider fallback, retries, PII placeholders, keys server-side |
| NFR-SEC-2/3/7/8 storage encryption, retention, audit | Not applicable | Nothing is stored |
| NFR-SEC-4 third-party AI | Applies | Documents go to Gemini / Groq: fictional or consented documents only |
| §6 data model | Not used | Kept as reference for a future stored design |

---

## 2. Overall Description

### 2.1 Product perspective
Policy Nestham is a new, standalone system. It follows the Trust's internal stack:

| Layer | Technology (pilot target) | Hackathon build (§9.2) |
|---|---|---|
| Frontend | React, Vite, JavaScript (ES6+), React Router, Zustand, Axios, Tailwind CSS, shadcn/ui, React Hook Form | One static chat page served by the API (plain HTML/JS, Trust colours and fonts) |
| API backend | Node.js, Express.js (includes the **AI gateway** module that calls external AI APIs) | Same |
| AI providers (free tiers) | Google Gemini API (OCR/vision, chat, translation, embeddings), Groq (chat fallback), Tavily (web search), Bhashini (translation fallback) | Gemini + Groq + Tavily; OCR service (pdfplumber, RapidOCR, Groq) |
| Database | PostgreSQL with the `pgvector` extension | **None** — in-memory session store and vector search |
| Cache / queues / sessions | Redis (BullMQ for background jobs) | In-memory sessions (30 min idle expiry); jobs run inline |
| File storage | Cloudflare R2 (S3 API); MinIO locally for development | **None** — uploads are read in memory and dropped |

### 2.2 High-level architecture

```mermaid
flowchart LR
  subgraph Browser
    UI[React chatbot UI<br/>text + camera upload]
  end
  UI -- HTTPS / SSE --> API[Node.js / Express API<br/>auth, RBAC, cases, policies,<br/>reminders, audit]
  API --> PG[(PostgreSQL + pgvector)]
  API --> RD[(Redis<br/>sessions, BullMQ,<br/>rate-limit counters, cache)]
  API --> R2[(Cloudflare R2 / MinIO<br/>encrypted documents)]
  API --> GW[AI gateway module<br/>provider adapters, fallback chain,<br/>rate limiting, PII masking, cache]
  subgraph EXT[Free-tier external APIs]
    GEM[Google Gemini API<br/>vision OCR + extraction, chat,<br/>translation, embeddings,<br/>search grounding]
    GROQ[Groq<br/>chat fallback - Llama / Qwen]
    BH[Bhashini - Govt of India<br/>translation fallback]
  end
  GW --> GEM
  GW --> GROQ
  GW --> BH
  API --> RULES[Claim estimation<br/>rules engine - deterministic]
```

### 2.3 User classes
| Role | Description | Main actions |
|---|---|---|
| **Field staff** | Trained volunteer with a smartphone or laptop, works in the field with poor connectivity | Registers beneficiaries, uploads documents, enters policies by hand, runs claim estimates, prints checklists, chats on the beneficiary's behalf |
| **Beneficiary** | Low digital literacy, prefers Telugu or Hindi | Asks about their own policies by text (or through field staff), sees renewal dates and checklists |
| **Supervisor** | Trust coordinator | Reviews staff work, sees dashboards, manages reminders |
| **Admin** | Trust IT or content owner | Manages users, the scheme and plan knowledge base, checklists, glossary and translations |

### 2.4 Operating environment
- Modern browsers (Chrome on Android 9+ is the main target). The UI must work on 360 px wide screens.
- Must work on 2G/3G links: compressed images, resumable uploads, streamed responses.
- Server: one small Linux VM without a GPU (2 vCPU, 4 GB RAM is enough) running Node, PostgreSQL and Redis. All AI runs through external APIs.

### 2.5 Design and implementation constraints
- **C-1** Must not sell, recommend or approve insurance products. Every claim estimate is labelled *indicative*.
- **C-2** AI must run on free tiers of cloud APIs. No GPU hosting. Every provider sits behind the AI gateway so a paid tier or self-hosted model can be swapped in later through configuration, with no code changes.
- **C-2a** Free tiers have low rate limits and their terms change without notice. The gateway must queue, cache and fall back between providers, and the app must degrade gracefully (e.g. "busy, please retry in a minute") instead of failing.
- **C-3** Must follow the DPDP Act 2023: explicit consent, purpose limitation, data minimisation, the right to erasure. Health and financial data are treated as sensitive.
- **C-4** Field-assisted use is the main mode. Every screen must work when staff operate it for the beneficiary.
- **C-5** All LLM output shown to users must come from the case context or the curated knowledge base. The model must not invent policy terms.
- **C-6** Time: the hackathon build had about 18.5 hours (2026-12-09 15:00 to 2026-12-10 09:30 IST). Design decisions taken against this SRS are listed in §9.2.2.

### 2.6 Assumptions and dependencies
- **A-1** When no document exists, staff collect policy details from the customer and enter them by hand.
- **A-2** Exact used/remaining sum insured is known only if it appears on a document (e.g. a policy schedule, e-card or claim statement) or the customer tells staff. Otherwise the system shows "balance unknown — assuming full SI" and says so.
- **A-3** The Trust curates the knowledge base (scheme rules, checklists, glossary). Seed content for the main schemes is part of this project.
- **A-4** Provider and model names in this document are current choices (December 2026). Free-tier limits change often, so check them in each provider's console before relying on numbers here.
- **A-5** Expected load fits free tiers: a pilot with ≤ 20 field staff and a few hundred chat messages and documents per day.
- **A-6** The hackathon demo uses only fictional sample documents (policy card, policy schedule, hospital bill) made by the team, and fictional beneficiaries. No real beneficiary data is used.
- **A-7** The hackathon team has about 4 developers, and Gemini and Groq API keys are available before 15:45 on 2026-12-09.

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
  G --> H[Optional: public lookup of plan/scheme<br/>terms via Gemini search grounding,<br/>staff confirms]
  F --> I[(Case context<br/>policies + coverage terms)]
  H --> I
  I --> J[Upload medical bills / reports]
  J --> K[OCR + extraction<br/>diagnosis, procedure, line items, amounts]
  K --> L[Rules engine: indicative claimable amount<br/>+ missing-document checklist]
  L --> M[Chatbot answers questions<br/>in chosen language]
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
| FR-AUTH-4 | Before any data is stored, the system records the beneficiary's consent: a notice is shown in their language (staff read it to the beneficiary where needed), consent is captured as a checkbox plus staff attestation, with a timestamp and the staff ID. | M |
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
| FR-POL-5 | **Agentic public lookup** (module `apps/api/src/policyResearch/`). Input: the provider / scheme name only (any name, free text). Policy number and mobile are optional; if given they are only used to block them from leaking into searches. **(a)** An LLM agent with tools (`web_search`, `fetch_url`, `record_findings`, `record_portal_access`, `finish`) searches and reads *public* official pages (insurer policy wordings, brochures, CIS, scheme guidelines, IRDAI) and returns the plan's general terms. Each term has a source URL, a quoted evidence line checked against the page text, and a confidence score. **(b)** It also finds the provider's official "download policy copy / policy status" page and returns step-by-step instructions. Staff follow these with the beneficiary: they type the policy number and mobile on the insurer's site, and the beneficiary's OTP is entered **only there**. The downloaded schedule is then uploaded for OCR (FR-OCR), which gives the customer's own details. **(c)** "Go to official site" works for **any provider name typed, with no fixed provider list**. The system searches for the provider's official website and accepts it only with independent signals: the domain matches the brand, the homepage shows an IRDAI registration (counted only when the site carries the brand) or the site is .gov.in/.nic.in, and no look-alike rival. Aggregators, brokers, news and social sites are excluded. It then finds the site's "download policy / e-card / customer login" page and redirects there in a new tab (no AI call; a few seconds the first time, cached after). When unsure (low confidence), staff choose from the candidate sites and are never auto-redirected. Redirects go only to that provider's own site (government schemes: any .gov.in/.nic.in host), so the endpoint cannot be used as an open redirect. Copy buttons are provided for the policy number and mobile. Rules: only provider, plan name and type go to the LLM and search; a PII guard blocks policy numbers, mobiles and Aadhaar-like numbers in any query or URL; terms not supported by a fetched page or a verbatim search snippet are rejected; all results need staff confirmation before saving (provenance `web_lookup`). The system never logs into portals and never receives OTPs. | M |
| FR-POL-6 | Each policy field stores its **provenance**: `ocr`, `manual`, `web_lookup` or `kb_default`, plus a confidence score and a link to the source document or page. | M |
| FR-POL-7 | Duplicate check: warn if the same policy number + provider already exists. | M |
| FR-POL-8 | Edit history: every change to a policy is versioned with who, when and what changed. | M |

### 4.4 Policy document OCR and extraction (FR-OCR)
| ID | Requirement | Pri |
|---|---|---|
| FR-OCR-1 | Pipeline: in-browser preprocessing (resize to ≤ 1600 px, deskew, compress) → one Gemini Flash vision call that reads the image or PDF (English, Telugu, Hindi print) and returns a fixed JSON schema through structured output (`responseSchema`). The Groq vision model is the fallback. Tesseract.js (`eng+tel+hin`) on the server is the last fallback when both APIs are rate-limited; it returns raw text only, and staff fill the fields. | M |
| FR-OCR-2 | Required extracted fields: **policy number, provider, registered mobile number**. Best-effort fields: plan name, policy type, insured names, SI, period start/end, premium, nominee, waiting periods, co-pay, room-rent limit, listed exclusions, helpline number, TPA name. | M |
| FR-OCR-3 | Output is validated: policy number format per provider (regex in the knowledge base), mobile = 10 digits starting with 6–9, dates parsed and checked (end after start), amounts are numeric. | M |
| FR-OCR-4 | A **review screen** shows the document image beside the extracted fields. Fields below the confidence threshold (default 0.8) are highlighted. Nothing is saved to the case context until staff confirm. | M |
| FR-OCR-5 | Multi-page PDFs and multiple photos of one policy are merged into one extraction. | M |
| FR-OCR-6 | Processing runs as a background job. The user sees progress in the chat ("Reading your document… 2 of 3 pages"). | M |
| FR-OCR-7 | Target: ≥ 95% field accuracy on the required fields for clear scans and ≥ 85% for phone photos, measured on the evaluation set (see Stage 8). | S |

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
| FR-CHAT-1 | A web chat interface: message list, text box, camera/upload button, language switcher, and quick-reply chips (e.g. "My policies", "When is renewal?", "What documents for claim?", "Check my bill"). | M |
| FR-CHAT-2 | An agent with **function calling**, using Gemini Flash as the primary model and a Groq-hosted model (e.g. Llama 3.3 70B) as the fallback when Gemini is rate-limited. Both are called through the AI gateway with the same tool definitions. Tools: `get_case_context`, `list_policies`, `get_policy_terms`, `search_kb` (RAG), `search_beneficiary_docs` (RAG), `start_document_upload`, `run_claim_estimate`, `get_claim_checklist`, `get_renewals`, `explain_term`, `web_lookup_public` (staff only, FR-POL-5). | M |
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
| FR-LANG-3 | Strategy: Gemini understands and writes Telugu and Hindi directly, so the chat model is told to reply in the user's language and is given the glossary in the prompt so insurance terms are translated consistently. When the request falls back to a Groq model (weaker in Telugu), input and output pass through Bhashini translation instead. | M |
| FR-LANG-4 | Knowledge-base articles are stored in all three languages (translated by machine, then reviewed by people). | S |

### 4.9 Renewal reminders (FR-REM)
| ID | Requirement | Pri |
|---|---|---|
| FR-REM-1 | A daily job finds policies whose renewal or end date is 30, 15, 7 or 1 day away, and policies that lapsed within the grace period. | M |
| FR-REM-2 | Reminders appear in the staff dashboard ("Renewals due this week" by village) and as a banner in the beneficiary's chat. | M |
| FR-REM-3 | Optional outbound channels: SMS through a configurable gateway, or email. Channels are pluggable because they have a cost. | C |
| FR-REM-4 | Government scheme renewal windows (e.g. PMJJBY/PMSBY auto-debit before 31 May, PMFBY seasonal enrolment cut-offs) are seeded in the KB and remind all enrolled beneficiaries. | S |

### 4.10 Knowledge base and admin (FR-KB, FR-ADM)
| ID | Requirement | Pri |
|---|---|---|
| FR-KB-1 | Admin CRUD for providers, plans, scheme rules (coverage, exclusions, sub-limits, waiting periods, claim deadlines), claim checklists per claim type, network/empanelled hospitals, the IRDAI non-payable items list, and the glossary (EN/TE/HI). | M |
| FR-KB-2 | KB documents (policy wordings, scheme guidelines as PDFs) are uploaded, chunked and embedded with the Gemini embedding API into pgvector for RAG. Embeddings are computed once per chunk and stored, so ingestion is a one-time quota cost. | M |
| FR-KB-3 | Seed content for at least: PM-JAY, Aarogyasri (Telangana / AP Dr. NTR Vaidya Seva), PMJJBY, PMSBY, PMFBY, livestock insurance, plus the 3–5 private health insurers most common in the Trust's area. | M |
| FR-ADM-1 | User management (create staff, assign villages, deactivate). | M |
| FR-ADM-2 | Dashboard: beneficiaries onboarded, policies captured, claims prepared, renewals due, OCR accuracy (from staff corrections), chatbot feedback. | S |
| FR-ADM-3 | Audit log viewer: every view or change of beneficiary data, with user, time and action. | M |

### 4.11 AI gateway (FR-AIG)
| ID | Requirement | Pri |
|---|---|---|
| FR-AIG-1 | All AI calls go through one Node module with a common interface per capability: `extractDocument`, `chat` (streaming + tools), `embed`, `translate`, `searchPublic`. Each capability has an ordered provider list set in config. | M |
| FR-AIG-2 | Per-provider rate limiting in Redis (token bucket per RPM and per-day counters), set just below each free tier's limits. When a provider returns 429 or its daily quota is used up, the gateway moves to the next provider in the list. | M |
| FR-AIG-3 | Long jobs (document extraction, KB ingestion) go through a BullMQ queue so bursts are spread out within rate limits instead of failing. | M |
| FR-AIG-4 | Caching: identical document hashes reuse earlier extraction results; repeated KB questions reuse cached answers per language. | M |
| FR-AIG-5 | PII minimisation before text-only calls: mobile numbers, policy numbers, Aadhaar fragments and names in chat prompts are replaced with placeholders (`<MOBILE_1>`, `<POLICY_1>`) and restored in the reply. Document images cannot be masked, so extraction calls send the image as is (see NFR-SEC-4). | M |
| FR-AIG-6 | Every AI call is logged with provider, model, latency, tokens, success/fallback, and no prompt content. The admin dashboard shows daily quota use per provider. | S |
| FR-AIG-7 | API keys live only on the server (environment secrets). The browser never calls an AI provider directly. | M |

---

## 5. Non-Functional Requirements

### 5.1 Security and privacy (NFR-SEC)
| ID | Requirement |
|---|---|
| NFR-SEC-1 | TLS 1.2+ everywhere. HSTS on. |
| NFR-SEC-2 | Documents in R2 are encrypted at rest (server-side, plus per-object AES-256-GCM with keys in a KMS or env-secret). Access only through short-lived signed URLs (≤ 5 minutes). |
| NFR-SEC-3 | Sensitive DB columns (mobile, policy number, medical data) are encrypted at column level (`pgcrypto` or app-level). Policy numbers are searchable through a keyed hash index. |
| NFR-SEC-4 | **Third-party AI processing.** Policy images, medical bills and chat text are sent to external AI providers. Requirements: (a) the consent notice (FR-AUTH-4) states that documents are processed by third-party AI services; (b) PII masking for text calls (FR-AIG-5); (c) **free-tier terms of some providers (including the Gemini API free tier) allow the provider to use submitted content to improve its products, and human reviewers may read it.** The pilot must use anonymised or consented sample data only, and real beneficiary health data must move to a paid tier (which excludes training on data) or a self-hosted model before wide rollout; (d) the web lookup (FR-POL-5) only sends provider and plan names, never personal identifiers. |
| NFR-SEC-5 | OWASP Top 10 controls: input validation (zod/joi), parameterised queries, rate limiting, CSRF protection, helmet headers, file-type and size checks plus malware scan (ClamAV) on uploads. |
| NFR-SEC-6 | Prompt-injection defence: text from documents and web pages is passed to the LLM as data in delimited blocks, tools are permission-scoped by role, and the LLM cannot call write tools without user confirmation. |
| NFR-SEC-7 | Retention: documents kept while consent is active. Chat transcripts kept for 1 year, then anonymised. Configurable by the admin. |
| NFR-SEC-8 | Append-only audit log, kept for 3 years. |

### 5.2 Performance (NFR-PERF)
| ID | Requirement |
|---|---|
| NFR-PERF-1 | Chat: first token within 3 s (p90) for text questions when the provider is not rate-limited. |
| NFR-PERF-2 | Policy extraction: ≤ 20 s per page (p90) when not rate-limited. When queued, the user sees their queue position. |
| NFR-PERF-4 | Capacity is bounded by free-tier quotas, not servers. Target: the pilot load in A-5 without users seeing failures. The gateway reports when daily quota use passes 80% so the Trust can decide on a paid tier. |
| NFR-PERF-5 | Degraded mode when all AI providers are out of quota: manual policy entry, saved checklists, renewal dates and the rules-based estimate (with manually entered bill totals) keep working; only chat and OCR pause. |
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
- AI models are behind a provider interface so any model (OCR, LLM, embeddings, translation) can be swapped by configuration.
- OpenAPI spec for the Node API. AI gateway adapters have contract tests with recorded provider responses so CI does not use free-tier quota.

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
POST   /policy-research           (staff only; JSON or SSE progress; FR-POL-5)
GET    /policy-research/portal?provider=<any name>   GET /policy-research/portal/:site/open  (302 to that provider's own site only)
POST   /policy-research/portal/confirm             POST /policy-research/portal/:site/verify
POST   /claim-cases               POST /claim-cases/:id/estimate
GET    /claim-cases/:id/checklist GET  /claim-cases/:id/export.pdf
POST   /chat/sessions             POST /chat/sessions/:id/messages  (SSE stream)
GET    /reminders?due_within=7d
/admin/*  (providers, plans, checklists, glossary, kb-docs, users)
```

### 7.2 AI gateway interface (internal Node module, `apps/api/src/ai/`)
```
extractDocument(file, schema)        -> JSON matching schema + confidences
chat(messages, tools, {stream})      -> streamed tokens + tool calls
embed(texts[])                       -> vectors (768-d)
translate(text, src, tgt)            -> text
searchPublic(query, allowDomains)    -> results with source URLs
```
Each function picks the first provider in its configured list that has quota left (FR-AIG-1/2).

### 7.3 Free API component list
| Need | Primary (free) | Fallbacks | Free-tier notes (check console; limits change) |
|---|---|---|---|
| Policy & medical document OCR + extraction | Gemini Flash (vision, structured JSON output) | Groq vision model → Tesseract.js (text only) | Gemini free tier: roughly 5–15 requests/min per project, daily caps set per model in AI Studio |
| Chat agent with tools | Gemini Flash | Groq (Llama 3.3 70B / Qwen) → OpenRouter free models | Groq free tier: per-model daily request and token caps (reportedly being cut further from mid-December 2026) |
| Translation (EN↔TE/HI) | Gemini (inside the chat reply) | Bhashini NMT | Bhashini is free; keys issued after approval by the Digital India BHASHINI Division |
| Embeddings | Gemini embedding model | — (store vectors once) | One-time cost at ingestion |
| Public web lookup (agent search) | Tavily Search API (free plan, no card; verbatim snippets) | Gemini Google Search grounding | Tavily: 1 credit per basic search, monthly free credits. Gemini grounded requests have their own daily free allowance |
| Public web lookup (agent reasoning) | Gemini Flash (function calling) | Groq (Llama 3.3 70B) | About 6–12 LLM calls per lookup |
| Vector store | pgvector (self-run, free) | — | — |
| Agent loop | Plain function-calling loop in Node | Vercel AI SDK or LangChain.js | — |

> **Why this mix:** Gemini covers OCR, chat, Telugu/Hindi and embeddings with one key, which keeps the build simple. Bhashini is a free translation fallback for Indian languages. Groq keeps chat working when the Gemini quota runs out.
>
> **Moving off free tiers later:** switching to a paid tier, or to the self-hosted open-source stack from v1.0 of this SRS, is a config change in the gateway.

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

Each stage ends with a working, demoable build. Week estimates assume a team of 3–4 developers and apply to the **pilot build**. The current delivery is the **hackathon build in §9.2**, which is binding until 2026-12-10 09:30 IST.

### Stage 0 — Foundations (week 1)
- Monorepo: `apps/web` (React/Vite), `apps/api` (Express), `infra/` (Docker Compose: Postgres+pgvector, Redis, MinIO).
- Tailwind + shadcn/ui setup, i18n skeleton (react-i18next) with EN/TE/HI.
- Auth (FR-AUTH-1/2/6), RBAC middleware, audit-log middleware, CI.
- Sign up for API keys: Gemini (AI Studio), Groq, Tavily. Apply for Bhashini (translation fallback) on day 1, because approval takes time.
- AI gateway skeleton with Redis rate limiter and provider fallback (FR-AIG-1/2/7).
- **Exit:** staff can log in, an empty chat page renders in 3 languages, and the gateway answers a test prompt through Gemini and falls back to Groq.

### Stage 1 — Beneficiaries, consent, manual policy entry (week 2)
- FR-BEN-1..3, FR-AUTH-4/5, FR-POL-2/3/4/6/7/8.
- Document upload to MinIO/R2 with signed URLs (FR-POL-1, NFR-SEC-2).
- **Exit:** staff register a household, record consent and enter a policy by hand. The data is encrypted and audited.

### Stage 2 — Policy OCR and extraction (weeks 3–4)
- In-browser preprocessing + Gemini vision extraction into a JSON schema, with Groq and Tesseract.js fallbacks. Validators (FR-OCR-1..6).
- BullMQ job queue paced to the free-tier rate limits, with progress events and extraction cache by file hash (FR-AIG-3/4).
- Review/confirm screen with side-by-side image and low-confidence highlighting.
- Start collecting the evaluation set (anonymised sample policies from the Trust).
- **Exit:** a photo of a PM-JAY card or a private policy schedule produces confirmed policy number, provider and mobile in under 30 s.

### Stage 3 — Knowledge base and RAG (week 4)
- Admin CRUD for providers, plans, scheme rules, checklists, glossary (FR-KB-1, FR-ADM-1).
- Ingest policy wordings and scheme guidelines → chunk → Gemini embeddings → pgvector (FR-KB-2).
- Seed content for the priority schemes (FR-KB-3).
- **Exit:** `search_kb("PM-JAY claim documents")` returns the correct passages.

### Stage 4 — Chatbot core, English (weeks 5–6)
- Agent loop with function calling through the gateway, Gemini primary and Groq fallback (FR-CHAT-2). PII masking for chat prompts (FR-AIG-5).
- Case context pack + Redis session + summarisation (FR-CTX-1..5).
- Guardrails: system prompt, refusal rules, output classifier (FR-CHAT-3/4).
- Chat UI with SSE streaming, quick replies, upload button, source chips (FR-CHAT-1/6/8).
- Optional public plan lookup through Gemini search grounding with staff confirmation (FR-POL-5).
- **Exit:** "What does my policy cover?" and "What is excluded?" are answered correctly and grounded, and "Which policy should I buy?" is refused.

### Stage 5 — Medical OCR and claim estimator (weeks 7–8)
- Medical extraction schema and pipeline (FR-MED-1..3).
- Rules engine as a pure, unit-tested JS/TS module (FR-CLM-1..3), with PM-JAY package rate table.
- Checklist generator for all claim types (FR-CLM-5/7). Disclaimer (FR-CLM-4).
- PDF export (FR-CLM-6).
- **Exit:** uploading a hospital bill gives a line-by-line indicative estimate and a missing-documents list, explained in chat.

### Stage 6 — Telugu and Hindi (week 9)
- Reply-in-user's-language prompting with the glossary, Bhashini translation for the Groq fallback path, romanised/code-mixed input handling (FR-LANG-1..4).
- Native-speaker review of UI strings, glossary and top 50 bot answers.
- **Exit:** the same Stage 4/5 demo works end-to-end in Telugu and in Hindi.

### Stage 7 — Reminders and dashboards (week 10)
- Daily renewal job, staff "due this week" view, chat banners, scheme-window reminders (FR-REM-1..4).
- Supervisor/admin dashboard and audit viewer (FR-ADM-2/3).
- **Exit:** policies expiring within 7 days appear in the dashboard and in the beneficiary's chat.

### Stage 8 — Hardening, evaluation and pilot (weeks 11–12)
- Security review (NFR-SEC), quota/load test against free-tier limits (NFR-PERF-4/5), backup/restore drill.
- Decide on free vs. paid AI tier for real beneficiary data (NFR-SEC-4c) before go-live.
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
  S1 --> S7[7 Reminders + dashboards]
  S5 --> S8[8 Hardening + pilot]
  S6 --> S8
  S7 --> S8
```
Stages 2 and 3 can run in parallel. Stage 7 can start once Stage 1 is done.

### 9.2 Hackathon build (as delivered, 2026-12-10)

#### 9.2.1 Demo (about 2 minutes, fictional files in `samples/`)
| # | Step | Requirements |
|---|---|---|
| 1 | **Find policy** → "Manipal Cigna" → opens the insurer's official customer login page | FR-POL-5 |
| 2 | **Policy** → consent → `1_policy_synthetic.pdf` read by the OCR service | FR-AUTH-4, FR-POL-1, FR-OCR |
| 3 | **Reports** → discharge summary + bill, lab report photo | FR-MED-1..3 |
| 4 | "Was my room rent within the limit?" / "How much may be paid?" → cited answer, indicative estimate | FR-CHAT-3/6/8, FR-CLM (replaced) |
| 5 | Same question in Telugu → Telugu answer with English terms in brackets | FR-LANG-2/3, FR-CHAT-5 |
| 6 | "Which policy should I buy?" → refused | FR-CHAT-4, C-1 |
| 7 | **New chat** → the customer's data is gone | FR-AUTH-5 (by design) |

#### 9.2.2 Design decisions against this SRS
| SRS | Delivered | Why |
|---|---|---|
| Stored case context, Postgres/pgvector, Redis (FR-CTX-1/3, FR-KB-2) | In-memory session per customer | Data privacy: nothing stored |
| Login, roles, registers, reminders, dashboards | Not built | Need storage / accounts |
| Deterministic claim engine (FR-CLM-1) | Indicative estimate by the chatbot, steps cited | Team decision |
| Gemini extraction in the gateway (FR-OCR-1) | Team OCR service (pdfplumber → RapidOCR → Groq), used for policies and medical reports | Already built and tested |
| Bhashini / Sarvam voice | Removed (v1.3) | Text-only |

#### 9.2.3 Repo layout
```
apps/api/src/server.js          server: chat page + APIs
apps/api/src/caseChat/          session chatbot (consent, ingest, retrieval, answers, chat page)
apps/api/src/policyResearch/    find policy (official-site discovery) + plan-terms research agent
vishnu-ocr-with-pdfplumber-for-pdf/   OCR service (Python)
samples/                        fictional test documents
```

#### 9.2.4 Run
`npm run ocr` (OCR service, port 8001) and `npm start` (http://localhost:4100). See README.md.

## 10. Risks and Mitigations
| Risk | Impact | Mitigation |
|---|---|---|
| OCR errors on poor phone photos or Telugu print | Wrong policy data | Human review screen, confidence thresholds, in-browser capture guidance (alignment frame, blur check) |
| LLM invents policy terms | Misleading advice | Grounding via tools only, "I don't know" policy, source chips, eval gates |
| Claim estimate taken as approval | Trust and legal risk | Deterministic engine, ranges, assumptions shown, mandatory disclaimer, wording reviewed by the Trust |
| Balance SI unknown | Over-estimate | Show "assuming full SI" clearly; prompt staff to capture the latest claim statement |
| Free-tier rate limits hit during a demo or busy day | Chat/OCR stop | Provider fallback chain, queueing, caching, degraded mode (NFR-PERF-5), quota alerts at 80% |
| Free-tier terms or limits change without notice | Features break or cost appears | All providers behind the gateway; switch provider or move to paid tier by config |
| Free-tier providers may use submitted data for training | Privacy / DPDP risk for health data | Sample data only in pilot, PII masking, clear consent notice, paid tier or self-hosting before real rollout (NFR-SEC-4) |
| Bhashini approval delay | No translation fallback for the Groq path | Gemini translates directly in the reply (FR-LANG-3); apply for Bhashini in Stage 0 |
| Sensitive health data breach | Severe | Encryption, RBAC, audit, DPDP compliance, minimal retention, PII masking before AI calls |
| Scheme rules change | Stale answers | Admin-editable KB with "last reviewed" dates; quarterly content review |
| Redirect sends a beneficiary to a fake / look-alike insurer site | Phishing, OTP theft | Official-site discovery needs brand-matching domain + IRDAI registration or .gov.in + no rival; aggregators and look-alikes excluded; low confidence → staff choose, no auto-redirect; redirects limited to the provider's own site; OTP never entered in Policy Nestham |
| Insurer sites block bots or are unreachable | Lookup returns few terms | Agent skips blocked sites (no evasion; honest User-Agent), tries other official sources and verbatim search snippets, returns `partial`; customer's own details still come from the downloaded policy PDF |
| Hackathon schedule overrun | Incomplete demo | Scope cut to the session-only chatbot (§1.5); demo script and fictional samples ready (§9.2.1) |
| Rate limit or bad Wi-Fi during the live demo | Demo fails on stage | Pre-warmed extraction cache, Groq chat fallback, phone hotspot, recorded backup video |

---

## 11. Open Questions
1. **Beneficiary login:** do beneficiaries log in themselves (needs an SMS OTP gateway, which has a cost), or is all use through field staff in the MVP?
2. **Balance SI:** where should "money left to claim" come from when no claim statement is available — customer's word, staff phoning the insurer helpline, or default to full SI?
3. **Real data on free tiers:** is the Trust comfortable sending real beneficiary documents to free-tier AI APIs during the pilot, or should the pilot use only sample data until a paid tier (small cost per month at pilot volume) is approved?
4. **Priority schemes:** which states and insurers matter most (Telangana Aarogyasri, AP Dr. NTR Vaidya Seva, specific private insurers)? This sets the seed KB.
5. **Outbound reminders:** is SMS or WhatsApp in budget, or are in-app reminders plus staff follow-up enough?
6. **Sample data:** can the Trust share anonymised policy documents and medical bills for the evaluation set?
7. ~~**Timeline:** is this a hackathon build (use §9.2) or a full 12-week project?~~ **Resolved (v1.2):** hackathon build due 2026-12-10 09:30 IST per §9.2. The 12-week plan applies to the pilot.
