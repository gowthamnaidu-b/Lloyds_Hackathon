"""Per-run log: one folder per call to extract_documents().

    runs/<YYYYMMDD-HHMMSS-xxxxxx>/
        run.log        readable timeline: what ran, in order, with timings
        summary.json   methods (ran / did not run, and why), every Groq call, per-field evidence
        pdfplumber_text_<file>.txt, ocr_<file>_<page>.txt     the text actually read from the document
        groq_prompt_*.txt, groq_reply_*.json                  exactly what was sent to / came back from Groq

RUN_LOG_CONTENT (config) controls whether document text, prompts, replies and extracted values are written.
When False only stages, sizes, timings and the methods table are kept. The runs/ folder is git-ignored and,
with content on, contains personal data: treat it like the documents themselves. Aadhaar-like numbers are masked.
Logging never breaks an extraction: every write is wrapped.
"""
import contextvars
import json
import re
import shutil
import time
import uuid

import config
from validate import mask_aadhaar

_current = contextvars.ContextVar("intake_run", default=None)
RUN_ID_RE = re.compile(r"^\d{8}-\d{6}-[0-9a-f]{6}$")


class RunLog:
    def __init__(self):
        self.id = time.strftime("%Y%m%d-%H%M%S-") + uuid.uuid4().hex[:6]
        self.dir = config.RUNS_DIR / self.id
        self.t0 = time.time()
        self.groq = []        # every Groq attempt (also failed ones)
        self.methods = {}     # raw facts recorded by the pipeline
        self.fields = {}
        self.usage = None     # token usage of the most recent Groq reply
        self._f = None
        try:
            self.dir.mkdir(parents=True, exist_ok=True)
            self._f = open(self.dir / "run.log", "a", encoding="utf-8")
        except OSError:
            self._f = None

    def event(self, stage, msg):
        try:
            if self._f:
                self._f.write(f"{time.time() - self.t0:7.2f}s  {stage:<10} {msg}\n")
                self._f.flush()
        except OSError:
            pass

    def text(self, name, content):
        if not config.RUN_LOG_CONTENT or not self._f:
            return
        try:
            (self.dir / name).write_text(mask_aadhaar(str(content)), encoding="utf-8")
        except OSError:
            pass


def start():
    run = RunLog()
    _current.set(run)
    run.event("run", f"id {run.id}")
    return run


def current():
    return _current.get()


def note(stage, msg):
    run = _current.get()
    if run:
        run.event(stage, msg)


def text(name, content):
    run = _current.get()
    if run:
        run.text(name, content)


def method(name, **facts):
    run = _current.get()
    if run:
        run.methods.setdefault(name, {}).update(facts)


def set_usage(usage):
    run = _current.get()
    if run:
        run.usage = usage


def usage():
    run = _current.get()
    return run.usage if run else None


def record_groq(call):
    """call: {purpose, model, request, attempt, result, secs, usage?}"""
    run = _current.get()
    if run:
        run.groq.append(call)
        tokens = (call.get("usage") or {}).get("total_tokens")
        run.event("groq", f"{call['purpose']}: {call['model']} | {call['request']} | attempt {call['attempt']} -> "
                          f"{call['result']} ({call['secs']}s" + (f", {tokens} tokens" if tokens else "") + ")")


def finish(run, record, methods, error=None):
    """Write summary.json, close the log, prune old runs, reset the context."""
    try:
        run.event("run", "FAILED: " + error if error else "finished OK")
        summary = {
            "run_id": run.id,
            "seconds": round(time.time() - run.t0, 2),
            "error": error,
            "content_logged": config.RUN_LOG_CONTENT,
            "methods": methods,
            "groq_calls": run.groq,
            "fields": run.fields,
            "needs_review": (record or {}).get("needs_review"),
            "source": (record or {}).get("source"),
        }
        if run._f:
            (run.dir / "summary.json").write_text(json.dumps(summary, indent=2, ensure_ascii=False), encoding="utf-8")
            run._f.close()
    except OSError:
        pass
    finally:
        _current.set(None)
    _prune()


def _prune():
    try:
        dirs = sorted(d for d in config.RUNS_DIR.iterdir() if d.is_dir() and RUN_ID_RE.match(d.name))
        for old in dirs[: max(0, len(dirs) - config.RUNS_KEEP)]:
            if old.parent == config.RUNS_DIR:
                shutil.rmtree(old, ignore_errors=True)
    except OSError:
        pass


def list_runs(limit=20):
    try:
        dirs = sorted((d.name for d in config.RUNS_DIR.iterdir() if d.is_dir() and RUN_ID_RE.match(d.name)), reverse=True)
    except OSError:
        return []
    return dirs[:limit]
