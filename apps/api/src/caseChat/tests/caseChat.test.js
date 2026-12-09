// Case chatbot: chunking, hybrid search, masking, storage isolation, and the full
// upload → knowledge base → question → streamed answer flow with fake AI (no quota used).

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import express from "express";
import { answerQuestion, buildSystemPrompt } from "../answer.js";
import { chunkDocument } from "../chunker.js";
import { addDocument } from "../ingest.js";
import { createMasker } from "../mask.js";
import { createCaseChatRouter } from "../router.js";
import { hybridSearch, tokenize } from "../search.js";
import { createCaseStore, isCaseId } from "../store.js";


// Fake embedder: bag-of-words vector over a tiny vocabulary, so "similar" texts are close.
const VOCAB = ["waiting", "period", "days", "months", "room", "rent", "co-pay", "copay", "exclusion", "cosmetic", "surgery", "dialysis", "kidney", "bill", "hospital", "discharge", "claim", "documents", "helpline", "renewal"];
const vec = (t) => {
  const toks = tokenize(t.replace(/-/g, ""));
  return VOCAB.map((w) => toks.filter((x) => x.startsWith(w.replace(/-/g, ""))).length);
};
const fakeEmbedder = (log = []) => ({
  name: "fake",
  embedDocuments: async (texts) => (log.push(...texts), texts.map(vec)),
  embedQuery: async (t) => (log.push(t), vec(t)),
});
const fakeChat = (reply, seen = []) => ({
  async stream({ system, messages, onToken }) {
    seen.push({ system, messages });
    for (let i = 0; i < reply.length; i += 7) onToken(reply.slice(i, i + 7)); // split mid-placeholder on purpose
    return { provider: "fake:chat" };
  },
});

test("chunker keeps page numbers, splits long pages and drops blank ones", () => {
  const long = Array.from({ length: 30 }, (_, i) => `Clause ${i}. The insured must notify the insurer within 24 hours.`).join(" ");
  const chunks = chunkDocument([{ page: 1, text: "Short page one text that is long enough." }, { page: 2, text: "   " }, { page: 3, text: long }]);
  assert.equal(chunks[0].page, 1);
  assert.ok(chunks.filter((c) => c.page === 3).length >= 2);
  assert.ok(chunks.every((c) => c.text.length <= 1100));
  assert.ok(!chunks.some((c) => c.page === 2));
});

test("hybrid search: semantic + keyword, falls back to keyword without vectors, one case only", () => {
  const chunks = [
    { id: "a", docId: "d1", text: "Initial waiting period of 30 days for all illnesses.", vector: vec("waiting period days") },
    { id: "b", docId: "d1", text: "Room rent is limited to 1% of sum insured per day.", vector: vec("room rent") },
    { id: "c", docId: "d2", text: "Discharge summary: chronic kidney disease, dialysis advised.", vector: vec("discharge kidney dialysis") },
  ];
  const sem = hybridSearch(chunks, { query: "how long is the waiting period", queryVector: vec("waiting period") });
  assert.equal(sem[0].id, "a");
  const lex = hybridSearch(chunks.map(({ vector, ...c }) => c), { query: "room rent limit" });
  assert.equal(lex[0].id, "b");
  assert.deepEqual(hybridSearch([], { query: "anything" }), []);
});

test("masker hides mobiles, Aadhaar-like and known policy numbers, and restores them across stream chunks", () => {
  const map = {};
  const m = createMasker(map, [{ kind: "POLICY", value: "P/2111/01/2026/000123" }]);
  const masked = m.mask("Policy P/2111/01/2026/000123, mobile 98765 43210, Aadhaar 2345 6789 0123, helpline 1800 425 2255.");
  assert.ok(!/98765|000123|2345 6789/.test(masked));
  assert.match(masked, /<POLICY_1>.*<MOBILE_1>.*<AADHAAR_1>/);
  assert.match(masked, /1800 425 2255/);
  assert.equal(m.mask("call 9876543210"), "call <MOBILE_1>"); // same number → same placeholder
  const u = m.createStreamUnmasker();
  const out = ["Your number is <MOB", "ILE_1> and policy <", "POLICY_1>."].map((p) => u.push(p)).join("") + u.flush();
  assert.equal(out, "Your number is 98765 43210 and policy P/2111/01/2026/000123."); // restored as first written
});

