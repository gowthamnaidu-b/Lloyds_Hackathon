// The plan-level terms the agent tries to find. Keys line up with policy.terms_json
// (SRS §6) so a confirmed result can be merged into a policy with provenance `web_lookup`.
//   kind: text | number | boolean | list   (list = many findings allowed, e.g. exclusions)
//   unit: for numbers, the unit the value is normalised to

export const TERM_KEYS = {
  plan_name: { kind: "text", desc: "Official plan or scheme name" },
  plan_uin: { kind: "text", desc: "IRDAI Unique Identification Number (UIN) of the plan" },
  policy_type: { kind: "text", desc: "Type of cover, e.g. individual health, family floater, term life, crop" },
  sum_insured_options: { kind: "list", desc: "Sum insured amounts offered, e.g. '₹5,00,000 per family per year'" },
  eligibility: { kind: "list", desc: "Who can enrol (mainly for government schemes)" },
  coverage_highlights: { kind: "list", desc: "One covered benefit per finding" },
  exclusions: { kind: "list", desc: "One exclusion (not covered) per finding" },
  initial_waiting_period_days: { kind: "number", unit: "days", desc: "Initial waiting period for illness claims" },
  pre_existing_disease_waiting_months: { kind: "number", unit: "months", desc: "Waiting period for pre-existing diseases" },
  specific_disease_waiting_months: { kind: "number", unit: "months", desc: "Waiting period for listed specific diseases/procedures" },
  room_rent_limit: { kind: "text", desc: "Room rent cap, e.g. '1% of sum insured per day' or 'no limit'" },
  icu_limit: { kind: "text", desc: "ICU charges cap" },
  co_pay: { kind: "text", desc: "Co-payment rule, e.g. '20% for insured aged 61+'" },
  deductible: { kind: "text", desc: "Deductible amount, if any" },
  pre_hospitalisation_days: { kind: "number", unit: "days", desc: "Pre-hospitalisation expenses window" },
  post_hospitalisation_days: { kind: "number", unit: "days", desc: "Post-hospitalisation expenses window" },
  day_care_covered: { kind: "boolean", desc: "Whether day-care procedures are covered" },
  cashless_available: { kind: "boolean", desc: "Whether cashless treatment at network hospitals is available" },
  network_hospitals_url: { kind: "text", desc: "Official URL to search network / empanelled hospitals" },
  tpa_name: { kind: "text", desc: "Third-party administrator, if the plan uses one" },
  claim_intimation_deadline: { kind: "text", desc: "When the insurer must be told about a claim" },
  reimbursement_submission_deadline: { kind: "text", desc: "Deadline to submit reimbursement documents" },
  claim_documents: { kind: "list", desc: "One required claim document per finding" },
  claim_process_steps: { kind: "list", desc: "One claim process step per finding, in order" },
  helpline_numbers: { kind: "list", desc: "Official customer care / toll-free numbers" },
  grievance_contact: { kind: "text", desc: "Grievance officer / email / portal" },
  renewal_grace_period_days: { kind: "number", unit: "days", desc: "Grace period after the renewal date" },
  free_look_period_days: { kind: "number", unit: "days", desc: "Free-look period for new policies" },
};

export const TERM_KEY_NAMES = Object.keys(TERM_KEYS);

const YES = /^(yes|y|true|covered|available|included|allowed)\b/i;
const NO = /^(no|n|false|not covered|not available|excluded|nil)\b/i;

function parseNumber(text, unit) {
  const s = String(text).toLowerCase().replace(/,/g, "");
  const m = s.match(/(\d+(?:\.\d+)?)/);
  if (!m) return null;
  let n = Number(m[1]);
  const inYears = /\byears?\b|\byrs?\b/.test(s);
  const inMonths = /\bmonths?\b/.test(s);
  if (unit === "months" && inYears) n *= 12;
  if (unit === "days" && inYears) n *= 365;
  else if (unit === "days" && inMonths) n *= 30;
  return n;
}

/** Turn the model's string value into the term's native type. Returns undefined if unparseable. */
export function coerceValue(key, raw) {
  const def = TERM_KEYS[key];
  const text = String(raw ?? "").trim();
  if (!def || !text) return undefined;
  if (def.kind === "number") return parseNumber(text, def.unit) ?? undefined;
  if (def.kind === "boolean") {
    if (YES.test(text)) return true;
    if (NO.test(text)) return false;
    return undefined;
  }
  return text.slice(0, 500);
}

/** Prompt-friendly list of keys for the system prompt. */
export function describeTermKeys() {
  return TERM_KEY_NAMES.map((k) => `- ${k} (${TERM_KEYS[k].kind}${TERM_KEYS[k].unit ? `, ${TERM_KEYS[k].unit}` : ""}): ${TERM_KEYS[k].desc}`).join("\n");
}
