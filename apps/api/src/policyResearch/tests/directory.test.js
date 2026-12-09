// Provider website discovery + directory + portal endpoints, with fake search/fetch.
// The fake results mirror what live searches returned (look-alike sites, brokers, 403s).

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import express from "express";
import { createProviderDirectory } from "../directory.js";
import { discoverProvider, isAllowedForSite, portalScore } from "../discover.js";
import { createPolicyResearchRouter } from "../router.js";

const IRDAI_FOOTER = "IRDAI Registration No. 143. CIN U66010MH2008PLC183679.";

const WEB = {
  "india first life official website": [
    { url: "https://www.indiafirstlife.com/", title: "IndiaFirst Life Insurance Company" },
    { url: "https://licindia.in/", title: "LIC of India" },
    { url: "https://www.policybazaar.com/indiafirst-life/", title: "IndiaFirst Life - Policybazaar" },
  ],
  "star health official website": [
    { url: "https://en.wikipedia.org/wiki/Star_Health", title: "Star Health - Wikipedia" },
    { url: "https://www.starhealth.sa/", title: "Star Health Saudi" },
    { url: "https://www.starhealth.in/", title: "Star Health Insurance" },
  ],
  "star health download policy copy customer portal": [
    { url: "https://www.starhealth.in/help/internal/policy-downloads", title: "Download your Policy Documents - Star Health Insurance" },
  ],
  "care health insurance official website": [
    { url: "https://paytminsurance.co.in/", title: "Paytm Insurance Broking" },
    { url: "https://www.careinsurance.com/", title: "Care Health Insurance - Buy Health Insurance" },
  ],
  "pm-jay official website": [{ url: "https://pmjay.gov.in/", title: "PM-JAY" }],
  "pm-jay download card beneficiary login": [
    { url: "https://beneficiarynha.in/", title: "PMJAY Beneficiary NHA Portal Login" }, // look-alike
    { url: "https://beneficiary.nha.gov.in/", title: "Beneficiary login - Ayushman card" },
  ],
  "cheap health cover official website": [
    { url: "https://cheaphealthcover.xyz/", title: "Cheap health cover" },
    { url: "https://cheaphealthcover-india.com/", title: "Cheap Health Cover India" },
  ],
};

const PAGES = {
  "https://www.indiafirstlife.com/": {
    title: "IndiaFirst Life Insurance",
    text: `IndiaFirst Life Insurance Company Limited. ${IRDAI_FOOTER}`,
    allLinks: [
      { url: "https://www.indiafirstlife.com/content/dam/grievance-redressal-policy.pdf", text: "Grievance redressal policy" },
      { url: "https://www.indiafirstlife.com/buy-term-plan", text: "Buy policy online" },
      { url: "https://customer.indiafirstlife.com/download-statement-page", text: "Download Policy Statements" },
      { url: "https://evil.example/indiafirst-login", text: "Download policy copy" },
    ],
  },
  "https://licindia.in/": { title: "LIC", text: `Life Insurance Corporation of India. First in life. ${IRDAI_FOOTER}`, allLinks: [] },
  "https://paytminsurance.co.in/": { title: "Paytm Insurance", text: `Compare Care Health plans. ${IRDAI_FOOTER}`, allLinks: [] },
  "https://cheaphealthcover.xyz/": { title: "Cheap", text: "Get covered", allLinks: [] },
};

const searchCalls = [];
const search = {
  async search(query, opts = {}) {
    searchCalls.push({ query, ...opts });
    return { provider: "fake", results: (WEB[query.toLowerCase()] ?? []).map((r) => ({ ...r, snippet: "" })) };
  },
};
async function fetchPage(url) {
  const p = PAGES[url];
  if (!p) throw new Error("HTTP 403 from site.");
  return { url, contentType: "text/html", links: [], ...p };
}

