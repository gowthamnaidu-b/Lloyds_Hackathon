// Session store: one chat session per customer, held ONLY in server memory.
// Nothing is written to disk — no documents, no extracted text, no vectors, no chat history.
// A session disappears when the staff end it, when the browser tab closes (beacon), after
// `idleMs` without activity (FR-AUTH-6: 30 min on shared devices), or when the server restarts.
// There is deliberately no "list sessions": one customer can never see another's.

import crypto from "node:crypto";

const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const isCaseId = (id) => ID_RE.test(String(id ?? ""));

export function createCaseStore({ idleMs = 30 * 60 * 1000, maxSessions = 500, now = () => Date.now() } = {}) {
  const sessions = new Map(); // id -> { c: case, chunks: [], touched }

  const sweep = () => {
    const t = now();
    for (const [id, s] of sessions) if (t - s.touched > idleMs) sessions.delete(id);
  };
  const timer = setInterval(sweep, Math.min(idleMs, 60 * 1000));
  timer.unref?.(); // never keeps the process alive

  const entry = (id) => {
    if (!isCaseId(id)) throw Object.assign(new Error("Invalid session id."), { code: "bad_case_id" });
    const s = sessions.get(id);
    if (!s) return null;
    if (now() - s.touched > idleMs) {
      sessions.delete(id);
      return null;
    }
    s.touched = now();
    return s;
  };

  // Updates to one session run one after another, so parallel uploads don't race.
  const queues = new Map();
  const withCase = (id, fn) => {
    const next = (queues.get(id) ?? Promise.resolve()).then(fn, fn);
    queues.set(id, next.catch(() => {}));
    return next;
  };

  return {
    create({ language = "en" } = {}) {
      sweep();
      if (sessions.size >= maxSessions) throw Object.assign(new Error("Too many open sessions. Try again shortly."), { status: 503 });
      const id = crypto.randomUUID();
      const c = { id, language, created_at: new Date(now()).toISOString(), documents: [], policy: null, history: [], pii_map: {} };
      sessions.set(id, { c, chunks: [], touched: now() });
      return c;
    },
    get: (id) => entry(id)?.c ?? null,
    chunks: (id) => entry(id)?.chunks ?? [],
    update(id, fn) {
      return withCase(id, async () => {
        const s = entry(id);
        if (!s) throw Object.assign(new Error("Session expired. Start a new chat."), { code: "not_found" });
        return fn(s.c, s.chunks);
      });
    },
    /** End the session now: everything about this customer is dropped from memory. */
    remove(id) {
      return withCase(id, async () => {
        sessions.delete(id);
        queues.delete(id);
        return true;
      });
    },
    size: () => sessions.size,
    close: () => clearInterval(timer),
  };
}

let shared;
export const getCaseStore = () => (shared ??= createCaseStore({ idleMs: (Number(process.env.SESSION_IDLE_MINUTES) || 30) * 60 * 1000 }));
