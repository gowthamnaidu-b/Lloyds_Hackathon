# Policy Nestham: Production Technical Architecture

**Product:** Policy Nestham, a multilingual insurance customer-support chatbot for Prashanthi Balamandira Trust (Lloyds Hackathon, Challenge 3, Team Data Forge).
**Codebase name:** `ruralcare`. The UI shows "Policy Nestham"; package names, environment variables and file names keep the `ruralcare` / `RURALCARE_*` identifiers.
**Status of this document:** Sections 2–3 describe the system **as built** in this repository. Sections 4–14 describe the **target production architecture**. Anything not yet built is marked **[to build]**.

---

## Contents

1. [Goals and design principles](#1-goals-and-design-principles)
2. [Current architecture (as built)](#2-current-architecture-as-built)
3. [Component deep dive](#3-component-deep-dive)
4. [Target production architecture](#4-target-production-architecture)
5. [Runtime request flows](#5-runtime-request-flows)
6. [Data architecture and lifecycle](#6-data-architecture-and-lifecycle)
7. [Security and privacy architecture](#7-security-and-privacy-architecture)
8. [AI layer architecture](#8-ai-layer-architecture)
9. [Scalability and performance](#9-scalability-and-performance)
10. [Reliability, availability and degradation](#10-reliability-availability-and-degradation)
11. [Deployment topologies](#11-deployment-topologies)
12. [CI/CD and release engineering](#12-cicd-and-release-engineering)
13. [Observability](#13-observability)
14. [Configuration and secrets](#14-configuration-and-secrets)
15. [Gap analysis: hackathon build to production](#15-gap-analysis-hackathon-build-to-production)
16. [Appendix: API surface, tech stack, repository map](#16-appendix)

---

## 1. Goals and design principles

### 1.1 What the system does

| Capability | Description |
|---|---|
| **Find the policy** | From an insurer's name, find and verify the insurer's **official** website and open its "download policy / customer login" page. The customer logs in and enters the OTP on the insurer's site, never in our app. |
| **Read documents** | Read policy PDFs, scans and phone photos, plus medical reports and bills, using OCR plus LLM extraction. |
| **Answer questions** | Answer only from that customer's own documents, with `[S1]`-style citations, in English, Telugu, Hindi, Tamil or Kannada, by text or voice, with read-aloud. |
| **Claim summary** | A one-page claim-focused PDF in the chosen language, downloaded or sent on WhatsApp. |

### 1.2 Architectural principles

| # | Principle | Consequence for the architecture |
|---|---|---|
| P1 | **Store nothing about customers** | No database for customer data. Sessions are volatile and expire after 30 minutes idle. No document, chat or PDF is written to disk. |
| P2 | **Answers grounded in the customer's documents** | Retrieval-augmented generation (RAG) scoped to one session. Citations are mandatory. Product advice is refused by a deterministic guardrail. |
| P3 | **Provider independence** | All AI and search calls go through adapter chains (Gemini → Groq, Tavily → Gemini). A provider can be added, removed or replaced (including a local model) by configuration. |
| P4 | **Cheap to run, simple to operate** | Two services, five Node runtime dependencies, one command to start. Runs on one ordinary computer or one small cloud VM. |
| P5 | **Thin clients** | Phones need only a browser. There is no app to install and no build step for the UI. Works on low-end Android devices. |
| P6 | **Safe by default** | Consent before upload, PII masking before AI calls, an SSRF-guarded web fetcher, official-site verification against phishing, non-root containers, and an internal-only OCR service. |

---

## 2. Current architecture (as built)

### 2.1 Context diagram

```mermaid
flowchart LR
  Staff["Field staff and families<br/>(phone / tablet / laptop browser)"]
  subgraph Host["One host: Trust computer (Docker Compose)"]
    API["api container<br/>Node.js 22 + Express 5<br/>:4100"]
    OCR["ocr container<br/>Python 3.12 + FastAPI<br/>:8001 (internal only)"]
    VOL[("providers volume<br/>insurer → official site<br/>(public data only)")]
  end
  Gemini["Google Gemini API<br/>answers, embeddings, image reading,<br/>TTS, search fallback"]
  Groq["Groq API<br/>backup LLM, Whisper STT,<br/>document field extraction"]
  Tavily["Tavily Search API<br/>official-site discovery"]
  WA["Meta WhatsApp Cloud API<br/>(optional)"]
  Insurer["Insurer's official website<br/>(customer login + OTP)"]

  Staff -- "HTTP :4100 (Wi-Fi LAN)" --> API
  API -- "HTTP (compose network)" --> OCR
  API --- VOL
  API --> Gemini
  API --> Groq
  API --> Tavily
  API --> WA
  OCR --> Groq
  Staff -. "redirect (no referrer)" .-> Insurer
```

### 2.2 Containers and responsibilities

| Container | Tech | Responsibilities | Exposure |
|---|---|---|---|
| `api` | Node.js 22 (ES modules), Express 5, Multer, unpdf, `@google/genai`, `groq-sdk` | Serves the single-page UI (`chat.html`). Session API (`/api/sessions`), policy research API (`/api/policy-research`), RAG pipeline, AI fallback chains, claim summary, WhatsApp sender, speech-to-text and text-to-speech proxy. | Published on `${RURALCARE_BIND}:4100`, default `127.0.0.1` |
| `ocr` | Python 3.12, FastAPI, Uvicorn, pdfplumber, PyMuPDF, RapidOCR (ONNX), Tesseract, Pillow, Groq SDK | `/extract`: PDF text and tables, OCR of photos and scans, policy field extraction with validation and cross-checks. `/render/summary-pdf`: multilingual A4 PDF rendering (HarfBuzz shaping, Noto fallback fonts). `/health`. | **Not published.** Reachable only on the Compose network at `http://ocr:8001` |

Both images run as **non-root** users, define a Docker `HEALTHCHECK`, and use `restart: unless-stopped`. `api` starts only after `ocr` is healthy (`depends_on: condition: service_healthy`).

### 2.3 Codebase size

Roughly **5,900 lines** of application code across `apps/api/src` and `ocr/`, with unit and integration tests in both (`node:test`, `pytest`) and an LLM-judged answer evaluation in `eval/`.

---

## 3. Component deep dive

### 3.1 API service (`apps/api/src`)

```mermaid
flowchart TB
  subgraph server.js
    MW["Security headers middleware<br/>nosniff, no-referrer, DENY frames, no-store<br/>JSON body limit 20 KB"]
  end
  MW --> CC["caseChat router<br/>/api/sessions"]
  MW --> PR["policyResearch router<br/>/api/policy-research"]
  MW --> UI["GET / → chat.html"]

  subgraph caseChat
    CC --> STORE["store.js<br/>in-memory Map, 30 min idle TTL,<br/>max 500 sessions"]
    CC --> ING["ingest.js<br/>read policy / report → chunks"]
    CC --> ANS["answer.js<br/>guardrails, prompt, SSE stream"]
    CC --> REP["report.js<br/>claim summary + PDF input"]
    CC --> WAS["whatsapp.js<br/>Meta Graph API sender"]
    ING --> CHK["chunker.js<br/>900-char chunks, 150 overlap,<br/>page numbers kept"]
    ANS --> SRCH["search.js<br/>hybrid: embeddings cosine + BM25"]
    ANS --> MASK["mask.js<br/>PII → placeholders"]
    ANS --> AI["ai.js<br/>provider chains, cooldowns,<br/>retries, STT, TTS"]
  end

  subgraph policyResearch
    PR --> DISC["discover.js<br/>official-site discovery + scoring"]
    PR --> DIR["directory.js<br/>providers.json cache"]
    PR --> AGT["agent.js<br/>research agent (tool loop)"]
    AGT --> FP["fetchPage.js<br/>SSRF-guarded fetch"]
    DISC --> SE["search.js<br/>Tavily → Gemini search chain"]
    AGT --> LLM["llm.js<br/>Gemini → Groq chain, RPM pacing"]
  end
  ING --> OCRC["ocrClient.js → ocr service"]
  REP --> OCRC
```

**Key behaviours**

| Area | Implementation |
|---|---|
| Session store | `Map` in process memory. Swept every ≤ 60 s. Entries expire after `SESSION_IDLE_MINUTES` (default 30). There is a hard cap of 500 sessions; above it, new sessions get HTTP 503. The UI ends the session on tab close (`navigator.sendBeacon` → `POST /:id/end`). |
| Uploads | Multer memory storage. Policy: ≤ 10 files, ≤ 20 MB each. Audio: 1 file, ≤ 10 MB. **Consent is required** before any upload or transcription. |
| Context selection | Small cases (a schedule and a few reports) are sent **whole**. Large policy wordings use hybrid retrieval: Gemini embedding cosine similarity blended with BM25, with medical reports always included. The question is embedded only in search mode, to save quota. |
| Answer streaming | Server-Sent Events: `sources` → `token…` → `done` / `error`, plus `reset` when a provider fails mid-stream and the next one takes over. |
| Guardrails | A deterministic regex refusal for product advice ("which policy should I buy"). The prompt rules enforce citations, waiting-period and member checks, exclusions and limits, and "indicative estimate" wording for amounts. A glossary keeps insurance terms consistent per language. |
| PII masking | Mobile numbers, Aadhaar-like numbers and the case's known policy and member numbers become stable placeholders (`<MOBILE_1>`) before any AI call, and are restored in the reply. |

### 3.2 OCR / document service (`ocr/`)

| Stage | Detail |
|---|---|
| Type detection | Magic-byte check (`detect_type`). The client's file name is never used on disk. Temp files go to a `mkdtemp` directory deleted in `finally`. |
| PDF with a text layer | `pdfplumber`, keeping tables as rows. Below 100 characters per page counts as "scanned". |
| Scans and photos | Rendered at 200 DPI, longest side capped at 2,000 px. OCR engines in order: **RapidOCR** (PaddleOCR models on ONNX, local) → **Tesseract**. Pages no engine can read are transcribed by the Groq vision model (≤ 10 pages, flagged for review at confidence 0.75). |
| Field extraction | Groq `openai/gpt-oss-120b` (fallback `gpt-oss-20b`) at temperature 0. JSON is validated against a schema and cross-checked against the source text. Required fields: policy/card number, insurer/scheme, phone. Fields below 0.8 confidence go to `needs_review`. |
| Vision cross-check | For photos and scans, a second independent read by the vision model. Disagreements on key fields go to review. |
| Resilience | HTTP 429 retried with exponential backoff (2, 4, 8, 16 s, 5 attempts). Invalid JSON twice → fallback model. |
| PDF rendering | PyMuPDF with HarfBuzz shaping and Noto fallback fonts, so Telugu, Hindi, Tamil and Kannada render correctly without installing fonts. Built **in memory**, about 40–50 KB. |
| Run logs | `runs/`, keeping the newest 200: sizes, engines and timings only. `RUN_LOG_CONTENT = False`, so no document text, prompts or values are written. |

### 3.3 Find-policy pipeline (`policyResearch/`)

1. Search for `"<name> official website"` (Tavily, then Gemini search grounding as fallback). Drop aggregators, brokers, news, social and company-data sites (`NOT_PROVIDER_SITES`).
2. Score candidates on search rank, brand-matching domain, brand in result titles, and an Indian domain beating a foreign look-alike.
3. Fetch the top 3 homepages through the **SSRF-guarded** fetcher. Check for IRDAI registration (counted only alongside the brand), the brand named on the page, and `.gov.in` / `.nic.in`.
4. Assign confidence: **high** = brand + (IRDAI or gov); **medium** = exact brand domain with no rival; **low** = staff choose from the candidates. **No automatic redirect** at low confidence.
5. Find the portal page (download policy / login), preferring `staff_verified` → `agent_found` → `discovered_page` → `homepage`, cached in `providers.json`. Public data only.
6. The redirect goes only to that provider's own site, with `rel="noopener noreferrer"` and no referrer, so the insurer can't tell which beneficiary was sent.

---

## 4. Target production architecture

### 4.1 Logical architecture

```mermaid
flowchart TB
  subgraph Clients
    PWA["Staff browsers (PWA)<br/>Android Chrome, desktop"]
  end

  subgraph Edge["Edge [to build]"]
    CDN["CDN + WAF + DDoS protection<br/>TLS 1.2+/1.3, HSTS, bot rules"]
  end

  subgraph Region["Cloud region in India (e.g. Mumbai / Hyderabad)"]
    LB["Load balancer / reverse proxy<br/>TLS termination, rate limits,<br/>request size limits"]
    AUTH["Identity provider (OIDC) [to build]<br/>staff accounts, MFA, roles"]

    subgraph AppTier["App tier: stateless, autoscaled"]
      API1["api replica 1"]
      API2["api replica 2"]
      APIn["api replica N"]
    end

    subgraph StateTier["Volatile state [to build]"]
      REDIS[("Redis (no persistence)<br/>sessions with 30-min TTL,<br/>rate-limit counters,<br/>AI cooldown state")]
    end

    subgraph DocTier["Document tier: internal only"]
      Q[["Job queue<br/>(BullMQ on Redis) [to build]"]]
      OCR1["ocr worker 1"]
      OCRn["ocr worker N"]
    end

    PG[("Small managed Postgres or object store<br/>providers directory only<br/>(public data, backed up) [to build]")]

    subgraph Obs["Observability [to build]"]
      OTEL["OpenTelemetry collector"]
      PROM["Metrics (Prometheus)"]
      LOGS["Logs (Loki / cloud logging)<br/>PII-free"]
      GRAF["Dashboards + alerts (Grafana)"]
    end

    SM["Secret manager<br/>API keys, WhatsApp token"]
  end

  subgraph External["External providers"]
    GEM["Gemini (paid tier / Vertex AI)"]
    GRQ["Groq"]
    TAV["Tavily"]
    META["WhatsApp Cloud API"]
    LOCAL["Optional local LLM<br/>(Ollama / vLLM) [to build]"]
  end

  PWA --> CDN --> LB
  LB --> AUTH
  LB --> API1 & API2 & APIn
  API1 & API2 & APIn --> REDIS
  API1 & API2 & APIn --> Q --> OCR1 & OCRn
  API1 & API2 & APIn -->|"sync: /render/summary-pdf"| OCR1
  API1 & API2 & APIn --> PG
  API1 & API2 & APIn --> GEM & GRQ & TAV & META & LOCAL
  OCR1 & OCRn --> GRQ
  API1 & OCR1 --> OTEL --> PROM & LOGS --> GRAF
  SM -. injected at start .-> API1 & OCR1
```

### 4.2 Key production decisions

| Decision | Choice | Why |
|---|---|---|
| **Session state** | Move from the in-process `Map` to **Redis with persistence disabled** (`save ""`, `appendonly no`), per-key TTL = idle timeout, and encryption in transit. | The in-process store limits the system to one replica: a restart wipes every session and the load balancer can't spread load. A non-persistent Redis keeps the **"nothing stored"** promise (data lives only in RAM, expires by TTL, and is never written to disk) while making the API tier stateless and horizontally scalable. The interim alternative is sticky sessions on the load balancer with a single replica per session. |
| **Document processing** | Asynchronous **job queue** between API and OCR workers for uploads. The UI shows progress and queue position (SRS NFR-PERF-2). | OCR and LLM extraction take seconds to tens of seconds per page. A queue absorbs bursts, enables retries and lets OCR workers scale independently of the API. |
| **Compute** | Containers on a managed platform: **Cloud Run / ECS Fargate** for the pilot, **Kubernetes** at multi-NGO scale. | Same Docker images as today. Scale-to-zero suits NGO cost constraints. |
| **Region** | Indian cloud region, with AI endpoints in India where the chosen model is offered there. | Data residency, latency for Indian users, and India's DPDP Act 2023 obligations. |
| **AI tier** | **Paid / enterprise tiers** of the AI providers in production. | Free tiers have tight quotas, and some providers' free-tier terms allow using submitted content to improve their products. That isn't acceptable for medical documents. |
| **Identity** | OIDC provider (e.g. Keycloak, Auth0, Cognito) with staff accounts and MFA; roles `field_staff` and `admin`. | Today there is no login, so the app must stay on the Trust's LAN. Production exposure to the internet requires authentication. |
| **Providers directory** | Move `providers.json` from a Docker volume to a small managed table or object store with backups and an admin edit UI. | It's the only durable data (public insurer URLs) and is shared across replicas. |

---

## 5. Runtime request flows

### 5.1 Session start, consent and document upload

```mermaid
sequenceDiagram
  autonumber
  participant U as Staff browser
  participant A as api
  participant S as Session store
  participant O as ocr
  participant G as Groq
  participant E as Gemini (embeddings)

  U->>A: POST /api/sessions {language}
  A->>S: create session (id, TTL 30 min)
  A-->>U: {id, whatsapp_sender}
  U->>A: POST /api/sessions/:id/consent {agreed:true}
  A->>S: consent = true
  U->>A: POST /:id/documents?kind=policy (multipart, ≤10×20 MB)
  A->>O: POST /extract?no_cache=true (files)
  O->>O: detect type → pdfplumber / render + RapidOCR → Tesseract
  O->>G: field extraction (JSON, temperature 0) + vision cross-check
  O-->>A: fields, confidence, needs_review, text chunks per page
  A->>A: chunk (900 chars, 150 overlap, page refs)
  A->>E: embed chunks (masked text)
  A->>S: add document + chunks + vectors
  A-->>U: document card (fields to review)
```

### 5.2 Asking a question (RAG with streaming)

```mermaid
sequenceDiagram
  autonumber
  participant U as Staff browser
  participant A as api
  participant S as Session store
  participant E as Gemini embeddings
  participant L as LLM chain (Gemini → Groq)

  U->>A: POST /:id/chat {message, language} (SSE)
  A->>A: advice guardrail (regex) → refuse if product advice
  A->>S: load chunks, history, PII map
  alt small case
    A->>A: mode = all (send whole case)
  else large policy wording
    A->>E: embed masked query
    A->>A: hybrid score = cosine + BM25, reports always included
  end
  A-->>U: event: sources [S1..Sn]
  A->>L: system prompt + glossary + masked sources + last 6 turns
  loop tokens
    L-->>A: token
    A-->>U: event: token (placeholders restored)
  end
  opt provider fails mid-stream
    A-->>U: event: reset
    A->>L: next provider in chain
  end
  A->>S: save turn
  A-->>U: event: done
```

### 5.3 Find the policy online

```mermaid
sequenceDiagram
  autonumber
  participant U as Staff browser
  participant A as api (policyResearch)
  participant D as providers directory
  participant T as Tavily (→ Gemini search)
  participant W as Candidate websites
  participant I as Insurer portal

  U->>A: GET /api/policy-research/portal?provider=Star Health
  A->>D: cached official site + verified portal page?
  alt cache miss
    A->>T: "<name> official website"
    A->>A: drop aggregators/brokers, score domains
    A->>W: SSRF-guarded fetch of top 3 homepages
    A->>A: IRDAI / brand / .gov.in checks → confidence
    A->>D: save public result
  end
  A-->>U: site, confidence, portal link, steps
  U->>A: GET /portal/:site/open
  A-->>U: 302 to official portal (no referrer)
  U->>I: customer enters mobile, policy no., DOB, OTP (on insurer's site)
  I-->>U: policy PDF downloaded on device
  U->>A: POST /portal/:site/verify ("this page worked") → staff_verified
```

### 5.4 Claim summary and WhatsApp

```mermaid
sequenceDiagram
  autonumber
  participant U as Staff browser
  participant A as api
  participant L as LLM chain
  participant O as ocr (/render)
  participant M as Meta WhatsApp Cloud API

  U->>A: POST /:id/summary {language} (SSE)
  A->>L: claim-focused summary from case facts + chat history
  L-->>A: Markdown (streamed)
  A-->>U: summary preview (customer reviews it)
  U->>A: GET /:id/summary.pdf
  A->>O: POST /render/summary-pdf {markdown, title, footer}
  O-->>A: PDF bytes (in memory, ~40–50 KB)
  A-->>U: attachment
  alt Trust number configured
    U->>A: POST /:id/whatsapp {to, language}
    A->>M: upload media + send (template with document header)
    M-->>A: message id
    A-->>U: sent (number not stored or logged)
  else not configured
    U->>U: navigator.share(file) or wa.me link on the staff device
  end
```

### 5.5 Voice

| Direction | Flow |
|---|---|
| Speech to text | Browser `MediaRecorder` (webm/opus, mp4 or ogg) → `POST /:id/transcribe` (≤ 10 MB, consent required) → Groq Whisper `whisper-large-v3` → Gemini fallback → text placed in the input box for staff to check before sending. |
| Text to speech | Browser `speechSynthesis` first, if a voice exists for the language. Otherwise `POST /:id/speak` → Gemini TTS models, with **numbers masked** (mobile and policy numbers are not sent to the speech service). |

---

## 6. Data architecture and lifecycle

### 6.1 Data inventory

| Data | Sensitivity | Where it lives | Lifetime | Leaves the host? |
|---|---|---|---|---|
| Uploaded files (policy, reports, bills) | **High** (health, PII) | API memory (Multer) → OCR temp dir | Request duration; temp dir removed in `finally` | Pages to Groq (extraction, vision) |
| Extracted text chunks and fields | **High** | Session store | Session (≤ 30 min idle) | Masked chunks to Gemini (embeddings, answers) |
| Embedding vectors | Medium | Session store | Session | No |
| Chat history | **High** | Session store | Session | Last 6 turns, masked, to the LLM |
| PII placeholder map | **High** | Session store | Session | No |
| Consent flag | Low | Session store | Session | No |
| Claim summary (Markdown and PDF) | **High** | Session store / in-memory response | Session | To Meta only if WhatsApp is used |
| Patient WhatsApp number | **High** | Request only | One request; not stored or logged | To Meta |
| Voice recordings | **High** | Request memory | One request | To Groq / Gemini |
| Providers directory | Public | `providers.json` volume → managed store | Durable | No |
| OCR run logs | Low (metadata only) | `ocr/runs/` (newest 200) | Rolling | No |

### 6.2 Session lifecycle

```mermaid
stateDiagram-v2
  [*] --> Created: POST /api/sessions
  Created --> Consented: POST /consent
  Consented --> Active: upload / chat / summary
  Active --> Active: activity resets the idle timer
  Active --> Erased: New chat (DELETE / POST end)
  Active --> Erased: tab closed (sendBeacon)
  Active --> Erased: 30 min idle (TTL sweep)
  Created --> Erased: idle / restart
  Active --> Erased: server restart (volatile by design)
  Erased --> [*]
```

There is no RPO or RTO for customer data, by design: losing a session on restart is the intended behaviour, not a failure. The only state that needs backup is the providers directory.

---

## 7. Security and privacy architecture

### 7.1 Controls already in the code

| Threat | Control | Where |
|---|---|---|
| Clickjacking, MIME sniffing, referrer leaks, caching of sensitive pages | `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store`; `x-powered-by` off | `server.js` |
| Oversized payloads | JSON ≤ 20 KB; uploads ≤ 10 × 20 MB; audio ≤ 10 MB; summary Markdown ≤ 20,000 chars | `server.js`, `router.js`, `service.py` |
| Processing without consent | Uploads and transcription refused until `POST /consent` | `router.js` |
| PII exposure to AI providers | Masking of mobile, Aadhaar-like and known policy/member numbers before every AI call | `mask.js` |
| SSRF through LLM-chosen URLs | http(s) on default ports only; DNS resolved and **private, loopback and link-local addresses blocked** (including IPv4-mapped IPv6) | `fetchPage.js` |
| Phishing / look-alike insurer sites | Brand domain + IRDAI / gov checks, an aggregator blocklist, no auto-redirect at low confidence, redirects only to the provider's own domain | `discover.js`, `sites.js`, `directory.js` |
| Credential and OTP capture | The OTP is entered only on the insurer's site; the app never asks for it | UX + `directory.js` steps |
| Prompt injection from documents and web pages | Document and web text passed as delimited **data**, with no tools exposed to document content | `answer.js`, `agent.js` |
| Harmful product advice | Deterministic refusal before any LLM call | `answer.js` |
| Lateral movement | `ocr` not published; non-root containers; slim base images | `docker-compose.yml`, Dockerfiles |
| Client-controlled file paths | Uploads stored as `upload_<i>` in a fresh temp dir; type checked by content | `service.py` |

### 7.2 Production additions [to build]

| Area | Requirement |
|---|---|
| Transport | TLS 1.2+ everywhere, HSTS, TLS between the load balancer and services (or a private network with mTLS in Kubernetes). Required for the microphone, which browsers allow only on HTTPS. |
| Authentication | OIDC staff login, MFA for admins, short-lived sessions, CSRF protection on state-changing routes (SameSite cookies + token). |
| Authorisation | Session IDs bound to the authenticated staff user (today a session ID alone authorises access). |
| Rate limiting | Per user and per IP limits on `/chat`, `/documents`, `/transcribe` and `/portal`, held in Redis; global AI spend caps. |
| Content Security Policy | Strict CSP (`default-src 'self'`; inline scripts moved to a file or given a nonce), `Permissions-Policy` allowing only the microphone. |
| Upload safety | Malware scanning (e.g. ClamAV sidecar) before OCR; decompression-bomb limits on images and PDFs. |
| Secrets | Secret manager (no `.env` on servers), rotation of the WhatsApp system-user token and API keys. |
| Supply chain | Locked dependencies (`package-lock.json`, pinned Python requirements), image scanning (Trivy / Grype), SBOM, Dependabot. |
| Disk writes | Disable the OCR extraction cache in production (see §15, item 1). Read-only root filesystem with `tmpfs` for temp dirs. |
| Audit | A PII-free audit trail of who started sessions, uploads (counts and types), summary sends and admin changes. |

### 7.3 Compliance (India)

| Obligation | How the architecture meets it |
|---|---|
| **Digital Personal Data Protection Act, 2023** | Explicit consent before processing (implemented). Purpose limitation (one session, one customer). Data minimisation and storage limitation (nothing stored). Data processor agreements with AI providers [to build]. A notice in all 5 languages [to build]. |
| Health data sensitivity | Masking before AI calls; production AI tiers with no training on customer data; Indian-region processing where the model is available there. |
| Insurance (IRDAI) | The app gives no product advice (deterministic refusal) and labels amounts as *indicative estimates*. Official-site verification uses IRDAI registration signals. |

---

## 8. AI layer architecture

### 8.1 Provider chains

```mermaid
flowchart LR
  subgraph Chat["Chat / answers / summary"]
    G1["Gemini model 1<br/>(GEMINI_MODEL)"] --> G2["Gemini flash-lite"] --> G3["Gemini lite (older)"] --> GQ["Groq gpt-oss-120b"]
    GQ -. "[to build]" .-> LO["Local model (Ollama)"]
  end
  subgraph Emb["Embeddings"]
    GE["gemini-embedding-001"] -->|"quota / failure"| BM["BM25 keyword only"]
  end
  subgraph STT["Speech to text"]
    W1["Groq whisper-large-v3"] --> W2["Gemini"]
  end
  subgraph TTS["Read aloud"]
    B1["Browser speechSynthesis"] --> T1["Gemini TTS models"]
  end
  subgraph Search["Web search"]
    TV["Tavily"] --> GS["Gemini search grounding"]
  end
  subgraph Extract["Document extraction (ocr)"]
    X1["Groq gpt-oss-120b"] --> X2["Groq gpt-oss-20b"]
    V1["Groq vision model"]
  end
```

### 8.2 Resilience inside the chain (`ai.js`, `llm.js`)

| Mechanism | Behaviour |
|---|---|
| Retryable errors | 408, 429, 500, 502, 503 and 504 move to the next adapter. |
| Quota-aware cooldown | `retryDelay` / "retry in …" is parsed from provider errors. A daily quota or a wait over 120 s puts that provider in **cooldown** (up to 6 h), so later requests skip it immediately. |
| Pacing | Per-provider minimum interval from `GEMINI_RPM` (8) and `GROQ_RPM` (25) for the research agent. |
| Timeouts | Per-call timeout (`RESEARCH_LLM_TIMEOUT_MS`, default 60 s for research) and request abort signals passed end to end. |
| Mid-stream failover | The SSE `reset` event lets the UI drop partial text while the next provider restarts the answer. |

**Production change [to build]:** keep cooldown state in **Redis** so all replicas share it. Today each process learns quotas on its own.

### 8.3 Answer quality controls

| Control | Detail |
|---|---|
| Grounding | Only case facts and retrieved sources go in the prompt. Every claim must cite `[S#]`. |
| Domain rules in the prompt | Check policy type, member, waiting periods (with dates), exclusions, sub-limits, room/ICU limits and co-pay, and state which rule decides. Amounts are an "indicative estimate" with every step shown. |
| Multilingual consistency | Per-language glossary (e.g. Waiting period = వేచి ఉండే కాలం), English term in brackets on first use. |
| Thinking budget | `GEMINI_THINKING_BUDGET` (default 1024 tokens) reduces wrong "Yes, …" openings at a cost of 5–10 s. |
| Evaluation | `eval/cases.json` + `eval/judge.mjs`: 12 synthetic sample documents with reference text, scored by an LLM judge. **[to build]** Run it as a CI gate on every prompt or model change, and track scores per release. |

---

## 9. Scalability and performance

### 9.1 Targets (from the SRS)

| ID | Target |
|---|---|
| NFR-PERF-1 | Chat first token ≤ 3 s (p90) when the provider isn't rate-limited |
| NFR-PERF-2 | Policy extraction ≤ 20 s per page (p90); queue position shown when queued |
| NFR-PERF-6 | First load ≤ 300 KB gzipped; usable on 3G (about 400 kbps) |

### 9.2 Bottlenecks and how to scale

| Bottleneck | Today | Production approach |
|---|---|---|
| **AI provider quotas** (the main limit) | Free tiers; chains and cooldowns | Paid tiers with committed quotas; a per-tenant spend cap; a local model as overflow |
| Session memory | One process, ≤ 500 sessions | Redis with `maxmemory` + TTL; size estimate below |
| OCR CPU | One container, synchronous | Queue + N workers; autoscale on queue depth; RapidOCR is CPU-only, so no GPU is needed |
| API concurrency | One Node process | N stateless replicas behind the load balancer; SSE needs proxy buffering off and idle timeouts ≥ 120 s |
| PDF rendering | Synchronous call to `ocr` | Unchanged (fast, about 40–50 KB output); can move to a dedicated render worker if needed |

**Memory per session (estimate):** chunk text is small (≈ 900 chars per chunk). Embedding vectors dominate: with `gemini-embedding-001` at its default dimensionality, a long policy of about 100 chunks uses a few MB. Plan Redis capacity as *peak concurrent sessions × ~5 MB*, verify with load tests, and consider reduced-dimension embeddings to cut this.

### 9.3 Front-end performance

The UI is a single HTML file with plain JavaScript, no framework and no build step, which comfortably meets the 300 KB budget. **[to build]** Add a service worker for an offline shell (PWA install, faster repeat loads), gzip/Brotli at the edge, and long-cache static assets once they are split out of the HTML.

---

## 10. Reliability, availability and degradation

### 10.1 Proposed service levels

| SLI | SLO (pilot) |
|---|---|
| Availability of the UI and session API | 99.5% monthly |
| Chat success (an answer streamed without an error event) | ≥ 98% of requests |
| Chat first-token latency | p90 ≤ 3 s |
| Document extraction latency | p90 ≤ 20 s per page |

### 10.2 Failure modes

| Failure | Behaviour |
|---|---|
| Gemini quota exhausted | Chain moves to the other Gemini models, then Groq. Embeddings fall back to BM25 keyword search. |
| All LLMs unavailable | Uploads and document cards still work; chat returns a clear 503. **[to build]** Degraded mode per SRS NFR-PERF-5: extracted fields and checklists shown without generation. |
| Tavily down | Gemini search grounding; cached directory entries still work. |
| OCR engines unavailable | Groq vision transcription; pages flagged for review. |
| `ocr` container down | `api` waits for it at start (health dependency); upload and PDF return errors; the Docker restart policy recovers it. **[to build]** Readiness probes plus at least 2 replicas. |
| WhatsApp API error | Error shown; the staff device's WhatsApp (`navigator.share` / `wa.me`) is always available. |
| API restart | Sessions are lost by design; staff start a new chat. With Redis, sessions survive API restarts but not Redis restarts. |

### 10.3 Health checks

| Service | Check |
|---|---|
| api | `GET /` every 30 s (Dockerfile `HEALTHCHECK`). **[to build]** Dedicated `/healthz` (liveness) and `/readyz` (OCR reachable, at least one AI provider out of cooldown). |
| ocr | `GET /health` returns models and engines; every 30 s. |

---

## 11. Deployment topologies

### 11.1 Topology A: single Trust machine (current)

```mermaid
flowchart LR
  P["Staff phones<br/>(Trust Wi-Fi)"] -->|"http://<pc-ip>:4100"| H
  subgraph H["Trust computer: Docker Compose"]
    A["api"] --> O["ocr"]
  end
  H --> C["Cloud AI APIs"]
```

* `docker compose up --build -d`; `RURALCARE_BIND=0.0.0.0` for LAN access.
* Add a local HTTPS reverse proxy (e.g. Caddy with an internal CA) so the microphone works on phones.
* **Use:** pilot at one Trust site. **Limits:** no login, so LAN only; one machine is a single point of failure.

### 11.2 Topology B: managed cloud (recommended production)

| Layer | Example (AWS) | Example (GCP) |
|---|---|---|
| Edge | CloudFront + AWS WAF | Cloud CDN + Cloud Armor |
| Load balancer | ALB (SSE idle timeout ≥ 120 s) | External HTTPS LB |
| API | ECS Fargate service, 2+ tasks | Cloud Run, min instances 1 |
| OCR workers | ECS Fargate, autoscaled on queue depth | Cloud Run jobs / service |
| Session store | ElastiCache Redis (persistence off) | Memorystore Redis (no persistence) |
| Directory | RDS Postgres (small) or S3 JSON | Cloud SQL or GCS JSON |
| Secrets | Secrets Manager | Secret Manager |
| Identity | Cognito | Identity Platform |
| Region | ap-south-1 (Mumbai) / ap-south-2 (Hyderabad) | asia-south1 (Mumbai) / asia-south2 (Delhi) |

Deploy across **two availability zones**. Both images are reused unchanged; only configuration changes.

### 11.3 Topology C: offline / zero-API-cost (future)

Replace cloud AI with open models on one Trust server (~16 GB RAM, CPU only):

| Cloud today | Local replacement |
|---|---|
| Gemini answers | Qwen3 4B through Ollama (`http://localhost:11434`) as an entry in the existing chain |
| Gemini languages | IndicTrans2 (AI4Bharat) translating English answers |
| Gemini embeddings | `multilingual-e5-small` |
| Groq extraction | pdfplumber + RapidOCR (already present) + local model for fields |
| Groq Whisper | Browser speech recognition or `whisper.cpp` |
| Tavily | A pre-filled directory of the ~60 Indian insurers (`providers.json`) |

**Trade-offs:** about 20–40 s per answer on CPU, lower accuracy (gate with `eval/`), and requests queue. In return, medical documents never leave the Trust and there is no per-use cost.

---

## 12. CI/CD and release engineering [to build]

```mermaid
flowchart LR
  PR["Pull request"] --> L["Lint + format"]
  L --> UT["Unit tests<br/>node --test, pytest"]
  UT --> EV["Answer eval gate<br/>eval/judge.mjs on samples"]
  EV --> B["Build images<br/>api, ocr"]
  B --> SC["Scan: Trivy, SBOM,<br/>secret scan"]
  SC --> REG["Push to registry<br/>(immutable tags = git SHA)"]
  REG --> STG["Deploy to staging"]
  STG --> SM["Smoke tests<br/>synthetic session: upload sample → ask → PDF"]
  SM --> APR["Manual approval"]
  APR --> PRD["Production<br/>rolling / canary 10% → 100%"]
  PRD --> RB["Automatic rollback<br/>on SLO burn"]
```

| Practice | Detail |
|---|---|
| Branching | `main` protected; PR review required; conventional commits. |
| Test data | Only the synthetic documents in `samples/`. Never real customer documents in CI. |
| Prompt and model changes | Treated as code: versioned in the repository, eval scores compared to the last release, and blocked on regression. |
| Infrastructure as code | Terraform / OpenTofu for the network, load balancer, Redis, services and secrets. |
| Environments | `dev` (local Compose) → `staging` (cloud, synthetic data only) → `prod`. |

---

## 13. Observability [to build]

**Rule: telemetry is PII-free.** It contains no document text, prompts, answers, names, phone numbers or policy numbers. The OCR run log already follows this rule (`RUN_LOG_CONTENT = False`).

| Signal | Examples |
|---|---|
| **Metrics** | Requests and latency per route; SSE first-token latency; answer completion rate; AI calls, errors and cooldowns per provider and model; tokens per request; embedding fallback rate (BM25-only); OCR pages per second, per engine and per review flag; queue depth and wait time; active sessions; Redis memory; WhatsApp send success; find-policy confidence distribution. |
| **Logs** | Structured JSON with request ID, session ID **hash**, route, status, durations and provider used. No payloads. |
| **Traces** | OpenTelemetry spans: `chat → retrieve → embed → llm(provider) → stream`; `upload → queue → ocr → extract → embed`. |
| **Dashboards** | Service health, AI provider health and quota, the document pipeline, the user funnel (sessions → uploads → questions → summaries). |
| **Alerts** | SLO burn rate; all providers in cooldown; OCR queue wait over 60 s; error rate over 2%; Redis memory over 80%; WhatsApp token expiry. |

---

## 14. Configuration and secrets

| Variable | Service | Purpose | Secret? |
|---|---|---|---|
| `PORT`, `HOST` | api | Listen address (Compose sets `0.0.0.0:4100`) | No |
| `SESSION_IDLE_MINUTES` | api | Session TTL (default 30) | No |
| `GEMINI_API_KEY` | api | Gemini access | **Yes** |
| `GEMINI_MODEL`, `GEMINI_CHAT_MODELS`, `GEMINI_EMBED_MODEL`, `GEMINI_TTS_MODELS` | api | Model selection | No |
| `GEMINI_RPM`, `GEMINI_THINKING_BUDGET` | api | Pacing and reasoning budget | No |
| `GROQ_API_KEY` | api, ocr | Groq access | **Yes** |
| `GROQ_CHAT_MODEL`, `GROQ_STT_MODEL`, `GROQ_RPM` | api | Model selection and pacing | No |
| `TAVILY_API_KEY` | api | Web search | **Yes** |
| `RESEARCH_LLM_PROVIDERS`, `RESEARCH_SEARCH_PROVIDERS`, `RESEARCH_MAX_STEPS`, `RESEARCH_LLM_TIMEOUT_MS` | api | Find-policy chains and limits | No |
| `OCR_SERVICE_URL` | api | OCR endpoint (Compose: `http://ocr:8001`) | No |
| `PROVIDER_DIRECTORY_PATH` | api | Directory file location | No |
| `WHATSAPP_SENDER_NUMBER`, `WHATSAPP_PHONE_NUMBER_ID` | api | Trust's WhatsApp sender | No |
| `WHATSAPP_ACCESS_TOKEN` | api | Meta system-user token | **Yes** |
| `WHATSAPP_TEMPLATE_NAME`, `WHATSAPP_TEMPLATE_LANG`, `WHATSAPP_API_VERSION` | api | Template messaging (default Graph `v23.0`) | No |
| `RURALCARE_BIND`, `RURALCARE_PORT` | compose | Host exposure | No |

**Production:** secrets come from the secret manager at start-up. `.env` is for local development only and is ignored by git.

---

## 15. Gap analysis: hackathon build to production

Ordered by priority. P0 must be done before any internet-facing deployment.

| # | Priority | Gap | Action |
|---|---|---|---|
| 1 | **P0** | `POST /api/policy-research/from-document` calls the OCR service **with its cache on by default**, so extracted policy fields are written to `ocr/.cache/<sha256>.json` on disk. The chat flow (`ingest.js`) correctly passes `no_cache: true`, and the UI does not call this endpoint, but it is reachable. | Disable caching in production (config flag or remove the code path), or remove or protect the endpoint. |
| 2 | **P0** | No authentication; a session ID alone authorises access. | OIDC staff login, MFA for admins, sessions bound to the user, CSRF protection. |
| 3 | **P0** | HTTP only, so the microphone doesn't work on phones over the LAN. | TLS at the edge or a reverse proxy; HSTS. |
| 4 | **P0** | Free-tier AI terms and quotas | Paid tiers, data-processing agreements, Indian region where available. |
| 5 | P1 | In-process session store, so only a single replica. | Redis (no persistence) + stateless replicas. |
| 6 | P1 | No rate limiting or spend caps | Redis-backed limits per user, IP and route; provider budget alerts. |
| 7 | P1 | Synchronous OCR in the upload request | Job queue + autoscaled workers + progress UI. |
| 8 | P1 | No CSP; inline scripts | Move scripts to a file, add a strict CSP and `Permissions-Policy`. |
| 9 | P1 | No metrics, tracing or alerting | OpenTelemetry + dashboards + SLO alerts (§13). |
| 10 | P1 | Health check is `GET /` | `/healthz` and `/readyz` endpoints. |
| 11 | P2 | AI cooldown state per process | Share it in Redis. |
| 12 | P2 | `providers.json` on a local volume | Managed store with backups and an admin UI. |
| 13 | P2 | Eval set is run manually | CI gate on prompt and model changes. |
| 14 | P2 | No malware scanning of uploads | ClamAV sidecar before OCR. |
| 15 | P2 | Some user-visible server strings still say "RuralCare" (AI system prompt, PDF footer, WhatsApp caption, find-policy steps) | Align with the "Policy Nestham" brand. |
| 16 | P3 | Degraded mode without LLMs | Show extracted fields and checklists (SRS NFR-PERF-5). |
| 17 | P3 | Local-model option | Ollama adapter in the chain (Topology C). |

---

## 16. Appendix

### 16.1 API surface

**Session API, `/api/sessions`** (`caseChat/router.js`)

| Method | Path | Purpose |
|---|---|---|
| POST | `/` | Create a session `{language}` → `{id, whatsapp_sender}` |
| GET | `/:id` | List documents in the session (no text) |
| DELETE / POST | `/:id` · `/:id/end` | End and erase the session (POST is for `sendBeacon`) |
| POST | `/:id/consent` | Record consent `{agreed: true}` |
| POST | `/:id/documents?kind=policy\|medical` | Upload files (multipart `files`) |
| POST | `/:id/chat` | Ask a question (SSE: `sources`, `token`, `reset`, `done`, `error`) |
| POST | `/:id/summary` | Generate the claim summary (SSE) |
| GET | `/:id/summary.pdf` | Download the claim summary PDF |
| POST | `/:id/whatsapp` | Send the PDF from the Trust's WhatsApp number `{to, language}` |
| POST | `/:id/transcribe?language=` | Speech to text (multipart `audio`) |
| POST | `/:id/speak` | Text to speech `{text, language}` |

**Policy research API, `/api/policy-research`** (`policyResearch/router.js`)

| Method | Path | Purpose |
|---|---|---|
| GET | `/providers` | List the cached provider directory |
| GET | `/portal?provider=` | Find the official site and portal page |
| POST | `/portal/confirm` | Staff choose a candidate site (low confidence) |
| GET | `/portal/:site/open` | Redirect to the official portal (no referrer) |
| POST | `/portal/:site/verify` | Staff mark "this page worked" |
| POST | `/from-document` | Extract provider details from an uploaded policy (see gap #1) |
| POST | `/` | Run the research agent for public plan terms |

**OCR service** (`ocr/service.py`, internal only)

| Method | Path | Purpose |
|---|---|---|
| GET | `/health` | Liveness and model info |
| POST | `/extract?mode=policy\|text&no_cache=` | Extract text, fields and confidence |
| POST | `/render/summary-pdf` | Markdown → multilingual PDF |
| GET | `/runs`, `/runs/{id}`, `/runs/{id}/log` | PII-free run diagnostics |

### 16.2 Technology stack

| Layer | Technology |
|---|---|
| Client | HTML5, CSS, plain JavaScript (single page, no framework, no build); `MediaRecorder`, `speechSynthesis`, `navigator.share`, `sendBeacon` |
| API | Node.js 22, Express 5, Multer 2, unpdf 3, `@google/genai`, `groq-sdk`; tests with `node:test` |
| Document service | Python 3.12, FastAPI, Uvicorn, pdfplumber, PyMuPDF, RapidOCR (ONNX Runtime), Tesseract, Pillow, NumPy, Groq SDK, httpx; tests with pytest |
| Retrieval | Hand-written hybrid search: cosine similarity over Gemini embeddings + BM25 |
| AI providers | Google Gemini (chat, embeddings, vision, TTS, search grounding), Groq (gpt-oss chat, vision, Whisper), Tavily (search) |
| Messaging | Meta WhatsApp Cloud API (Graph API) |
| Packaging | Docker (`node:22-slim`, `python:3.12-slim`), Docker Compose |
| Production additions | Redis, a job queue (BullMQ), an OIDC IdP, a CDN/WAF, a secret manager, OpenTelemetry, Prometheus, Grafana, Loki, Terraform, GitHub Actions, Trivy |

### 16.3 Repository map

```
.
├── apps/api/
│   ├── Dockerfile
│   ├── data/providers.json            # insurer → official site (public)
│   └── src/
│       ├── server.js                  # Express app, security headers, routing
│       ├── caseChat/                  # session chat: store, ingest, search, answer, report, whatsapp, mask, ai
│       │   └── ui/chat.html           # the whole front end
│       └── policyResearch/            # find policy: discover, directory, search, fetchPage, agent, llm, ocrClient
├── ocr/                               # FastAPI document service: extract, validate, render_pdf, runlog, config
├── eval/                              # answer evaluation: cases.json, judge.mjs, reference texts
├── samples/                           # 12 synthetic policies, bills and reports for testing
├── docker-compose.yml                 # api + ocr, internal network, providers volume
├── .env.example                       # configuration template
├── SRS.md · PLAN.md · README.md
└── PRODUCTION_ARCHITECTURE.md         # this document
```
