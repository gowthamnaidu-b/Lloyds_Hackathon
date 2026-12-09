import assert from "node:assert/strict";
import { test } from "node:test";
import { assertPublicUrl, extractLinks, htmlToText, isPrivateAddress, selectExcerpt } from "../fetchPage.js";
import { coerceValue } from "../terms.js";

test("private and special addresses are detected", () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.20.0.5", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1"])
    assert.equal(isPrivateAddress(ip), true, ip);
  for (const ip of ["8.8.8.8", "142.250.183.46", "2404:6800:4009:80b::200e"]) assert.equal(isPrivateAddress(ip), false, ip);
});

test("unsafe URLs are refused before any request", async () => {
  const publicLookup = async () => [{ address: "93.184.215.14" }];
  const privateLookup = async () => [{ address: "10.0.0.7" }];
  await assert.rejects(assertPublicUrl("file:///etc/passwd"), /http/);
  await assert.rejects(assertPublicUrl("http://127.0.0.1/admin"), /private/);
  await assert.rejects(assertPublicUrl("http://169.254.169.254/latest/meta-data"), /private/);
  await assert.rejects(assertPublicUrl("https://user:pw@example.com"), /credentials/);
  await assert.rejects(assertPublicUrl("https://example.com:8080/"), /ports/);
  await assert.rejects(assertPublicUrl("https://internal.example.com/", { lookup: privateLookup }), /private/);
  assert.ok(await assertPublicUrl("https://example.com/a.pdf", { lookup: publicLookup }));
});

test("HTML is reduced to readable text without scripts", () => {
  const { title, text } = htmlToText(
    "<html><head><title>Plan &amp; Benefits</title><style>.x{}</style></head><body><script>alert(1)</script><h1>Cover</h1><ul><li>Room rent: 1% of SI</li><li>Co-pay&nbsp;20%</li></ul><p>&#8377;5,00,000</p></body></html>",
  );
  assert.equal(title, "Plan & Benefits");
  assert.ok(!text.includes("alert"));
  assert.match(text, /- Room rent: 1% of SI/);
  assert.match(text, /Co-pay 20%/);
  assert.match(text, /₹5,00,000/);
});

test("relevant links are extracted, PDFs first, resolved to absolute URLs", () => {
  const links = extractLinks(
    '<a href="/about">About us</a><a href="/docs/policy-wording.pdf">Policy wording</a><a href="claims.html">Claim process</a><a href="#top">Top</a>',
    "https://www.insurer.example/health/plan",
  );
  assert.deepEqual(
    links.map((l) => l.url),
    ["https://www.insurer.example/docs/policy-wording.pdf", "https://www.insurer.example/health/claims.html"],
  );
  assert.equal(links[0].pdf, true);
});

test("long documents are cut to the chunks that match the focus", () => {
  const filler = Array.from({ length: 40 }, (_, i) => `Section ${i}. General administrative text about the company history and offices.`).join("\n\n");
  const doc = `${filler}\n\nWaiting period: 30 days initial waiting period applies to all illness claims.\n\n${filler}`;
  const { excerpt, truncated } = selectExcerpt(doc, "waiting period", 2000);
  assert.equal(truncated, true);
  assert.ok(excerpt.length <= 2100);
  assert.match(excerpt, /30 days initial waiting period/);
});

test("term values are coerced to numbers and booleans with unit conversion", () => {
  assert.equal(coerceValue("initial_waiting_period_days", "30 days"), 30);
  assert.equal(coerceValue("pre_existing_disease_waiting_months", "3 years"), 36);
  assert.equal(coerceValue("pre_existing_disease_waiting_months", "36 months"), 36);
  assert.equal(coerceValue("post_hospitalisation_days", "2 months"), 60);
  assert.equal(coerceValue("cashless_available", "Yes, at network hospitals"), true);
  assert.equal(coerceValue("day_care_covered", "Not covered"), false);
  assert.equal(coerceValue("day_care_covered", "maybe"), undefined);
  assert.equal(coerceValue("room_rent_limit", "1% of SI per day"), "1% of SI per day");
});
