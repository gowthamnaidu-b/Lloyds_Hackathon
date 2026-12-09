// POST /from-document: upload → OCR service (faked) → review fields + provider portal.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import express from "express";
import { createProviderDirectory } from "../directory.js";
import { OcrServiceError, researchInputFromExtraction, reviewView } from "../ocrClient.js";
import { createPolicyResearchRouter } from "../router.js";

const EXTRACTION = {
  schema_version: "1.0",
  source: "pdf_text",
  pages: 2,
  document_type: "private_policy",
  insurer_or_scheme: "India First Life",
  policy_or_card_number: "IFL/0000/2026",
  phone: "9000000000",
  plan_name: "IndiaFirst Life Guaranteed Benefit Plan",
  policy_type: "life",
  sum_insured: 500000,
  exclusions: ["Suicide within 12 months"],
  needs_review: ["phone"],
  confidence: { phone: 0.62, insurer_or_scheme: 0.97 },
  validation_notes: { phone: "confidence below 0.8" },
  full_text_chunks: [{ section: "s", page: 1, text: "PRIVATE DOCUMENT TEXT" }],
};

const search = {
  async search(query) {
    if (/official website/i.test(query)) return { provider: "fake", results: [{ url: "https://www.indiafirstlife.com/", title: "IndiaFirst Life" }] };
    return { provider: "fake", results: [] };
  },
};
const fetchPage = async (url) => {
  if (url === "https://www.indiafirstlife.com/")
    return { url, title: "IndiaFirst Life", text: "IndiaFirst Life Insurance. IRDAI Regn No. 143", links: [], allLinks: [{ url: "https://customer.indiafirstlife.com/download-statement-page", text: "Download Policy Statements" }] };
  throw new Error("HTTP 404");
};

let server;
let base;
const seen = [];
before(async () => {
  const app = express();
  const deps = {
    providerDirectory: createProviderDirectory({ persist: false }),
    search,
    fetchPage,
    extractDocument: async (files) => {
      seen.push(files.map((f) => ({ name: f.originalname, type: f.mimetype, size: f.size })));
      if (files[0].originalname === "unreadable.pdf") throw new OcrServiceError("nothing readable in the document", 422);
      return EXTRACTION;
    },
  };
  app.use("/api/policy-research", createPolicyResearchRouter({ deps }));
  await new Promise((r) => (server = app.listen(0, "127.0.0.1", r)));
  base = `http://127.0.0.1:${server.address().port}/api/policy-research`;
});
after(() => server.close());

const uploadForm = (name, type = "application/pdf") => {
  const fd = new FormData();
  fd.append("files", new Blob([Buffer.from("%PDF-1.4 fake")], { type }), name);
  return fd;
};

test("upload → extracted fields for review + provider portal from the extracted insurer", async () => {
  const res = await fetch(`${base}/from-document`, { method: "POST", body: uploadForm("policy.pdf") });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.deepEqual(seen.at(-1), [{ name: "policy.pdf", type: "application/pdf", size: 13 }]);

  assert.equal(data.research_input.provider, "India First Life");
  assert.equal(data.research_input.policyType, "life");
  const phone = data.review.fields.find((f) => f.key === "phone");
  assert.equal(phone.needs_review, true);
  assert.equal(phone.confidence, 0.62);
  assert.equal(data.review.text_chunks, 1);
  assert.ok(!JSON.stringify(data).includes("PRIVATE DOCUMENT TEXT")); // raw text stays on the server

  assert.equal(data.portal.site, "indiafirstlife.com");
  assert.equal(data.portal.url, "https://customer.indiafirstlife.com/download-statement-page");
});

test("unsupported file types are not sent to the OCR service", async () => {
  const before = seen.length;
  const res = await fetch(`${base}/from-document`, { method: "POST", body: uploadForm("notes.txt", "text/plain") });
  assert.equal(res.status, 400);
  assert.equal(seen.length, before);
});

test("OCR service errors come back with their status and message", async () => {
  const res = await fetch(`${base}/from-document`, { method: "POST", body: uploadForm("unreadable.pdf") });
  assert.equal(res.status, 422);
  assert.match((await res.json()).message, /nothing readable/);
});

test("extraction maps onto research input; unknown policy types are dropped", () => {
  assert.deepEqual(researchInputFromExtraction({ insurer_or_scheme: " PM-JAY ", policy_type: "Govt_Health_Scheme", phone: null }), {
    provider: "PM-JAY",
    planName: null,
    policyType: "govt_health_scheme",
    policyNumber: "",
    mobile: "",
  });
  assert.equal(researchInputFromExtraction({ policy_type: "motor" }).policyType, null);
  assert.deepEqual(reviewView({}).fields, []);
});
