// WhatsApp sending from the Trust's number (Meta Cloud API, faked here) and its HTTP route.

import assert from "node:assert/strict";
import { test } from "node:test";
import express from "express";
import { createCaseChatRouter } from "../router.js";
import { createCaseStore } from "../store.js";
import { createWhatsAppSender, indianMobile } from "../whatsapp.js";

test("mobile numbers: Indian formats accepted, anything else refused", () => {
  for (const ok of ["98765 43210", "+91 98765-43210", "098765 43210", "919876543210"]) assert.equal(indianMobile(ok), "9876543210", ok);
  for (const bad of ["", "12345", "5876543210", "98765432101", null]) assert.equal(indianMobile(bad), null, String(bad));
});

test("sender is configured only from .env; without it the feature is off", () => {
  assert.equal(createWhatsAppSender({}), null);
  assert.equal(createWhatsAppSender({ WHATSAPP_PHONE_NUMBER_ID: "123" }), null);
  assert.equal(createWhatsAppSender({ WHATSAPP_PHONE_NUMBER_ID: "123", WHATSAPP_ACCESS_TOKEN: "t", WHATSAPP_SENDER_NUMBER: "+91 90000 12345" }).sender, "+91 90000 12345");
});

function fakeGraph(calls, { failMessages = false } = {}) {
  return async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith("/media")) return { ok: true, json: async () => ({ id: "media-1" }) };
    if (failMessages) return { ok: false, status: 400, json: async () => ({ error: { message: "Re-engagement message: more than 24 hours" } }) };
    return { ok: true, json: async () => ({ messages: [{ id: "wamid.1" }] }) };
  };
}

test("Cloud API: uploads the PDF, then sends it as a document from the configured number", async () => {
  const calls = [];
  const wa = createWhatsAppSender({ WHATSAPP_PHONE_NUMBER_ID: "555", WHATSAPP_ACCESS_TOKEN: "secret" }, { fetchImpl: fakeGraph(calls) });
  const r = await wa.sendDocument({ to: "9876543210", pdf: Buffer.from("%PDF"), filename: "s.pdf", language: "te" });
  assert.equal(r.message_id, "wamid.1");
  assert.equal(calls[0].url, "https://graph.facebook.com/v23.0/555/media");
  assert.equal(calls[0].init.headers.authorization, "Bearer secret");
  assert.equal(calls[0].init.body.get("type"), "application/pdf");
  const msg = JSON.parse(calls[1].init.body);
  assert.equal(calls[1].url, "https://graph.facebook.com/v23.0/555/messages");
  assert.equal(msg.to, "919876543210");
  assert.deepEqual(msg.document.id, "media-1");
  assert.match(msg.document.caption, /క్లెయిమ్ సారాంశం/); // caption in the patient's language
});

test("Cloud API: with a template (needed outside the 24-hour window) the PDF goes in the template header", async () => {
  const calls = [];
  const wa = createWhatsAppSender({ WHATSAPP_PHONE_NUMBER_ID: "555", WHATSAPP_ACCESS_TOKEN: "t", WHATSAPP_TEMPLATE_NAME: "claim_summary", WHATSAPP_TEMPLATE_LANG: "en_US", WHATSAPP_API_VERSION: "v24.0" }, { fetchImpl: fakeGraph(calls) });
  await wa.sendDocument({ to: "9876543210", pdf: Buffer.from("%PDF"), filename: "s.pdf" });
  const msg = JSON.parse(calls[1].init.body);
  assert.match(calls[1].url, /\/v24\.0\/555\/messages$/);
  assert.equal(msg.type, "template");
  assert.deepEqual(msg.template, { name: "claim_summary", language: { code: "en_US" }, components: [{ type: "header", parameters: [{ type: "document", document: { id: "media-1", filename: "s.pdf" } }] }] });
  const failing = createWhatsAppSender({ WHATSAPP_PHONE_NUMBER_ID: "555", WHATSAPP_ACCESS_TOKEN: "t" }, { fetchImpl: fakeGraph([], { failMessages: true }) });
  await assert.rejects(failing.sendDocument({ to: "9876543210", pdf: Buffer.from("%PDF"), filename: "s.pdf" }), /24 hours/);
});

async function app(whatsapp) {
  const sent = [];
  const store = createCaseStore();
  const server = express().use(express.json()).use("/s", createCaseChatRouter({ deps: { store, ai: {}, whatsapp: whatsapp?.(sent) ?? null, renderPdf: async () => Buffer.from("%PDF-1.7") } }));
  const http = await new Promise((r) => { const s = server.listen(0, "127.0.0.1", () => r(s)); });
  return { base: `http://127.0.0.1:${http.address().port}/s`, store, sent, close: () => http.close() };
}

test("HTTP: send from the Trust's number only when configured, with a valid number and a summary", async () => {
  const off = await app(null);
  const a = await (await fetch(off.base, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json();
  assert.equal(a.whatsapp_sender, null);
  assert.equal((await fetch(`${off.base}/${a.id}/whatsapp`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"to":"9876543210"}' })).status, 503);
  off.close();

  const on = await app((sent) => ({ sender: "+91 90000 12345", sendDocument: async (x) => (sent.push(x), { message_id: "w1" }) }));
  const j = { "content-type": "application/json" };
  const { id, whatsapp_sender } = await (await fetch(on.base, { method: "POST", headers: j, body: "{}" })).json();
  assert.equal(whatsapp_sender, "+91 90000 12345");
  assert.equal((await fetch(`${on.base}/${id}/whatsapp`, { method: "POST", headers: j, body: '{"to":"9876543210"}' })).status, 404); // no summary yet
  await on.store.update(id, (c) => { c.summary = { text: "## Policy\n- Sum insured Rs 3,00,000 [S1]", language: "ta", at: "2026-12-09T10:00:00.000Z" }; });
  assert.equal((await fetch(`${on.base}/${id}/whatsapp`, { method: "POST", headers: j, body: '{"to":"12345"}' })).status, 400);
  const ok = await fetch(`${on.base}/${id}/whatsapp`, { method: "POST", headers: j, body: '{"to":"+91 98765 43210"}' });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { sent: true, to: "+91 ••••• 43210", from: "+91 90000 12345" });
  assert.equal(on.sent[0].to, "9876543210");
  assert.equal(on.sent[0].language, "ta");
  assert.equal(on.sent[0].filename, "RuralCare-claim-summary-2026-12-09.pdf");
  on.close();
});
