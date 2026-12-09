# Policy research agent (FR-POL-5)

**Input:** the provider / scheme name, as typed (any insurer or scheme, no fixed list). Optional: `planName`, `policyType`, and `policyNumber` / `mobile`. The last two are never sent anywhere; if given, they only feed the PII guard.
**Output:** the plan's **public, general terms** with a source link and quote for each value, and the steps to get **this customer's own policy copy** from the provider's official portal.

## What it does and does not do

| | |
|---|---|
| ✅ Finds plan terms on official sites: coverage, exclusions, waiting periods, room rent, co-pay, claim deadlines, claim documents, helpline, etc. | ❌ Does not find a person's policy on the web. Individual details (members, sum insured, dates, balance) are not public |
| ✅ Finds the official "download policy / policy status" page and writes the steps | ❌ Never logs in to insurer portals and never handles OTPs (SRS §1.2 out of scope) |
| ✅ Every value has `source_url` + `evidence` quote + `confidence`; staff confirm before saving | ❌ Never sends the policy number or mobile to the LLM, search engine or any website |

### The OTP step (person in the loop) and the redirect
1. Staff type **any** provider name (no fixed list) and press **"Go to official site"**. `GET /portal?provider=…` finds the official website and its "download policy / customer login" page: about 2–7 s the first time with no LLM, then instant. `GET /portal/:site/open` redirects in a **new tab**, because insurer sites can't be embedded in our page.
2. On the insurer's page, staff enter the policy number and registered mobile from the policy card or SMS. The beneficiary reads out the OTP from their phone, and it is entered **only on the insurer's site**.
3. They download the policy schedule / e-card PDF and upload it to RuralCare, where OCR (FR-OCR) reads the customer's own details.

### Finding the official website from just a name (`discover.js`)
1. Search "`<name>` official website". Group results by site and drop aggregators, brokers, news, social and company-data sites (`sites.js` → `NOT_PROVIDER_SITES`).
2. Score each site: search rank, **domain matches the brand** (exact `indiafirstlife.com` > contains), brand named in result titles, and an Indian domain beating a same-name foreign one (`starhealth.in` > `starhealth.sa`).
3. Read the top 3 homepages: **IRDAI registration** shown (counts only if the site also carries the brand, since brokers show one too), brand named on the page, **.gov.in / .nic.in**.
4. Confidence:
   - **high**: brand + (IRDAI or gov).
   - **medium**: exact/leading brand domain on a mainstream ending (.in/.com/.org/.net) with no look-alike rival.
   - **low**: anything else. Staff pick from the candidates (`POST /portal/confirm`) and are **never auto-redirected**.
5. Portal page: the site's homepage links plus a search restricted to that site (government schemes: only gov.in/nic.in, because look-alike "beneficiary portal" sites are common). Score "download policy / e-card / policy status / customer login". Ignore PDFs, "privacy/grievance… policy" pages and buy/quote/agent/hospital pages. If nothing is found, use the official homepage.

Checked live on 9 Dec 2026 (no fixed list):

| Typed | Site | Page opened |
|---|---|---|
| India First Life | indiafirstlife.com (high) | customer.indiafirstlife.com/download-statement-page "Download Policy Statements" |
| Manipal Cigna | manipalcigna.com (medium) | eservicing.manipalcigna.com/login "Customer Login" |
| Star Health | starhealth.in (medium; homepage blocks bots) | starhealth.in/help/internal/policy-downloads "Download your Policy Documents" |
| PM-JAY | pmjay.gov.in (high) | india.gov.in "Login for Pradhan Mantri Jan Arogya Beneficiary" |

**Which page the redirect opens** (`directory.js`, learned entries saved in `apps/api/data/providers.json`):
`staff_verified` (staff pressed "This page worked") → `agent_found` (the research agent found a better page on the site) → `discovered_page` → `homepage`.
The redirect only ever goes to that provider's **own site** (government schemes: any .gov.in/.nic.in host). Research results and staff edits pointing anywhere else are refused, so it can't become a phishing / open-redirect link. The redirect sends no referrer. Tip for the demo: look up each demo provider once, try the page, and press "This page worked".

This keeps OTPs out of our system (DPDP, insurer terms, and no CAPTCHA/bot issues), and it works for every insurer without a per-insurer scraper.

