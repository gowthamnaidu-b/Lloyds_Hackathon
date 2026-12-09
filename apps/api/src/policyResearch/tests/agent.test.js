// End-to-end tests of researchPolicy with a scripted fake LLM, fake search and fake
// fetch — no network and no API quota.

// Keep test runs from writing to the real portal registry.
import os from "node:os";
import pathMod from "node:path";
process.env.PROVIDER_DIRECTORY_PATH = pathMod.join(os.tmpdir(), `ruralcare-providers-${process.pid}-${Date.now()}.json`);
import assert from "node:assert/strict";
import { test } from "node:test";
import { AllProvidersBusyError, researchPolicy } from "../index.js";
import { createLLMChain, retryAfterMs } from "../llm.js";

const INPUT = { policyNumber: "P/2111/01/2026/000123", provider: "Star Health", mobile: "9876543210", planName: "Family Health Optima" };
const WORDING_URL = "https://www.starhealth.in/docs/fho-policy-wording.pdf";
const BLOG_URL = "https://random-blog.example/fho-review";

const PAGES = {
  [WORDING_URL]: {
    url: WORDING_URL,
    title: "fho-policy-wording.pdf",
    contentType: "application/pdf",
    pages: 30,
    text: "Family Health Optima Insurance Plan. UIN: SHAHLIP00000V000000. Initial waiting period: 30 days from the first policy commencement date. Pre-existing diseases are covered after 36 months of continuous coverage. Room rent is covered up to the actual. Cosmetic surgery is excluded.",
    links: [],
  },
  [BLOG_URL]: { url: BLOG_URL, title: "Review", contentType: "text/html", text: "Our review says the co-pay is 10% for everyone.", links: [] },
  "https://www.starhealth.in/download-policy": {
    url: "https://www.starhealth.in/download-policy",
    title: "Download policy",
    contentType: "text/html",
    text: "Download your policy: enter policy number and registered mobile number, then verify with OTP.",
    links: [],
  },
};

function fakeFetch(calls) {
  return async (url) => {
    calls.push(url);
    if (!PAGES[url]) throw Object.assign(new Error("404"), { name: "Error" });
    return structuredClone(PAGES[url]);
  };
}

function fakeSearch(queries) {
  return {
    async search(query) {
      queries.push(query);
      return { provider: "fake", results: [{ title: "FHO wording", url: WORDING_URL, snippet: "policy wording" }] };
    },
  };
}

/** Fake LLM that replays a fixed list of turns and records what it was sent. */
function scriptedLLM(turns, seen = []) {
  let i = 0;
  return {
    name: "fake",
    model: "scripted",
    async complete({ system, messages }) {
      seen.push({ system, messages: structuredClone(messages.map(({ raw, ...m }) => m)) });
      const turn = turns[i++] ?? { text: "done", toolCalls: [] };
      return { text: turn.text ?? "", toolCalls: (turn.calls ?? []).map((c, n) => ({ id: `c${i}_${n}`, ...c })), raw: null };
    },
  };
}

