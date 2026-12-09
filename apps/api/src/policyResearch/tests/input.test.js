import assert from "node:assert/strict";
import { test } from "node:test";
import { maskTail, normaliseMobile, validateInput } from "../input.js";
import { compactNames, siteOf } from "../sites.js";
import { createPiiGuard } from "../privacy.js";

test("mobile numbers are normalised from common Indian formats", () => {
  assert.equal(normaliseMobile("+91 98765 43210"), "9876543210");
  assert.equal(normaliseMobile("09876543210"), "9876543210");
  assert.equal(normaliseMobile("98765-43210"), "9876543210");
});

test("valid input passes and is normalised", () => {
  const r = validateInput({ policyNumber: " p/2111/01/2026/000123 ", provider: "star health", mobile: "+919876543210" });
  assert.equal(r.ok, true);
  assert.equal(r.value.policyNumber, "P/2111/01/2026/000123");
  assert.equal(r.value.mobile, "9876543210");
  assert.equal(r.value.providerName, "star health");
  assert.equal(r.value.policyType, null);
});

test("snake_case keys from the manual form are accepted", () => {
  const r = validateInput({ policy_number: "ABC12345", provider_name: "PMJAY", registered_mobile: "9123456789" });
  assert.equal(r.ok, true);
  assert.equal(r.value.providerName, "PMJAY");
});

test("invalid inputs give one error per field", () => {
  const r = validateInput({ policyNumber: "#", provider: "", mobile: "5123456789", policyType: "car" });
  assert.equal(r.ok, false);
  assert.deepEqual(r.errors.map((e) => e.field).sort(), ["mobile", "policyNumber", "policyType", "provider"]);
});

test("only the provider is required", () => {
  const r = validateInput({ provider: "Manipal Cigna" });
  assert.equal(r.ok, true);
  assert.equal(r.value.policyNumber, "");
  assert.equal(r.value.mobile, "");
});

test("any provider name is accepted (no fixed list)", () => {
  const r = validateInput({ policyNumber: "XYZ-998877", provider: "  IndiaFirst   Life ", mobile: "9988776655" });
  assert.equal(r.ok, true);
  assert.equal(r.value.providerName, "IndiaFirst Life");
});

test("provider names are reduced to brand forms for domain matching", () => {
  assert.deepEqual(compactNames("India First Life"), { full: "indiafirstlife", core: "indiafirst" });
  assert.deepEqual(compactNames("ManipalCigna Health Insurance Co. Ltd"), { full: "manipalcignahealth", core: "manipalcigna" });
  assert.deepEqual(compactNames("Star Health"), { full: "starhealth", core: "star" });
  assert.equal(compactNames("PM-JAY").full, "pmjay");
});

test("site of a host is its registrable domain; government hosts stay whole", () => {
  assert.equal(siteOf("https://customer.indiafirstlife.com/download"), "indiafirstlife.com");
  assert.equal(siteOf("www.abc.co.in"), "abc.co.in");
  assert.equal(siteOf("beneficiary.nha.gov.in"), "beneficiary.nha.gov.in");
});

test("masking keeps only the last 4 characters", () => {
  assert.equal(maskTail("9876543210"), "******3210");
  assert.equal(maskTail("AB1"), "***");
});

test("PII guard blocks the policy number and mobile in any formatting", () => {
  const g = createPiiGuard({ policyNumber: "P/2111/01/2026/000123", mobile: "9876543210" });
  assert.deepEqual(g.check("star health P/2111/01/2026/000123 details"), ["policy_number"]);
  assert.deepEqual(g.check("P 2111 01 2026 000123"), ["policy_number"]);
  assert.ok(g.check("policy of 98765 43210").includes("mobile_number"));
  assert.ok(g.check("call 8123456789").includes("mobile_number")); // any mobile, not just this customer's
  assert.ok(g.check("aadhaar 2345 6789 0123").includes("aadhaar_like_number"));
});

test("PII guard allows normal research queries and toll-free numbers", () => {
  const g = createPiiGuard({ policyNumber: "P/2111/01/2026/000123", mobile: "9876543210" });
  assert.deepEqual(g.check("Star Health Family Health Optima policy wording 2026 pdf"), []);
  assert.deepEqual(g.check("helpline 1800 425 2255 sum insured 500000"), []);
});

test("short policy numbers only match exactly", () => {
  const g = createPiiGuard({ policyNumber: "2026", mobile: "9876543210" });
  assert.deepEqual(g.check("PM-JAY guidelines 2025"), []);
  assert.deepEqual(g.check("policy 2026"), ["policy_number"]);
});
