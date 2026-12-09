// Send the claim-summary PDF to the patient FROM the Trust's own WhatsApp Business number, through
// Meta's WhatsApp Cloud API. The sender is configured only in .env by the admin (never in the UI):
//   WHATSAPP_SENDER_NUMBER    the Trust's number, shown to staff ("Sent from +91 …")
//   WHATSAPP_PHONE_NUMBER_ID  that number's ID in Meta's WhatsApp Manager
//   WHATSAPP_ACCESS_TOKEN     a permanent (system-user) access token
//   WHATSAPP_TEMPLATE_NAME    optional: an approved template with a DOCUMENT header. Needed to reach someone
//                             who has not messaged the Trust's number in the last 24 hours (WhatsApp rule).
//   WHATSAPP_TEMPLATE_LANG    the template's language code (default en)
//   WHATSAPP_API_VERSION      Graph API version (default v23.0)
// Not configured → null, and the page falls back to WhatsApp on the staff member's own device.
// The patient's number is used for this one send and is neither stored nor logged.

const CAPTION = {
  en: "Your insurance claim summary from RuralCare (Prashanthi Balamandira Trust). Please keep this PDF for when you file the claim.",
  te: "RuralCare (ప్రశాంతి బాలమందిర ట్రస్ట్) నుండి మీ బీమా క్లెయిమ్ సారాంశం. క్లెయిమ్ చేసేటప్పుడు ఈ PDF ని దగ్గర ఉంచుకోండి.",
  hi: "RuralCare (प्रशांति बालमंदिर ट्रस्ट) से आपके बीमा दावे का सारांश। दावा करते समय यह PDF अपने पास रखें।",
  ta: "RuralCare (பிரசாந்தி பாலமந்திர் அறக்கட்டளை) வழங்கும் உங்கள் காப்பீட்டு க்ளெய்ம் சுருக்கம். க்ளெய்ம் செய்யும்போது இந்த PDF-ஐ வைத்திருங்கள்.",
  kn: "RuralCare (ಪ್ರಶಾಂತಿ ಬಾಲಮಂದಿರ ಟ್ರಸ್ಟ್) ನಿಂದ ನಿಮ್ಮ ವಿಮಾ ಕ್ಲೈಮ್ ಸಾರಾಂಶ. ಕ್ಲೈಮ್ ಮಾಡುವಾಗ ಈ PDF ಅನ್ನು ಇಟ್ಟುಕೊಳ್ಳಿ.",
};

/** "98765 43210", "+91 98765-43210", "098765 43210" → "9876543210"; null if not an Indian mobile number. */
export function indianMobile(raw) {
  const d = String(raw ?? "").replace(/\D/g, "").replace(/^(91|0)(?=\d{10}$)/, "");
  return /^[6-9]\d{9}$/.test(d) ? d : null;
}

export function createWhatsAppSender(env = process.env, { fetchImpl = fetch } = {}) {
  const phoneId = env.WHATSAPP_PHONE_NUMBER_ID?.trim();
  const token = env.WHATSAPP_ACCESS_TOKEN?.trim();
  if (!phoneId || !token) return null;
  const base = `https://graph.facebook.com/${env.WHATSAPP_API_VERSION?.trim() || "v23.0"}/${phoneId}`;
  const template = env.WHATSAPP_TEMPLATE_NAME?.trim();

  async function graph(path, { signal, headers = {}, ...init }) {
    const res = await fetchImpl(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, ...headers }, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(60000)]) : AbortSignal.timeout(60000) });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(`WhatsApp did not accept the message: ${body.error?.message ?? `HTTP ${res.status}`}`), { status: 502, code: "whatsapp_failed" });
    return body;
  }

  return {
    sender: env.WHATSAPP_SENDER_NUMBER?.trim() || null,
    /** @param {{ to: string (10 digits), pdf: Buffer, filename: string, language: string, signal?: AbortSignal }} */
    async sendDocument({ to, pdf, filename, language = "en", signal }) {
      const form = new FormData();
      form.append("messaging_product", "whatsapp");
      form.append("type", "application/pdf");
      form.append("file", new Blob([pdf], { type: "application/pdf" }), filename);
      const { id } = await graph("/media", { method: "POST", body: form, signal });
      const message = template
        ? { type: "template", template: { name: template, language: { code: env.WHATSAPP_TEMPLATE_LANG?.trim() || "en" }, components: [{ type: "header", parameters: [{ type: "document", document: { id, filename } }] }] } }
        : { type: "document", document: { id, filename, caption: CAPTION[language] ?? CAPTION.en } };
      const sent = await graph("/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", to: `91${to}`, ...message }),
        signal,
      });
      return { message_id: sent.messages?.[0]?.id ?? null };
    },
  };
}