const HAPPY_SCRIPT = [
  { calls: [{ name: "web_search", args: { query: "Star Health Family Health Optima policy wording pdf" } }] },
  { calls: [{ name: "fetch_url", args: { url: WORDING_URL, focus: "waiting period exclusions" } }, { name: "fetch_url", args: { url: BLOG_URL } }] },
  {
    calls: [
      {
        name: "record_findings",
        args: {
          findings: [
            { key: "plan_uin", value: "SHAHLIP00000V000000", source_url: WORDING_URL, evidence: "UIN: SHAHLIP00000V000000", confidence: 0.95 },
            { key: "initial_waiting_period_days", value: "30 days", source_url: WORDING_URL, evidence: "Initial waiting period: 30 days", confidence: 0.9 },
            { key: "pre_existing_disease_waiting_months", value: "36 months", source_url: WORDING_URL, evidence: "covered after 36 months of continuous coverage", confidence: 0.9 },
            { key: "exclusions", value: "Cosmetic surgery", source_url: WORDING_URL, evidence: "Cosmetic surgery is excluded", confidence: 0.9 },
            { key: "exclusions", value: "cosmetic surgery", source_url: WORDING_URL, evidence: "Cosmetic surgery is excluded", confidence: 0.8 },
            { key: "co_pay", value: "10% for everyone", source_url: BLOG_URL, evidence: "co-pay is 10% for everyone", confidence: 0.9 },
            { key: "room_rent_limit", value: "1% of SI", source_url: WORDING_URL, evidence: "room rent capped at one percent", confidence: 0.9 },
            { key: "deductible", value: "₹10,000", source_url: "https://never-fetched.example/x", evidence: "x", confidence: 0.9 },
          ],
        },
      },
    ],
  },
  { calls: [{ name: "fetch_url", args: { url: "https://www.starhealth.in/download-policy" } }] },
  {
    calls: [
      {
        name: "record_portal_access",
        args: {
          official_url: "https://www.starhealth.in/download-policy",
          steps: ["Open the page", "Enter policy number and mobile", "Enter OTP", "Download PDF"],
          needs: ["policy number", "registered mobile", "OTP"],
          source_url: "https://www.starhealth.in/download-policy",
        },
      },
    ],
  },
  { calls: [{ name: "finish", args: { summary: "Found the policy wording on the official site.", not_found: ["claim_documents", "bogus_key"] } }] },
];

test("happy path: grounded findings, rejections, portal steps, no PII sent anywhere", async () => {
  const queries = [];
  const fetched = [];
  const seen = [];
  const events = [];
  const result = await researchPolicy(INPUT, {
    deps: { llm: createLLMChain([scriptedLLM(HAPPY_SCRIPT, seen)]), search: fakeSearch(queries), fetchPage: fakeFetch(fetched) },
    emit: (e) => events.push(e),
  });

  assert.equal(result.status, "complete");
  assert.equal(result.requires_staff_confirmation, true);
  assert.equal(result.lookup.policy_number_masked.endsWith("0123"), true);
  assert.equal(result.lookup.provider_site, "starhealth.in");

  // Typed, sourced values
  assert.equal(result.terms.initial_waiting_period_days.value, 30);
  assert.equal(result.terms.pre_existing_disease_waiting_months.value, 36);
  assert.equal(result.terms.plan_uin.provenance, "web_lookup");
  assert.equal(result.terms.plan_uin.official_source, true);
  assert.equal(result.terms.plan_uin.evidence_verified, true);

  // List items are de-duplicated
  assert.equal(result.terms.exclusions.items.length, 1);

  // Non-official source is capped; unverifiable quote is capped lower
  assert.equal(result.terms.co_pay.official_source, false);
  assert.ok(result.terms.co_pay.confidence <= 0.6);
  assert.equal(result.terms.room_rent_limit.evidence_verified, false);
  assert.ok(result.terms.room_rent_limit.confidence <= 0.4);

  // Citing a page that was never fetched is rejected
  assert.equal(result.terms.deductible, undefined);
  assert.equal(result.rejected_findings[0].key, "deductible");

  assert.deepEqual(result.not_found, ["claim_documents"]);
  assert.equal(result.portal_access.official, true);
  assert.deepEqual(result.portal_access.needs, ["policy number", "registered mobile", "OTP"]);
  assert.ok(result.next_steps.some((s) => s.includes("never in RuralCare")));
  assert.equal(result.sources.find((s) => s.url === BLOG_URL).used, true);

  // Privacy: the policy number and mobile never reached the LLM, search or fetch
  const outbound = JSON.stringify({ seen, queries, fetched });
  assert.ok(!outbound.includes("000123"));
  assert.ok(!outbound.includes("9876543210"));
  assert.ok(events.some((e) => e.type === "finding"));
});