## With the OCR module (document upload)
`POST /from-document` (multipart `files`) sends the upload to the document-intake service in
`vishnu-ocr-with-pdfplumber-for-pdf/` (Python, `npm run ocr` → http://127.0.0.1:8001, `OCR_SERVICE_URL`).
It returns `review` (fields + confidence + `needs_review` flags; raw document text stays on the server),
`research_input` (`insurer_or_scheme` → provider, `plan_name`, `policy_type`, policy number, phone) and
`portal` (official site + "get my policy" page for that insurer). Nothing is saved: staff check the review
first. (The chat page uses its own upload route in `caseChat/`; this route is kept for API use.)

Setup once: `cd vishnu-ocr-with-pdfplumber-for-pdf && python3 -m venv .venv && .venv/bin/pip install -r requirements.txt`.
RapidOCR (photo OCR) needs Python ≤ 3.12. On Python 3.13+, skip it: text PDFs still work (pdfplumber),
and photos fall back to the Groq vision model.

## How it works

```
validateInput ──► PII guard ──► directory.resolve(provider)  (discover official site, cached)
                             ──► agent loop (LLM with tools, max RESEARCH_MAX_STEPS), preferring that site
                                  ├─ web_search(query)        Tavily → Gemini Google Search grounding
                                  ├─ fetch_url(url, focus)    SSRF-safe fetch, HTML/PDF → text, relevant excerpt
                                  ├─ record_findings([...])   must cite a fetched page (or a verbatim Tavily snippet)
                                  ├─ record_portal_access(..)
                                  └─ finish(summary)
                         ──► result: terms (typed, de-duplicated, best source wins), sources, portal steps
```

LLM: Gemini (`gemini-3.5-flash`; 3.8 was ~25 s per call) first, retried on 429/5xx/timeouts, then Groq (`openai/gpt-oss-120b`, page text trimmed for its small request limit). Sticky for the rest of the run. Only provider name, plan name and policy type go to the agent.

**Safety checks in code, not just in the prompt:**
- `privacy.js` blocks any query or URL containing the policy number, the mobile, any Indian mobile, or an Aadhaar-like number.
- `tools.js` rejects findings whose `source_url` was not read in this run, and checks the evidence quote against the page text (unverified quote → confidence ≤ 0.4; non-official site → ≤ 0.6; search snippet → ≤ 0.5).
- `fetchPage.js` refuses private/internal IPs on every redirect hop, non-standard ports and URL credentials. It has a size limit of 8 MB and a 15 s timeout.
- Page text is passed to the model inside delimiters marked "untrusted data" (NFR-SEC-6).
- Requests use an honest bot User-Agent. Sites that answer 403 are skipped, not worked around.

## Files

| File | Purpose |
|---|---|
| `index.js` | `researchPolicy(input, { emit, signal, maxSteps, deps })`, the entry point. Builds the result |
| `router.js` | Express router: `POST /` (JSON or SSE progress), `GET /providers`, `GET /portal`, `GET /portal/:site/open`, `POST /portal/confirm`, `POST /portal/:site/verify` |
| `discover.js` | Finds a provider's official site + portal page from its name; redirect allow-list rule |
| `directory.js` | Learned providers (cache, staff confirmations, portal pages); what `/open` may redirect to |
| `sites.js` | Domain helpers, brand-name matching, sites that are never a provider's (aggregators etc.) |
| `cli.js` | Terminal runner for testing with real keys |
| `agent.js` | System prompt, loop, transcript compaction (keeps free-tier token use low) |
| `tools.js` | Tool definitions and executors with the checks above |
| `llm.js` | Gemini and Groq tool-calling adapters, fallback chain |
| `search.js` | Tavily and Gemini-grounded search backends |
| `fetchPage.js` | Safe fetch, HTML → text, PDF → text (`unpdf`), excerpt selection |
| `terms.js` | The term keys (match `policy.terms_json`), value coercion |
| `input.js`, `privacy.js` | Validation, normalisation, masking; PII guard |
| `ocrClient.js` | Calls the OCR service, maps its fields to research input, builds the review view |
| `tests/` | 51 offline tests (fake LLM/search/fetch, no quota used) |

## Keys (all free tier)

| Key | Needed? | Where |
|---|---|---|
| `GEMINI_API_KEY` | **Required** | https://aistudio.google.com/apikey |
| `TAVILY_API_KEY` | Recommended (better search, verbatim snippets) | https://app.tavily.com, free plan, no card |
| `GROQ_API_KEY` | Optional fallback when Gemini is rate-limited | https://console.groq.com/keys |

Put them in the repo-root `.env` (copy `.env.example`).

## Run

```bash
# tests (offline)
npm test -w apps/api

# real run from the terminal
npm run research -w apps/api -- --provider "Star Health" --plan "Family Health Optima" --policy "P/0000/00/2026/000001" --mobile 9000000000 > out.json
```

Mount in `server.js` (Track A), staff-only:

```js
import { createPolicyResearchRouter } from "./policyResearch/router.js";
app.use("/api/policy-research", requireAuth, requireRole("staff", "supervisor", "admin"), createPolicyResearchRouter());
```

Frontend (Track C): `POST /api/policy-research` with `Accept: text/event-stream` and read the stream with `fetch` (EventSource can't POST). Show `progress` events as chat status lines ("Reading Star Health policy wording…"). On `result`, show terms with confidence and source chips, the portal steps, and a **Confirm** button per term. On 503 `ai_busy`, show "busy, please retry in a minute" and keep manual entry available.

## Result shape (abridged)

```json
{
  "status": "complete | partial",
  "requires_staff_confirmation": true,
  "disclaimer": "These are general terms of the plan from public sources…",
  "lookup": { "provider_name": "…", "provider_site": "starhealth.in", "provider_site_confidence": "medium", "plan_name": "…", "policy_number_masked": "*****0001", "mobile_masked": "******0000" },
  "summary": "…",
  "terms": {
    "initial_waiting_period_days": { "value": 30, "raw": "30 days", "provenance": "web_lookup", "source_url": "…", "evidence": "…", "evidence_from": "page", "evidence_verified": true, "official_source": true, "confidence": 0.9 },
    "exclusions": { "items": [ { "value": "Cosmetic surgery", "source_url": "…", "confidence": 0.9 } ] }
  },
  "not_found": ["claim_documents"],
  "portal_access": { "official_url": "…", "official": true, "steps": ["…"], "needs": ["policy number", "registered mobile", "OTP"], "source_url": "…" },
  "next_steps": ["…"],
  "sources": [{ "url": "…", "title": "…", "official": true, "type": "application/pdf", "used": true }],
  "meta": { "steps": 7, "llm": ["gemini:gemini-3.5-flash"], "search_provider": "tavily", "queries": ["…"], "duration_ms": 41000 }
}
```

## Known limits
- Some insurer sites block bots (e.g. HTTP 403) or are slow from some networks. The agent moves on to other official sources; results may be `partial`.
- Scanned PDFs without a text layer are skipped. Policy wordings are usually text PDFs.
- Free-tier quotas: a run uses about 6–12 LLM calls and 2–4 searches. For the demo, run the sample providers in advance and save the results.
- Plan terms are general. The customer's schedule (from the downloaded PDF) always wins.