test("IndiaFirst Life: right site (not LIC), high confidence, real download page (not a PDF or off-site link)", async () => {
  const r = await discoverProvider("India First Life", { search, fetchPage });
  assert.equal(r.site, "indiafirstlife.com");
  assert.equal(r.confidence, "high");
  assert.ok(r.reasons.some((x) => x.includes("IRDAI")));
  assert.equal(r.portal.url, "https://customer.indiafirstlife.com/download-statement-page");
});

test("Star Health: Indian domain beats the same-name foreign one; 403 homepage still medium; portal from site search", async () => {
  const r = await discoverProvider("Star Health", { search, fetchPage });
  assert.equal(r.site, "starhealth.in");
  assert.equal(r.confidence, "medium");
  assert.equal(r.portal.url, "https://www.starhealth.in/help/internal/policy-downloads");
  assert.deepEqual(searchCalls.at(-1).restrictDomains, ["starhealth.in"]);
});

test("Care Health: a broker showing an IRDAI number does not win over the insurer's own site", async () => {
  const r = await discoverProvider("Care Health Insurance", { search, fetchPage });
  assert.equal(r.site, "careinsurance.com");
  assert.notEqual(r.confidence, "high");
});

test("PM-JAY: government site; look-alike beneficiary portals are ignored", async () => {
  const r = await discoverProvider("PM-JAY", { search, fetchPage });
  assert.equal(r.site, "pmjay.gov.in");
  assert.equal(r.confidence, "high");
  assert.equal(r.portal.url, "https://beneficiary.nha.gov.in/");
  assert.deepEqual(searchCalls.at(-1).restrictDomains, ["gov.in", "nic.in"]);
});

test("unclear results come back low confidence with candidates, and no portal", async () => {
  const r = await discoverProvider("Cheap Health Cover", { search, fetchPage });
  assert.equal(r.confidence, "low");
  assert.ok(r.candidates.length >= 2);
  assert.equal(r.portal, null);
});

test("provider names containing phone numbers are refused before searching", async () => {
  const before = searchCalls.length;
  await assert.rejects(discoverProvider("Star 9876543210", { search, fetchPage }), /phone or ID/);
  assert.equal(searchCalls.length, before);
});

test("portal scoring: downloads and logins score, PDFs / company policies / buy pages do not", () => {
  assert.ok(portalScore("Download Policy Statements", "https://x.com/download") >= 50);
  assert.ok(portalScore("Customer Login", "https://eservicing.x.com/login") >= 20);
  assert.equal(portalScore("Grievance redressal policy", "https://x.com/a.pdf"), 0);
  assert.equal(portalScore("Privacy Policy", "https://x.com/privacy-policy"), 0);
  assert.equal(portalScore("ProHealth Group Insurance Policy", "https://x.com/group-insurance/prohealth-group-insurance-policy"), 0);
});

test("allowed redirect targets: same site, or any gov.in host for government schemes", () => {
  assert.equal(isAllowedForSite("https://customer.indiafirstlife.com/x", "indiafirstlife.com"), true);
  assert.equal(isAllowedForSite("https://indiafirstlife.com.evil.example/x", "indiafirstlife.com"), false);
  assert.equal(isAllowedForSite("https://beneficiary.nha.gov.in/", "pmjay.gov.in"), true);
  assert.equal(isAllowedForSite("https://beneficiarynha.in/", "pmjay.gov.in"), false);
});