test("when a site blocks fetching, verbatim search snippets can be cited at lower confidence", async () => {
  const BLOCKED = "https://www.starhealth.in/health-insurance/family-health-optima";
  const SUMMARY_ONLY = "https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc";
  const search = {
    async search() {
      return {
        provider: "fake",
        results: [
          { title: "FHO", url: BLOCKED, snippet: "Family Health Optima covers day care treatments. Initial waiting period of 30 days applies.", quotable: true },
          { title: "starhealth.in", url: SUMMARY_ONLY, snippet: "The plan has a 2 year PED wait.", quotable: false },
        ],
      };
    },
  };
  const script = [
    { calls: [{ name: "web_search", args: { query: "Star Health Family Health Optima" } }] },
    { calls: [{ name: "fetch_url", args: { url: BLOCKED } }] },
    {
      calls: [
        {
          name: "record_findings",
          args: {
            findings: [
              { key: "initial_waiting_period_days", value: "30 days", source_url: BLOCKED, evidence: "Initial waiting period of 30 days applies", confidence: 0.9 },
              { key: "pre_existing_disease_waiting_months", value: "24 months", source_url: SUMMARY_ONLY, evidence: "2 year PED wait", confidence: 0.9 },
            ],
          },
        },
      ],
    },
    { calls: [{ name: "finish", args: { summary: "Partly found." } }] },
  ];
  const blockedFetch = async () => {
    const { FetchError } = await import("../fetchPage.js");
    throw new FetchError("HTTP 403 from www.starhealth.in.", "http");
  };
  const result = await researchPolicy(INPUT, { deps: { llm: createLLMChain([scriptedLLM(script)]), search, fetchPage: blockedFetch } });

  const t = result.terms.initial_waiting_period_days;
  assert.equal(t.value, 30);
  assert.equal(t.evidence_from, "search_snippet");
  assert.equal(t.evidence_verified, true);
  assert.ok(t.confidence <= 0.5);
  assert.equal(result.terms.pre_existing_disease_waiting_months, undefined); // model summaries are not evidence
  assert.equal(result.sources.find((s) => s.url === BLOCKED).type, "search_snippet");
});

test("a search containing the policy number is blocked and never sent", async () => {
  const queries = [];
  const script = [
    { calls: [{ name: "web_search", args: { query: "Star Health policy P/2111/01/2026/000123" } }] },
    { calls: [{ name: "web_search", args: { query: "status for 98765 43210" } }] },
    { calls: [{ name: "finish", args: { summary: "Nothing found." } }] },
  ];
  const seen = [];
  const result = await researchPolicy(INPUT, { deps: { llm: createLLMChain([scriptedLLM(script, seen)]), search: fakeSearch(queries), fetchPage: fakeFetch([]) } });
  assert.deepEqual(queries, []);
  const toolMsg = seen[1].messages.find((m) => m.role === "tool");
  assert.match(toolMsg.results[0].output.error, /Blocked/);
  assert.equal(result.status, "complete");
});

test("falls back to the next LLM on a 429 and reports it", async () => {
  const limited = { name: "gemini", model: "x", complete: async () => Promise.reject(Object.assign(new Error("Resource exhausted"), { status: 429 })) };
  const events = [];
  const result = await researchPolicy(INPUT, {
    deps: {
      llm: createLLMChain([limited, scriptedLLM([{ calls: [{ name: "finish", args: { summary: "ok" } }] }])], { retries: 0, onFallback: (e) => events.push(e) }),
      search: fakeSearch([]),
      fetchPage: fakeFetch([]),
    },
  });
  assert.equal(result.status, "complete");
  assert.deepEqual(result.meta.llm, ["fake:scripted"]);
  assert.equal(events[0].from, "gemini");
});

test("when every LLM is rate-limited the caller gets AllProvidersBusyError", async () => {
  const limited = { name: "gemini", model: "x", complete: async () => Promise.reject(Object.assign(new Error("quota"), { status: 429 })) };
  await assert.rejects(
    researchPolicy(INPUT, { deps: { llm: createLLMChain([limited], { retries: 0 }), search: fakeSearch([]), fetchPage: fakeFetch([]) } }),
    AllProvidersBusyError,
  );
});

