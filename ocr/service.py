"""HTTP wrapper so the Node/Express API (SRS apps/api) can call the extractor.

    uvicorn service:app --host 127.0.0.1 --port 8001

POST /extract   multipart field "files" (1..MAX_UPLOAD_FILES PDFs/JPG/PNG of ONE policy)
                optional query ?no_cache=true
                optional query ?mode=text  (medical reports: text chunks only, no policy fields)
  -> 200 extraction JSON (see README "Output"). The Express route stores it as an `extraction`
     row and shows the review screen; nothing is saved to the case context until staff confirm.
  -> 413/415/422 with {"detail": "..."} on bad input.
POST /render/summary-pdf   JSON {markdown, title?, subtitle?, footer?} -> application/pdf (claim summary;
                built in memory, never written to disk)
GET  /health

Uploads are written to a temp folder and deleted before the response is returned.
Bind to localhost only: this service has no authentication of its own.
"""
import logging
import shutil
import tempfile
from pathlib import Path

from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.responses import PlainTextResponse, Response
from pydantic import BaseModel, Field
from fastapi.middleware.cors import CORSMiddleware

import config
import runlog
from extract import ExtractionError, detect_type, extract_documents
from render_pdf import render_summary_pdf

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s", datefmt="%H:%M:%S")
app = FastAPI(title="RuralCare document intake", version=config.SCHEMA_VERSION)
# The React dev server (Vite) calls this service from the browser.
app.add_middleware(CORSMiddleware, allow_origins=config.ALLOWED_ORIGINS,
                   allow_methods=["GET", "POST"], allow_headers=["*"])


@app.get("/health")
def health():
    return {"ok": True, "schema_version": config.SCHEMA_VERSION,
            "models": {"text": config.TEXT_MODEL, "text_fallback": config.TEXT_MODEL_FALLBACK,
                       "vision": config.VISION_MODEL, "ocr": config.OCR_ENGINES}}


@app.post("/extract")
def extract(files: list[UploadFile] = File(...), no_cache: bool = False, mode: str = "policy"):
    if mode not in ("policy", "text"):
        raise HTTPException(422, "mode must be policy or text")
    if not 1 <= len(files) <= config.MAX_UPLOAD_FILES:
        raise HTTPException(422, f"send between 1 and {config.MAX_UPLOAD_FILES} files")
    logging.getLogger("intake").info("upload %d file(s) received: %s bytes", len(files),
                                     [f.size for f in files])
    tmp = Path(tempfile.mkdtemp(prefix="intake_"))
    try:
        paths = []
        for i, f in enumerate(files):
            data = f.file.read(config.MAX_IMAGE_BYTES + 1)
            if len(data) > config.MAX_IMAGE_BYTES:
                raise HTTPException(413, f"{f.filename}: larger than 20MB")
            path = tmp / f"upload_{i}"  # never use the client's file name on disk
            path.write_bytes(data)
            try:
                detect_type(path)
            except ExtractionError as e:
                raise HTTPException(415, f"{f.filename}: {e}")
            paths.append(path)
        try:
            return extract_documents(paths, use_cache=not no_cache, mode=mode)
        except ExtractionError as e:
            raise HTTPException(422, str(e))
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


class SummaryPdf(BaseModel):
    markdown: str = Field(min_length=1, max_length=20000)
    title: str = Field("Claim summary", max_length=120)
    subtitle: str = Field("", max_length=300)
    footer: str = Field("", max_length=400)


@app.post("/render/summary-pdf")
def summary_pdf(body: SummaryPdf):
    pdf = render_summary_pdf(body.markdown, body.title, body.subtitle, body.footer)
    return Response(pdf, media_type="application/pdf")


def _run_dir(run_id):
    if not runlog.RUN_ID_RE.fullmatch(run_id):
        raise HTTPException(404, "no such run")
    d = config.RUNS_DIR / run_id
    if not d.is_dir():
        raise HTTPException(404, "no such run")
    return d


@app.get("/runs")
def runs(limit: int = 20):
    """Newest first: one line per extraction run (see runs/<id>/ on disk)."""
    return runlog.list_runs(min(max(limit, 1), 200))


@app.get("/runs/{run_id}")
def run_summary(run_id: str):
    f = _run_dir(run_id) / "summary.json"
    if not f.exists():
        raise HTTPException(404, "run has no summary yet")
    import json
    return json.loads(f.read_text(encoding="utf-8"))


@app.get("/runs/{run_id}/log", response_class=PlainTextResponse)
def run_log(run_id: str):
    f = _run_dir(run_id) / "run.log"
    return f.read_text(encoding="utf-8") if f.exists() else ""