test("directory caches by name, keeps staff choices, and only redirects when trusted", async () => {
  const dir = createProviderDirectory({ persist: false });
  const e = await dir.resolve("India First Life", { search, fetchPage });
  const calls = searchCalls.length;
  assert.equal((await dir.resolve("IndiaFirst Life Insurance Co Ltd", { search, fetchPage })).site, e.site); // same brand, cached
  assert.equal(searchCalls.length, calls);
  assert.equal(dir.redirectUrl("indiafirstlife.com"), "https://customer.indiafirstlife.com/download-statement-page");

  // Agent finds a better page; staff later verify a different one; neither may leave the site.
  assert.equal(dir.savePortal("indiafirstlife.com", { official_url: "https://evil.example/x" }), false);
  assert.equal(dir.savePortal("indiafirstlife.com", { official_url: "https://customer.indiafirstlife.com/policy-download", steps: ["a"] }), true);
  assert.equal(dir.view(dir.get("indiafirstlife.com")).kind, "agent_found");
  assert.equal(dir.verifyPortal("indiafirstlife.com", { url: "https://evil.example/x" }).ok, false);
  assert.equal(dir.verifyPortal("indiafirstlife.com", { url: "https://customer.indiafirstlife.com/login" }).ok, true);
  assert.equal(dir.savePortal("indiafirstlife.com", { official_url: "https://customer.indiafirstlife.com/other" }), false);
  assert.equal(dir.redirectUrl("indiafirstlife.com"), "https://customer.indiafirstlife.com/login");

  // Low confidence: no redirect until staff pick one of the candidates.
  const low = await dir.resolve("Cheap Health Cover", { search, fetchPage });
  assert.equal(dir.redirectUrl(low.site), null);
  assert.equal(dir.view(low).open_path, null);
  assert.equal(dir.confirmSite("Cheap Health Cover", "not-a-candidate.com").ok, false);
  assert.equal(dir.confirmSite("Cheap Health Cover", "cheaphealthcover.xyz").ok, true);
  assert.equal(dir.redirectUrl("cheaphealthcover.xyz"), "https://www.cheaphealthcover.xyz/");
});

test("directory persists to its JSON file", async () => {
  const file = path.join(os.tmpdir(), `ruralcare-dir-test-${process.pid}.json`);
  await createProviderDirectory({ filePath: file }).resolve("Star Health", { search, fetchPage });
  assert.equal(createProviderDirectory({ filePath: file }).lookup("star health").site, "starhealth.in");
  fs.rmSync(file, { force: true });
});

let server;
let base;
before(async () => {
  const app = express();
  app.use(express.json());
  app.use("/api/policy-research", createPolicyResearchRouter({ deps: { providerDirectory: createProviderDirectory({ persist: false }), search, fetchPage } }));
  await new Promise((r) => (server = app.listen(0, "127.0.0.1", r)));
  base = `http://127.0.0.1:${server.address().port}/api/policy-research`;
});
after(() => server.close());

test("GET /portal discovers any provider by name, then /open redirects to the official page", async () => {
  const res = await fetch(`${base}/portal?provider=${encodeURIComponent("India First Life")}`);
  assert.equal(res.status, 200);
  const p = await res.json();
  assert.equal(p.site, "indiafirstlife.com");
  assert.equal(p.kind, "discovered_page");
  const go = await fetch(`${base}/${p.open_path}`, { redirect: "manual" });
  assert.equal(go.status, 302);
  assert.equal(go.headers.get("location"), "https://customer.indiafirstlife.com/download-statement-page");
  assert.equal(go.headers.get("referrer-policy"), "no-referrer");
});

test("GET /portal for an unclear provider returns candidates and no redirect; staff confirm one", async () => {
  const p = await (await fetch(`${base}/portal?provider=${encodeURIComponent("Cheap Health Cover")}`)).json();
  assert.equal(p.open_path, null);
  assert.ok(p.candidates.length >= 2);
  assert.equal((await fetch(`${base}/portal/${p.site}/open`, { redirect: "manual" })).status, 404);
  const confirmed = await fetch(`${base}/portal/confirm`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ provider: "Cheap Health Cover", site: p.candidates[0].site }),
  });
  assert.equal(confirmed.status, 200);
  assert.ok((await confirmed.json()).open_path);
});

test("GET /portal with nothing found is a 404 with advice", async () => {
  const res = await fetch(`${base}/portal?provider=${encodeURIComponent("Zzz Unknown Mutual")}`);
  assert.equal(res.status, 404);
  assert.match((await res.json()).message, /helpline/);
});