test("a transient 503 is retried on the same provider before falling back", async () => {
  let calls = 0;
  const flaky = {
    name: "gemini",
    model: "x",
    complete: async () => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error("model overloaded"), { status: 503 });
      return { text: "", toolCalls: [{ id: "1", name: "finish", args: { summary: "ok" } }], raw: null };
    },
  };
  const retries = [];
  const result = await researchPolicy(INPUT, {
    deps: { llm: createLLMChain([flaky], { backoffMs: [5], onRetry: (e) => retries.push(e) }), search: fakeSearch([]), fetchPage: fakeFetch([]) },
  });
  assert.equal(result.status, "complete");
  assert.equal(calls, 2);
  assert.equal(retries[0].provider, "gemini");
});

test("quota running out mid-run returns the partial result instead of failing", async () => {
  let n = 0;
  const llm = {
    name: "gemini",
    model: "x",
    complete: async () => {
      n += 1;
      if (n === 1) return { text: "", toolCalls: [{ id: "a", name: "fetch_url", args: { url: WORDING_URL } }], raw: null };
      if (n === 2)
        return {
          text: "",
          toolCalls: [{ id: "b", name: "record_findings", args: { findings: [{ key: "initial_waiting_period_days", value: "30 days", source_url: WORDING_URL, evidence: "Initial waiting period: 30 days" }] } }],
          raw: null,
        };
      throw Object.assign(new Error("quota"), { status: 429 });
    },
  };
  const result = await researchPolicy(INPUT, { deps: { llm: createLLMChain([llm], { retries: 0 }), search: fakeSearch([]), fetchPage: fakeFetch([]) } });
  assert.equal(result.status, "partial");
  assert.equal(result.stop_reason, "ai_busy");
  assert.equal(result.terms.initial_waiting_period_days.value, 30);
  assert.match(result.warnings[0], /quota/);
});

test("provider retry hints are parsed", () => {
  assert.equal(retryAfterMs({ message: "Please retry in 7.5s." }), 7500);
  assert.equal(retryAfterMs({ message: '"retryDelay": "12s"' }), 12000);
  assert.equal(retryAfterMs({ message: "Please try again in 1m2.5s" }), 62500);
  assert.equal(retryAfterMs({ message: "overloaded" }), null);
});

test("research works with just a provider name", async () => {
  const result = await researchPolicy(
    { provider: "Star Health" },
    { deps: { llm: createLLMChain([scriptedLLM([{ calls: [{ name: "finish", args: { summary: "ok" } }] }])]), search: fakeSearch([]), fetchPage: fakeFetch([]) } },
  );
  assert.equal(result.status, "complete");
  assert.equal(result.lookup.policy_number_masked, null);
  assert.equal(result.lookup.mobile_masked, null);
});

test("step budget ends the run as partial and keeps what was recorded", async () => {
  const loop = Array.from({ length: 10 }, () => ({ calls: [{ name: "web_search", args: { query: "Star Health FHO" } }] }));
  const result = await researchPolicy(INPUT, {
    maxSteps: 3,
    deps: { llm: createLLMChain([scriptedLLM(loop)]), search: fakeSearch([]), fetchPage: fakeFetch([]) },
  });
  assert.equal(result.status, "partial");
  assert.equal(result.meta.steps, 3);
});

test("invalid input is rejected before any AI call", async () => {
  let called = false;
  const llm = { name: "x", model: "x", complete: async () => ((called = true), { text: "", toolCalls: [] }) };
  await assert.rejects(researchPolicy({ provider: "", mobile: "123" }, { deps: { llm: createLLMChain([llm]), search: fakeSearch([]) } }), /Invalid input/);
  assert.equal(called, false);
});
