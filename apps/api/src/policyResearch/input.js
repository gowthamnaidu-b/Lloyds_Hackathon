export const POLICY_TYPES = ["health", "govt_health_scheme", "life", "pmjjby", "accident", "pmsby", "crop", "livestock", "other"];

const MOBILE_RE = /^[6-9]\d{9}$/;
const POLICY_NUMBER_RE = /^[A-Z0-9][A-Z0-9/\-.]{3,39}$/;

export function normaliseMobile(raw) {
  let digits = String(raw ?? "").replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
  if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  return digits;
}

export function normalisePolicyNumber(raw) {
  return String(raw ?? "").trim().toUpperCase().replace(/\s+/g, "");
}

export function maskTail(value, visible = 4) {
  const s = String(value ?? "");
  if (s.length <= visible) return "*".repeat(s.length);
  return "*".repeat(s.length - visible) + s.slice(-visible);
}

/**
 * Only the provider is required — any insurer or scheme, as free text; its website is
 * discovered later. Policy number and mobile are optional: research never sends them anywhere,
 * they only feed the PII guard (so they can never leak into a search) and the masked echo.
 * Accepts camelCase or snake_case keys so the review screen and manual form can post as-is.
 */
export function validateInput(body = {}) {
  const errors = [];
  const policyNumber = normalisePolicyNumber(body.policyNumber ?? body.policy_number);
  const mobile = normaliseMobile(body.mobile ?? body.registered_mobile ?? body.mobileNumber);
  const providerInput = String(body.provider ?? body.providerName ?? body.provider_name ?? "").trim().replace(/\s+/g, " ");
  const planName = String(body.planName ?? body.plan_name ?? "").trim().slice(0, 120) || null;
  const typeInput = String(body.policyType ?? body.policy_type ?? "").trim().toLowerCase() || null;

  if (policyNumber && !POLICY_NUMBER_RE.test(policyNumber))
    errors.push({ field: "policyNumber", message: "Policy number should be 4–40 letters, digits, '/', '-' or '.'." });

  if (mobile && !MOBILE_RE.test(mobile))
    errors.push({ field: "mobile", message: "Mobile must be 10 digits starting with 6, 7, 8 or 9." });

  if (!providerInput) errors.push({ field: "provider", message: "Policy provider / scheme is required." });
  else if (providerInput.length > 120) errors.push({ field: "provider", message: "Provider name is too long." });

  if (typeInput && !POLICY_TYPES.includes(typeInput))
    errors.push({ field: "policyType", message: `Policy type must be one of: ${POLICY_TYPES.join(", ")}.` });

  return {
    ok: errors.length === 0,
    errors,
    value: { policyNumber, mobile, providerInput, providerName: providerInput, planName, policyType: typeInput },
  };
}
