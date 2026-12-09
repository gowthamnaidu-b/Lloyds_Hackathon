// Keep test runs from writing to the real portal registry.
import os from "node:os";
import pathMod from "node:path";
process.env.PROVIDER_DIRECTORY_PATH = pathMod.join(os.tmpdir(), `ruralcare-providers-${process.pid}-${Date.now()}.json`);
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import express from "express";
import { createLLMChain } from "../llm.js";
import { createPolicyResearchRouter } from "../router.js";

const BODY = { policyNumber: "P/2111/01/2026/000123", provider: "Star Health", mobile: "9876543210" };

const finishingLLM = () => ({
  name: "fake",
  model: "x",
  complete: async () => ({ text: "", toolCalls: [{ id: "1", name: "finish", args: { summary: "Nothing found." } }], raw: null }),
});
const busyLLM = { name: "gemini", model: "x", complete: async () => Promise.reject(Object.assign(new Error("quota"), { status: 429 })) };
const search = { search: async () => ({ provider: "fake", results: [] }) };

let server;
let base;
before(async () => {
  const app = express();
  app.use(express.json());
  // deps are created per request through a getter so each run gets a fresh LLM chain
  app.use("/ok", createPolicyResearchRouter({ get deps() { return { llm: createLLMChain([finishingLLM()]), search }; } }));
  app.use("/busy", createPolicyResearchRouter({ get deps() { return { llm: createLLMChain([busyLLM], { retries: 0 }), search }; } }));
  await new Promise((r) => (server = app.listen(0, "127.0.0.1", r)));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const post = (path, body, headers = {}) =>
  fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

test("JSON mode returns the result", async () => {
  const res = await post("/ok", BODY);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.status, "complete");
  assert.equal(data.lookup.mobile_masked, "******3210");
});

test("invalid input is a 400 with field details", async () => {
  const res = await post("/ok", { provider: "Star Health", mobile: "123" });
  assert.equal(res.status, 400);
  const data = await res.json();
  assert.ok(data.details.some((d) => d.field === "mobile"));
});

test("SSE mode streams progress then the result", async () => {
  const res = await post("/ok", BODY, { accept: "text/event-stream" });
  assert.match(res.headers.get("content-type"), /text\/event-stream/);
  const text = await res.text();
  assert.match(text, /event: progress\ndata: \{"type":"start"/);
  assert.match(text, /event: result\ndata: \{"status":"complete"/);
});

test("all providers busy is a 503 the UI can show as 'retry in a minute'", async () => {
  const res = await post("/busy", BODY);
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error, "ai_busy");
});