test("session store: memory only, UUID ids, sessions are separate, ending one erases it", async () => {
  const store = createCaseStore();
  assert.equal(isCaseId("../../etc"), false);
  assert.throws(() => store.chunks("../x"), /Invalid session id/);
  const a = store.create();
  const b = store.create();
  await addDocument(store, a.id, { title: "Doc A", kind: "medical", units: [{ page: 1, text: "Case A only: dialysis on 3 March." }] }, { embedder: fakeEmbedder() });
  assert.equal(store.chunks(a.id).length, 1);
  assert.equal(store.chunks(b.id).length, 0);
  await store.remove(a.id);
  assert.equal(store.get(a.id), null);
  assert.equal(store.size(), 1);
  assert.equal(store.list, undefined); // no way to list other customers' sessions
});

test("idle sessions expire and their data is gone", async () => {
  let t = 0;
  const store = createCaseStore({ idleMs: 1000, now: () => t });
  const c = store.create();
  await addDocument(store, c.id, { title: "R", kind: "medical", units: [{ page: 1, text: "Discharge summary for an idle session test." }] }, { embedder: fakeEmbedder() });
  t = 500;
  assert.ok(store.get(c.id)); // activity resets the idle clock
  t = 1600;
  assert.equal(store.get(c.id), null);
  assert.deepEqual(store.chunks(c.id), []);
  await assert.rejects(store.update(c.id, () => {}), /Session expired/);
  store.close();
});

test("embedding failure keeps the document searchable by keywords", async () => {
  const store = createCaseStore();
  const c = store.create();
  const broken = { embedDocuments: async () => Promise.reject(Object.assign(new Error("quota"), { status: 429 })) };
  const doc = await addDocument(store, c.id, { title: "Bill", kind: "medical", units: [{ page: 1, text: "Hospital bill total 45,000 rupees for dialysis." }] }, { embedder: broken });
  assert.equal(doc.embedded, false);
  assert.match(doc.warnings.join(), /keyword search only/);
  assert.equal(store.chunks(c.id)[0].vector, null);
});

test("answer: retrieves this case's chunks, masks PII in everything sent out, streams and saves", async () => {
  const store = createCaseStore();
  const c = store.create();
  await store.update(c.id, (cc) => {
    cc.policy = { source: "document", fields: { insurer_or_scheme: "Star Health", policy_or_card_number: "P/2111/01/2026/000123", phone: "9876543210" } };
  });
  const sent = [];
  const emb = fakeEmbedder(sent);
  await addDocument(store, c.id, { title: "Policy", kind: "policy", units: [{ page: 4, text: "Initial waiting period: 30 days. Policy P/2111/01/2026/000123 holder mobile 9876543210." }, { page: 9, text: "Room rent limited to 1% of sum insured per day." }] }, { embedder: emb });

  const chatSeen = [];
  const events = [];
  await answerQuestion({
    store, caseId: c.id, message: "What is the waiting period? My number is 9876543210", language: "en",
    ai: { embedder: emb, chat: fakeChat("The waiting period is 30 days [S1]. Your mobile <MOBILE_1> is on file.", chatSeen) },
    emit: (e) => events.push(e),
  });
  const sources = events.find((e) => e.type === "sources").sources;
  assert.equal(sources[0].page, 4);
  const answer = events.filter((e) => e.type === "token").map((e) => e.text).join("");
  assert.equal(answer, "The waiting period is 30 days [S1]. Your mobile 9876543210 is on file.");
  assert.equal(events.at(-1).type, "done");

  const outbound = JSON.stringify({ sent, chatSeen });
  assert.ok(!outbound.includes("9876543210"), "mobile leaked to an AI provider");
  assert.ok(!outbound.includes("P/2111/01/2026/000123"), "policy number leaked to an AI provider");
  assert.match(chatSeen[0].messages.at(-1).text, /\[S1\] Policy, page 4/);

  const saved = store.get(c.id).history;
  assert.equal(saved.length, 2);
  assert.equal(saved[1].text, answer);
});

test("answer: product-advice questions are refused without calling any AI", async () => {
  const store = createCaseStore();
  const c = store.create();
  const events = [];
  const boom = { stream: async () => assert.fail("LLM must not be called") };
  for (const [q, lang] of [["Which policy should I buy for my family?", "en"], ["कौन सी पॉलिसी लें?", "hi"]]) {
    await answerQuestion({ store, caseId: c.id, message: q, language: lang, ai: { chat: boom }, emit: (e) => events.push(e) });
  }
  const texts = events.filter((e) => e.type === "token").map((e) => e.text);
  assert.match(texts[0], /can't recommend/);
  assert.match(texts[1], /सिफारिश/);
  assert.equal(events.filter((e) => e.type === "done" && e.guardrail).length, 2);
});

test("answer: empty case says to upload documents first", async () => {
  const store = createCaseStore();
  const c = store.create();
  const events = [];
  await answerQuestion({ store, caseId: c.id, message: "What is covered?", language: "te", ai: { chat: fakeChat("x") }, emit: (e) => events.push(e) });
  assert.match(events.find((e) => e.type === "token").text, /పత్రాలు/);
});

test("system prompt asks for the chosen language and the grounding rules", () => {
  const p = buildSystemPrompt("te");
  assert.match(p, /Reply in Telugu/);
  assert.match(p, /Use ONLY the CASE FACTS and SOURCES/);
  assert.match(p, /insurer\/TPA decides/);
});

// ---------- HTTP: upload policy (fake OCR) + medical report (real PDF parsing) → chat ----------
let server;
let base;
before(async () => {
  const app = express();
  app.use(express.json());
  const ocr = async () => ({
    source: "pdf_text",
    pages: 2,
    insurer_or_scheme: "Demo Star Health Insurance",
    policy_or_card_number: "DEMO/HLT/2026/00125",
    phone: "9876543210",
    sum_insured: 500000,
    needs_review: [],
    full_text_chunks: [{ page: 1, section: "Benefits", text: "Room rent limited to 1% of sum insured per day. Co-pay 10% on all claims." }, { page: 2, section: "Exclusions", text: "Cosmetic surgery is excluded. Initial waiting period of 30 days." }],
  });
  app.use("/api/sessions", createCaseChatRouter({ deps: { store: createCaseStore(), ocr, ai: { embedder: fakeEmbedder(), chat: fakeChat("Room rent is limited to 1% of sum insured per day [S1]."), transcriber: null } } }));
  await new Promise((r) => (server = app.listen(0, "127.0.0.1", r)));
  base = `http://127.0.0.1:${server.address().port}/api/sessions`;
});
after(() => server.close());

async function readSse(res) {
  const text = await res.text();
  return text.split("\n\n").filter((b) => b.startsWith("event:")).map((b) => ({ event: b.match(/^event: (.*)$/m)[1], data: JSON.parse(b.match(/^data: (.*)$/m)[1]) }));
}

test("HTTP: start session → upload policy + medical PDF → chat streams a grounded answer → end", async () => {
  const c = await (await fetch(base, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json();

  const form = () => {
    const fd = new FormData();
    fd.append("files", new Blob([Buffer.from("%PDF-1.4 fake")], { type: "application/pdf" }), "policy.pdf");
    return fd;
  };
  const blocked = await fetch(`${base}/${c.id}/documents?kind=policy`, { method: "POST", body: form() });
  assert.equal(blocked.status, 403); // no upload before consent
  assert.equal((await blocked.json()).error, "consent_required");
  const json = { "content-type": "application/json" };
  assert.equal((await fetch(`${base}/${c.id}/consent`, { method: "POST", headers: json, body: JSON.stringify({ agreed: false }) })).status, 400);
  assert.equal((await fetch(`${base}/${c.id}/consent`, { method: "POST", headers: json, body: JSON.stringify({ agreed: true }) })).status, 200);
  const pol = await fetch(`${base}/${c.id}/documents?kind=policy`, { method: "POST", body: form() });
  assert.equal(pol.status, 201);
  assert.equal((await pol.json()).added[0].chunks, 2);

  const med = new FormData();
  const samplePdf = fs.readFileSync(new URL("../../../../../ocr/samples/synthetic_policy.pdf", import.meta.url));
  med.append("files", new Blob([samplePdf], { type: "application/pdf" }), "report.pdf");
  const medRes = await fetch(`${base}/${c.id}/documents?kind=medical`, { method: "POST", body: med });
  assert.equal(medRes.status, 201);
  assert.ok((await medRes.json()).added[0].chunks >= 1);

  const summary = await (await fetch(`${base}/${c.id}`)).json();
  assert.deepEqual(Object.keys(summary), ["documents"]); // no text, facts or PII map leave the server
  assert.equal(summary.documents.length, 2);
  assert.equal((await fetch(base)).status, 404); // there is no "list sessions"

  const chat = await fetch(`${base}/${c.id}/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message: "What is the room rent limit?" }) });
  const events = await readSse(chat);
  assert.equal(events[0].event, "sources");
  assert.ok(events[0].data.sources.length >= 1);
  assert.equal(events.filter((e) => e.event === "token").map((e) => e.data.text).join(""), "Room rent is limited to 1% of sum insured per day [S1].");
  assert.equal(events.at(-1).event, "done");

  assert.equal((await fetch(`${base}/not-a-uuid/chat`, { method: "POST" })).status, 400);
  assert.equal((await fetch(`${base}/${c.id}/end`, { method: "POST" })).status, 200); // tab-close beacon
  assert.equal((await fetch(`${base}/${c.id}`)).status, 404);
});

test("chat chain: retries the primary once on a rate limit, then falls back before any token", async () => {
  const { createChatChain } = await import("../ai.js");
  let calls = 0;
  const flaky = { name: "gemini", model: "x", async *stream() { calls++; throw Object.assign(new Error("Please retry in 0.01s."), { status: 429 }); } };
  const backup = { name: "groq", model: "y", async *stream() { yield "ok"; } };
  let out = "";
  const r = await createChatChain([flaky, backup]).stream({ system: "", messages: [], onToken: (t) => (out += t) });
  assert.equal(calls, 2);
  assert.equal(r.provider, "groq:y");
  assert.equal(out, "ok");
});

test("case facts sent to the AI leave out the customer's mobile", async () => {
  const store = createCaseStore();
  const c = store.create();
  await store.update(c.id, (cc) => {
    cc.policy = { fields: { insurer_or_scheme: "X", phone: "9876543210", helpline_number: "1800 111 222" } };
  });
  await addDocument(store, c.id, { title: "P", kind: "policy", units: [{ page: 1, text: "Some policy text about claims and helpline." }] }, { embedder: fakeEmbedder() });
  const seen = [];
  await answerQuestion({ store, caseId: c.id, message: "helpline?", ai: { embedder: fakeEmbedder(), chat: fakeChat("ok", seen) } });
  const facts = seen[0].messages.at(-1).text.split("SOURCES")[0];
  assert.ok(!/MOBILE|9876543210/.test(facts));
  assert.match(facts, /1800 111 222/);
});

test("medical reports use the OCR service (no cache), and fall back to local reading when it returns no text", async () => {
  const { readReport } = await import("../ingest.js");
  const pdf = fs.readFileSync(new URL("../../../../../ocr/samples/synthetic_policy.pdf", import.meta.url));
  const file = { buffer: pdf, mimetype: "application/pdf", originalname: "r.pdf" };
  const calls = [];
  const ocrWithText = async (files, opts) => (calls.push(opts), { source: "pdf_text", pages: 1, full_text_chunks: [{ page: 1, section: "Bill", text: "Room charges 4 days at Rs 6,000 per day." }] });
  const a = await readReport(file, { ocr: ocrWithText });
  assert.equal(a.method, "ocr_service:pdf_text");
  assert.equal(calls[0].noCache, true);
  assert.equal(calls[0].mode, "text"); // reports: text only, no policy-field extraction

  const ocrVisionOnly = async () => ({ source: "vision", pages: 1, full_text_chunks: [] }); // photo path without a local OCR engine
  const b = await readReport(file, { ocr: ocrVisionOnly });
  assert.equal(b.method, "pdf_text");
  assert.match(b.warnings[0], /returned no text/);

  const ocrDown = async () => Promise.reject(new Error("connect ECONNREFUSED"));
  const c = await readReport(file, { ocr: ocrDown });
  assert.match(c.warnings[0], /unavailable/);
});

test("daily quota: an exhausted Gemini model is skipped at once and on later requests; next model answers", async () => {
  const { createChatChain, retrySeconds, geminiModels } = await import("../ai.js");
  assert.equal(retrySeconds({ message: 'Please retry in 19h59m43.5s.' }), 71983.5);
  assert.equal(retrySeconds({ message: '"retryDelay":"71983s"' }), 71983);
  assert.equal(retrySeconds({ message: "overloaded" }), null);
  assert.deepEqual(geminiModels({ GEMINI_MODEL: "gemini-3.5-flash" }), ["gemini-3.5-flash", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite"]);

  let flashCalls = 0;
  const daily = Object.assign(new Error("Quota exceeded: generate content requests per day limit exceeded. Please retry in 19h59m43s."), { status: 429 });
  const flash = { name: "gemini", model: "flash", async *stream() { flashCalls++; throw daily; } };
  const lite = { name: "gemini", model: "flash-lite", async *stream() { yield "ok"; } };
  const chain = createChatChain([flash, lite]);
  const t0 = Date.now();
  for (let i = 0; i < 3; i++) assert.equal((await chain.stream({ system: "", messages: [], onToken: () => {} })).provider, "gemini:flash-lite");
  assert.equal(flashCalls, 1); // no retry, no further calls while the daily quota is out
  assert.ok(Date.now() - t0 < 1000);
});
