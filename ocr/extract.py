"""Extract structured fields from English insurance policy PDFs / photos.

    python extract.py policy.pdf [more pages.jpg ...] [--no-cache] [--no-chunks]

Pipeline (all steps but the two Groq calls run locally):
  1. Text PDF      -> pdfplumber text + tables
     Scan / photo  -> preprocess -> OCR model (RapidOCR, then Tesseract) -> text + per-box confidence
  2. Chat model (Groq, with fallback model) reads that text and returns the JSON schema
  3. Evidence check: each extracted value is looked up in the source text; its confidence is the OCR
     confidence of the matching boxes, or low if it cannot be found (catches invented values)
  4. Plain-code validation (validate.py). Fields below the threshold or failing a rule go to needs_review.
Last resort when no OCR engine works: the Groq vision model reads the image directly.
Several files (e.g. 3 photos of one policy) are merged into ONE extraction (SRS FR-OCR-5).
"""
import argparse
import base64
import hashlib
import io
import json
import logging
import re
import sys
import time
from pathlib import Path

import config
import runlog
from validate import cross_check, mask_aadhaar, mask_deep, normalise_shape, validate_extraction

try:  # optional: load GROQ_API_KEY from a local .env
    from dotenv import load_dotenv
    load_dotenv(Path(__file__).parent / ".env")
except ImportError:
    pass


# Stage log: sizes, engines and timings only. Never document text or extracted values.
log = logging.getLogger("intake")


class ExtractionError(Exception):
    pass


class EngineUnavailable(Exception):
    pass


# =====================================================================
# Groq calls
# =====================================================================
_client = None


def _get_client():
    global _client
    if _client is None:
        import os
        from groq import Groq
        key = os.environ.get("GROQ_API_KEY")
        if not key:
            raise ExtractionError("GROQ_API_KEY is not set")
        _client = Groq(api_key=key)
    return _client


def _chat(model, messages):
    """One chat completion returning raw content. Retries HTTP 429 with exponential backoff."""
    import groq
    for attempt in range(config.MAX_RETRIES_429):
        try:
            resp = _get_client().chat.completions.create(
                model=model,
                messages=messages,
                temperature=config.TEMPERATURE,
                response_format={"type": "json_object"},
            )
            u = getattr(resp, "usage", None)
            runlog.set_usage({"prompt_tokens": getattr(u, "prompt_tokens", None),
                              "completion_tokens": getattr(u, "completion_tokens", None),
                              "total_tokens": getattr(u, "total_tokens", None)} if u else None)
            return resp.choices[0].message.content or ""
        except groq.RateLimitError as e:
            # A daily limit ("tokens per day (TPD)") resets in hours: waiting is pointless, so the
            # caller moves on to the fallback model at once.
            if attempt == config.MAX_RETRIES_429 - 1 or re.search(r"per day|\((?:TPD|RPD)\)", str(e)):
                raise
            time.sleep(config.BACKOFF_BASE_SECONDS * (2 ** attempt))


def _record(call):
    call["secs"] = round(time.time() - call.pop("_t0"), 2)
    runlog.record_groq(call)


def _json_from_models(models, messages, purpose="extract"):
    """Try each model in order. Invalid JSON gets JSON_ATTEMPTS_PER_MODEL tries; any API
    error moves straight to the next model. Returns (data, model_used). Every attempt is logged."""
    import groq
    last = None
    user = messages[1]["content"]
    what = (f"text prompt {len(user)} chars" if isinstance(user, str)
            else f"vision request, {sum(1 for p in user if p.get('type') == 'image_url')} image(s)")
    if isinstance(user, str):
        runlog.text(f"groq_prompt_{purpose}.txt", user)
    for model in models:
        for attempt in range(1, config.JSON_ATTEMPTS_PER_MODEL + 1):
            call = {"purpose": purpose, "model": model, "request": what, "attempt": attempt, "_t0": time.time()}
            try:
                reply = _chat(model, messages)
                call["usage"] = runlog.usage()
                call["reply_chars"] = len(reply)
                log.info("groq   %s | %s | reply %d chars | %.1fs", model, what, len(reply), time.time() - call["_t0"])
                runlog.text(f"groq_reply_{purpose}_{model.replace('/', '_')}_{attempt}.json", reply)
                data = json.loads(reply)
                if isinstance(data, dict):
                    call["result"] = "ok"
                    _record(call)
                    return data, model
                call["result"] = "reply was not a JSON object"
                last = f"{model}: JSON was not an object"
            except json.JSONDecodeError:
                call["result"] = "reply was not valid JSON"
                last = f"{model}: invalid JSON"
                log.warning("groq   %s | reply was not valid JSON, retrying", model)
            except groq.BadRequestError as e:
                call["result"] = f"API error {type(e).__name__}"
                last = f"{model}: {type(e).__name__}"
                _record(call)
                if "json_validate_failed" in str(e):  # model answered in prose: worth another try
                    continue
                break
            except groq.APIError as e:  # includes rate-limit exhaustion, 404 model gone, etc.
                call["result"] = f"API error {type(e).__name__}"
                last = f"{model}: {type(e).__name__}"
                _record(call)
                break
            _record(call)  # the two failures that did not raise
    raise ExtractionError(f"All models failed ({last})")


_TEXT_HINT = (
    "Policy document text. It may come from OCR: spaces between words can be missing "
    "(e.g. 'RameshKumar'). Restore normal spacing in names, plan names and insurer names, "
    "but keep every number, date and code exactly as written.\n\n"
)


def extract_from_text(text):
    text = mask_aadhaar(text)[: config.MAX_PROMPT_CHARS]
    messages = [
        {"role": "system", "content": config.SYSTEM_PROMPT},
        {"role": "user", "content": _TEXT_HINT + text},
    ]
    return _json_from_models([config.TEXT_MODEL, config.TEXT_MODEL_FALLBACK], messages, "text_extraction")


def extract_from_images(jpegs, purpose="vision_fallback"):
    """Vision model on up to MAX_IMAGES_PER_REQUEST JPEGs (bytes), sent as base64 data URIs."""
    content = [{"type": "text", "text": "Extract the fields from this policy document."}]
    for jpg in jpegs[: config.MAX_IMAGES_PER_REQUEST]:
        if len(jpg) > config.MAX_IMAGE_BYTES:
            raise ExtractionError("image exceeds the 20MB limit")
        uri = "data:image/jpeg;base64," + base64.b64encode(jpg).decode()
        content.append({"type": "image_url", "image_url": {"url": uri}})
    messages = [
        {"role": "system", "content": config.SYSTEM_PROMPT},
        {"role": "user", "content": content},
    ]
    return _json_from_models([config.VISION_MODEL], messages, purpose)


_TRANSCRIBE_PROMPT = (
    "Transcribe ALL text in this document image exactly as written, in reading order. Write each table "
    "row on its own line as 'cell | cell | cell'. Do not summarise, translate, correct or add anything. "
    "Write [unreadable] for text you cannot read. Return JSON only: {\"text\": \"<the transcription>\"}"
)


def transcribe_images(jpegs):
    """Vision model writes out the text of pages no OCR engine could read, one call per page, so
    their content can still be searched in the chat (the field extraction alone keeps no text)."""
    texts = []
    for jpg in jpegs:
        uri = "data:image/jpeg;base64," + base64.b64encode(jpg).decode()
        messages = [
            {"role": "system", "content": _TRANSCRIBE_PROMPT},
            {"role": "user", "content": [{"type": "text", "text": "Transcribe this page."},
                                         {"type": "image_url", "image_url": {"url": uri}}]},
        ]
        data, _ = _json_from_models([config.VISION_MODEL], messages, "vision_transcribe")
        texts.append(str(data.get("text") or ""))
    return texts


# =====================================================================
# Image preprocessing, PDF reading
# =====================================================================
def detect_type(path):
    head = Path(path).read_bytes()[:8]
    if head.startswith(b"%PDF"):
        return "pdf"
    if head.startswith(b"\xff\xd8\xff") or head.startswith(b"\x89PNG"):
        return "image"
    raise ExtractionError("Unsupported file type (need PDF, JPG or PNG)")


def preprocess_image(img):
    """Auto-rotate (EXIF), downscale so longest side <= MAX_IMAGE_SIDE, return JPEG bytes."""
    from PIL import ImageOps
    img = ImageOps.exif_transpose(img).convert("RGB")
    longest = max(img.size)
    if longest > config.MAX_IMAGE_SIDE:
        s = config.MAX_IMAGE_SIDE / longest
        img = img.resize((round(img.width * s), round(img.height * s)))
    buf = io.BytesIO()
    img.save(buf, "JPEG", quality=config.JPEG_QUALITY)
    return buf.getvalue()


def _cell(c):
    return re.sub(r"\s+", " ", c or "").strip()


def read_pdf_pages(path):
    """pdfplumber: one text per page, in reading order. Each table is written ONCE, as 'cell | cell'
    rows where it sits on the page, and the rest of the page is read around it. (The plain text
    layer runs table columns together, and adding the table again after it doubled the content.)
    A 'table' with fewer than 2 columns is only a box around text and is read as normal text."""
    import pdfplumber
    pages = []
    with pdfplumber.open(path) as pdf:
        for page in pdf.pages:
            tables = []
            for t in page.find_tables():
                rows = [[_cell(c) for c in row] for row in t.extract()]
                if sum(1 for r in rows if sum(1 for c in r if c) >= 2) >= 2:
                    tables.append((t.bbox, [" | ".join(c for c in r if c) for r in rows if any(r)]))
            boxes = [b for b, _ in tables]

            def outside(obj):
                if obj.get("object_type") != "char":
                    return True
                cx, cy = (obj["x0"] + obj["x1"]) / 2, (obj["top"] + obj["bottom"]) / 2
                return not any(x0 <= cx <= x1 and top <= cy <= bottom for x0, top, x1, bottom in boxes)

            blocks = [(ln["top"], ln["text"]) for ln in page.filter(outside).extract_text_lines() if ln["text"].strip()]
            blocks += [(bbox[1], "\n".join(rows)) for bbox, rows in tables]
            blocks.sort(key=lambda b: b[0])
            pages.append("\n".join(text for _, text in blocks))
    return pages


def render_pdf_pages(path, limit):
    """Render pages to preprocessed JPEG bytes at RENDER_DPI."""
    import fitz
    from PIL import Image
    out = []
    with fitz.open(path) as doc:
        for page in list(doc)[:limit]:
            pix = page.get_pixmap(dpi=config.RENDER_DPI)
            img = Image.frombytes("RGB", (pix.width, pix.height), pix.samples)
            out.append(preprocess_image(img))
    return out


# =====================================================================
# OCR engines. A "page" is {"text", "rows", "engine"}; rows = [[(text, confidence), ...], ...]
# =====================================================================
def _group_rows(items):
    """items: (x, cy, height, text, score) -> rows of (text, score), top to bottom, left to right."""
    rows, cur, cur_cy, cur_h = [], [], None, 0
    for it in sorted(items, key=lambda i: (i[1], i[0])):
        x, cy, h, text, score = it
        if cur and abs(cy - cur_cy) < 0.6 * max(h, cur_h):
            cur.append(it)
        else:
            if cur:
                rows.append(cur)
            cur, cur_cy, cur_h = [it], cy, h
    if cur:
        rows.append(cur)
    return [[(i[3], i[4]) for i in sorted(r, key=lambda i: i[0])] for r in rows]


_rapid = None


def ocr_rapidocr(jpeg):
    """RapidOCR: `rapidocr-onnxruntime` (1.x, Python <= 3.12) or `rapidocr` (3.x, newer Pythons)."""
    global _rapid
    try:
        import numpy as np
        from PIL import Image
    except ImportError as e:
        raise EngineUnavailable("numpy / Pillow are not installed") from e
    if _rapid is None:
        try:
            from rapidocr_onnxruntime import RapidOCR
        except ImportError:
            try:
                from rapidocr import RapidOCR
            except ImportError as e:
                raise EngineUnavailable("rapidocr is not installed") from e
        _rapid = RapidOCR()
    out = _rapid(np.array(Image.open(io.BytesIO(jpeg)).convert("RGB")))
    if isinstance(out, tuple):  # 1.x: ([[box, text, score], ...], timings)
        result = out[0] or []
    else:  # 3.x: object with boxes / txts / scores
        result = list(zip(out.boxes, out.txts, out.scores)) if getattr(out, "boxes", None) is not None else []
    items = []
    for box, text, score in result:
        xs, ys = [p[0] for p in box], [p[1] for p in box]
        items.append((min(xs), sum(ys) / len(ys), max(ys) - min(ys), text, float(score)))
    return _group_rows(items)


def ocr_tesseract(jpeg):
    try:
        import pytesseract
        from PIL import Image
        d = pytesseract.image_to_data(Image.open(io.BytesIO(jpeg)), lang="eng",
                                      output_type=pytesseract.Output.DICT)
    except ImportError as e:
        raise EngineUnavailable("pytesseract is not installed") from e
    except pytesseract.TesseractNotFoundError as e:
        raise EngineUnavailable("Tesseract program is not installed") from e
    lines = {}
    for i, word in enumerate(d["text"]):
        conf = float(d["conf"][i])
        if word.strip() and conf >= 0:
            key = (d["block_num"][i], d["par_num"][i], d["line_num"][i])
            lines.setdefault(key, []).append((word, conf / 100))
    return [lines[k] for k in sorted(lines)]


_ENGINES = {"rapidocr": ocr_rapidocr, "tesseract": ocr_tesseract}


def _rows_text(rows):
    return "\n".join(" ".join(t for t, _ in row) for row in rows)


def ocr_image(jpeg):
    """Run the configured OCR engines in order. Returns a page dict, or None if none produced text."""
    for name in config.OCR_ENGINES:
        t0 = time.time()
        try:
            rows = _ENGINES[name](jpeg)
        except EngineUnavailable as e:
            log.warning("ocr    %s unavailable (%s)", name, e)
            continue
        text = _rows_text(rows)
        if len(text.strip()) >= config.MIN_OCR_CHARS:
            scores = [s for r in rows for _, s in r]
            log.info("ocr    %s | %d text rows, %d chars, mean confidence %.2f | %.1fs",
                     name, len(rows), len(text), sum(scores) / max(1, len(scores)), time.time() - t0)
            return {"text": text, "rows": rows, "engine": name}
        log.warning("ocr    %s returned no usable text", name)
    log.warning("ocr    no engine could read this page")
    return None


# =====================================================================
# Chunking for the chat / retrieval feature
# =====================================================================
# A heading is a numbered/lettered section title or a known insurance/medical section name.
# Plain ALL-CAPS lines are NOT headings: names, places and policy numbers are often in capitals.
_HEADING_RE = re.compile(
    r"^(?:(?:SECTION|PART|ANNEXURE|SCHEDULE|CHAPTER|ARTICLE)\s+(?:\d+|[IVX]+|[A-Z])\b.{0,60}"
    r"|\d+(?:\.\d+)*[.)]?\s+[A-Z][A-Za-z ,&/()-]{2,60}"
    r"|(?:Policy Schedule|Coverage|Benefits?(?: at a glance)?|Exclusions?|Waiting Periods?|Definitions?|"
    r"Claims?(?: Procedure| Process)?|How to Claim|Conditions?|Grievances?|Diagnosis|Procedure|Bill details|"
    r"Final Bill|Discharge Summary|Advice|Course)\b.{0,40})\s*:?$",
    re.IGNORECASE)
MIN_SECTION_CHARS = 300  # a heading starts a new chunk only once the current one has some body


_NUMBERED_RE = re.compile(r"^\d+(?:\.\d+)*[.)]?\s+(.*)$")


def _is_heading(line):
    if len(line) >= 80 or "|" in line or not _HEADING_RE.match(line):
        return False
    numbered = _NUMBERED_RE.match(line)  # "4.2 Waiting periods" yes; "7. Spectacles, lenses and aids" (a list item) no
    return not numbered or ("," not in numbered[1] and len(numbered[1].split()) <= 6)


def build_chunks(page_texts):
    """Page texts -> chunks of at most CHUNK_MAX_CHARS: [{section, page, text}].
    Chunks are cut at section headings (once they have some body) or when full. Heading lines stay
    IN the text, so a chunk under 'EXCLUSIONS' still contains the word for keyword search; `section`
    is the heading the chunk falls under, carried over to the next page."""
    chunks = []
    section = None
    for page_no, text in enumerate(page_texts, start=1):
        buf, size, label = [], 0, section

        def flush():
            nonlocal buf, size
            body = "\n".join(buf).strip()
            while body:
                piece, body = body[: config.CHUNK_MAX_CHARS], body[config.CHUNK_MAX_CHARS:]
                chunks.append({"section": label or "Page %d" % page_no, "page": page_no, "text": mask_aadhaar(piece)})
            buf, size = [], 0

        for line in text.splitlines():
            s = line.strip()
            if not s:
                continue
            if _is_heading(s):
                section = s.rstrip(":")
                if size >= MIN_SECTION_CHARS:
                    flush()
                if not buf:
                    label = section
            if buf and size + len(s) > config.CHUNK_MAX_CHARS:
                flush()
                label = section
            buf.append(s)
            size += len(s) + 1
        flush()
    return chunks


# =====================================================================
# Evidence check: per-field confidence from the source text
# =====================================================================
_SKIP_CONFIDENCE = {"document_type", "policy_type", "needs_review", "exclusions", "insured_members"}


def _norm(s):
    return re.sub(r"[^a-z0-9]", "", str(s).lower())


_NUM_RUN = re.compile(r"\d(?:[\d,./ -]*\d)?")


def _digit_tokens(text):
    """Whole numbers in a text row with separators removed: 'Rs.5,00,000/-' -> {'500000'}."""
    return {re.sub(r"\D", "", m) for m in _NUM_RUN.findall(text)}


def _value_confidence(value, rows, row_norms, full, hit=None):
    """Returns (confidence, note). If hit is a list, the text row the value was found in is appended."""
    nv = _norm(value)
    if not nv:
        return None, None
    if nv.isdigit():  # numbers must match a WHOLE number in the text, not a fragment of one
        best = None
        for row in rows:
            if nv in _digit_tokens(" ".join(t for t, _ in row)):
                inside = [s for t, s in row if nv in re.sub(r"\D", "", t)]
                c = min(inside) if inside else sum(s for _, s in row) / len(row)
                if best is None or c > best:
                    best = c
                    if hit is not None:
                        hit[:] = [" ".join(t for t, _ in row)]
        if best is not None:
            return best, None
        return config.NOT_FOUND_CONFIDENCE, "value not found in the source text (possible misread or invented)"
    best = None
    for row, rn in zip(rows, row_norms):
        if nv in rn:  # value sits inside one text row
            inside = [s for t, s in row if _norm(t) and (_norm(t) in nv or nv in _norm(t))]
            c = min(inside) if inside else sum(s for _, s in row) / len(row)
            if best is None or c > best:
                best = c
                if hit is not None:
                    hit[:] = [" ".join(t for t, _ in row)]
    if best is not None:
        return best, None
    if nv in full:  # value spans several rows
        parts = [min(s for _, s in r) for r, rn in zip(rows, row_norms) if rn and rn in nv]
        return (min(parts) if parts else config.CONFIDENCE_THRESHOLD), None
    return config.NOT_FOUND_CONFIDENCE, "value not found in the source text (possible misread or invented)"


def field_confidence(rec, pages, evidence=None):
    """{field: confidence 0..1} and {field: reason} for values that could not be found.
    If evidence is a dict it is filled with {field: {found, matched_row}} (for the run log)."""
    rows = [r for p in pages for r in p["rows"] if r]
    row_norms = [_norm(" ".join(t for t, _ in r)) for r in rows]
    full = "".join(row_norms)
    conf, notes = {}, {}
    for field, value in rec.items():
        if field in _SKIP_CONFIDENCE or value in (None, ""):
            continue
        hit = []
        c, note = _value_confidence(value, rows, row_norms, full, hit)
        if c is not None:
            conf[field] = round(c, 3)
        if note:
            notes[field] = note
        if evidence is not None:
            evidence[field] = {"found": note is None, "matched_row": hit[0] if hit else None}
    member_scores = []
    for m in rec.get("insured_members", []):
        if m.get("name"):
            c, note = _value_confidence(m["name"], rows, row_norms, full)
            if c is not None:
                member_scores.append(c)
                if note:
                    notes["insured_members"] = "a member name was not found in the source text"
    if member_scores:
        conf["insured_members"] = round(min(member_scores), 3)
    return conf, notes


# =====================================================================
# Main entry points
# =====================================================================
def _file_hash(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def _config_fingerprint():
    """Anything that changes what the pipeline would answer. Part of the cache key, so editing a
    model ID, the prompt or a threshold never serves a stale cached extraction."""
    parts = [config.SCHEMA_VERSION, config.TEXT_MODEL, config.TEXT_MODEL_FALLBACK, config.VISION_MODEL,
             config.VISION_CROSSCHECK, config.OCR_ENGINES, config.CONFIDENCE_THRESHOLD,
             config.NOT_FOUND_CONFIDENCE, config.MIN_TEXT_CHARS, config.KEY_PAGES, config.SYSTEM_PROMPT]
    return hashlib.sha256(json.dumps(parts, default=str).encode()).hexdigest()


def _collect_pages(paths):
    """Read every file. Returns (text_pages, vision_images, warnings).
    text_pages come from pdfplumber or OCR; vision_images are pages no OCR engine could read."""
    text_pages, vision_images, warnings = [], [], []
    ocr_engines, ocr_pages, ocr_scores = set(), 0, []
    for fi, path in enumerate(paths, start=1):
        kind = detect_type(path)
        runlog.note("file", f"{path.name}: {kind.upper()}, {path.stat().st_size} bytes, sha256 {_file_hash(path)[:10]}")
        images = None
        if kind == "pdf":
            pdf_pages = read_pdf_pages(path)
            per_page = [len(t.strip()) for t in pdf_pages]
            chars = sum(per_page)
            has_text = chars >= config.MIN_TEXT_CHARS
            log.info("pdf    %s | %d page(s), %d chars of text layer -> %s", path.name, len(pdf_pages), chars,
                     "using pdfplumber text" if has_text else "scanned: rendering pages for OCR")
            runlog.note("pdfplumber", f"{len(pdf_pages)} page(s), text chars per page {per_page}, pages with tables "
                        f"{sum(1 for t in pdf_pages if ' | ' in t)} -> "
                        + ("text layer found: used as-is, OCR not needed" if has_text
                           else "no usable text layer: treated as scanned, pages will be rendered and OCR'd"))
            runlog.method("pdfplumber", used=True, pages=len(pdf_pages), chars=chars,
                          result="text layer used" if has_text else "no text layer (scanned)")
            runlog.text(f"pdfplumber_text_{fi}.txt", "\n\n".join(
                f"--- page {i} ---\n{t}" for i, t in enumerate(pdf_pages, 1)))
            if has_text:
                for text in pdf_pages:
                    rows = [[(ln, 1.0)] for ln in text.splitlines() if ln.strip()]
                    text_pages.append({"text": text, "rows": rows, "engine": "pdf_text", "file": path.name})
                continue
            images = render_pdf_pages(path, config.MAX_OCR_PAGES)  # scanned PDF
            runlog.note("render", f"{len(images)} page image(s) rendered at {config.RENDER_DPI} dpi")
        else:
            from PIL import Image
            images = [preprocess_image(Image.open(path))]
            log.info("image  %s | preprocessed to a %d byte JPEG", path.name, len(images[0]))
            runlog.note("image", f"{path.name}: auto-rotated, resized to <= {config.MAX_IMAGE_SIDE}px, JPEG {len(images[0])} bytes")
        for n, jpeg in enumerate(images, start=1):
            t0 = time.time()
            page = ocr_image(jpeg)
            if page:
                page["file"] = path.name
                page["jpeg"] = jpeg
                text_pages.append(page)
                scores = [s for r in page["rows"] for _, s in r]
                ocr_engines.add(page["engine"])
                ocr_pages += 1
                ocr_scores += scores
                runlog.note("ocr", f"{path.name} page {n}: engine={page['engine']}, {len(page['rows'])} rows, "
                            f"{len(page['text'])} chars, mean confidence {sum(scores) / max(1, len(scores)):.3f} "
                            f"({time.time() - t0:.1f}s)")
                runlog.text(f"ocr_{fi}_{n}.txt", "\n".join(
                    f"{sum(s for _, s in r) / len(r):.2f} | " + " ".join(t for t, _ in r) for r in page["rows"]))
            else:
                vision_images.append({"jpeg": jpeg, "file": path.name})
                warnings.append(f"{path.name} page {n}: no OCR engine could read it")
                runlog.note("ocr", f"{path.name} page {n}: NO engine could read it -> vision model will be used")
    if ocr_pages:
        runlog.method("ocr", used=True, engines=sorted(ocr_engines), pages=ocr_pages,
                      mean_confidence=round(sum(ocr_scores) / max(1, len(ocr_scores)), 3))
    return text_pages, vision_images, warnings


def _build_methods(cache_state, source):
    """Plain table of what ran and what did not (and why). Shown in the UI and written to summary.json."""
    run = runlog.current()
    facts = run.methods if run else {}
    groq = run.groq if run else []
    hit = cache_state == "hit"
    out = {"cache": {"ran": hit, "detail": {
        "hit": "HIT: a saved result for this exact file was returned. Nothing below was run this time.",
        "miss": "miss: no saved result, full pipeline ran",
        "bypassed": "bypassed: fresh read requested, full pipeline ran"}.get(cache_state, cache_state)}}

    pdf = facts.get("pdfplumber")
    out["pdfplumber"] = {"ran": bool(pdf), "detail": (
        f"{pdf['pages']} page(s), {pdf['chars']} chars of text: {pdf['result']}" if pdf
        else "not run: " + ("served from cache" if hit else "no PDF in this upload"))}

    ocr = facts.get("ocr")
    if ocr:
        detail = f"engine {', '.join(ocr['engines'])}, {ocr['pages']} page(s), mean confidence {ocr['mean_confidence']}"
    elif hit:
        detail = "not run: served from cache"
    elif pdf and pdf["result"] == "text layer used":
        detail = "not run: the PDF has a text layer, so there was nothing to OCR"
    else:
        detail = "not run: no scanned page or photo was read by OCR"
    out["ocr"] = {"ran": bool(ocr), "detail": detail}

    def summarize(calls):
        tokens = sum((c.get("usage") or {}).get("total_tokens") or 0 for c in calls)
        models = sorted({c["model"] for c in calls})
        bad = [c for c in calls if c["result"] != "ok"]
        return (f"{len(calls)} call(s) to {', '.join(models)}" + (f", {tokens} tokens" if tokens else "")
                + (f", {len(bad)} failed attempt(s)" if bad else ""))

    text_calls = [c for c in groq if c["purpose"].startswith("text")]
    out["groq_text"] = {"ran": bool(text_calls), "detail": (
        summarize(text_calls) + ": structured the document text into fields" if text_calls
        else "not called: " + ("served from cache" if hit else "text-only request (medical report)"
                               if facts.get("_text_only") else "no readable text to send"))}

    vis_calls = [c for c in groq if c["purpose"].startswith("vision")]
    if vis_calls:
        purposes = sorted({c["purpose"].replace("vision_", "") for c in vis_calls})
        vdetail = summarize(vis_calls) + f" ({' / '.join(purposes)})"
    elif hit:
        vdetail = "not called: served from cache"
    else:
        vdetail = "not called: " + facts.get("_vision_skip", "not needed")
    out["groq_vision"] = {"ran": bool(vis_calls), "detail": vdetail}

    out["validation"] = {"ran": not hit, "detail": "plain code (evidence check, phone/date/amount rules): no AI involved"}
    return out


# Words that mark the page with this customer's details (policy schedule / certificate).
_SCHEDULE_WORDS = re.compile(
    r"policy schedule|schedule of (?:benefits|insurance)|policy (?:no|number)|certificate of insurance|card no|"
    r"policyholder|life assured|insured (?:person|members?)|sum (?:insured|assured)|commencement|policy period|"
    r"maturity date|premium|nominee|date of birth|member id|plan name|product name|valid till", re.IGNORECASE)


def select_key_pages(text_pages):
    """Up to KEY_PAGES pages per file for field extraction, in page order: the first page, plus the
    pages with the most schedule words. Long policies often open with a welcome letter and keep
    the schedule on page 5 or 6, which a 'first 3 pages' rule never sends to the model."""
    by_file = {}
    for i, pg in enumerate(text_pages):
        by_file.setdefault(pg["file"], []).append(i)
    keep = set()
    for idx in by_file.values():
        keep.add(idx[0])
        ranked = sorted(idx[1:], key=lambda i: (-len(set(m.lower() for m in _SCHEDULE_WORDS.findall(text_pages[i]["text"]))), i))
        keep.update(ranked[: config.KEY_PAGES - 1])
    return [text_pages[i] for i in sorted(keep)]


def _transcribe(vision_images, warnings):
    """Text pages for the images no OCR engine could read (vision model). [] if that fails too."""
    if not vision_images:
        return []
    jpegs = [v["jpeg"] for v in vision_images[: config.MAX_TRANSCRIBE_PAGES]]
    if len(vision_images) > len(jpegs):
        warnings.append(f"only the first {len(jpegs)} unreadable pages were transcribed")
    try:
        texts = transcribe_images(jpegs)
    except Exception as e:  # never fail the upload for this: the API has its own fallback reader
        warnings.append(f"vision transcription failed ({type(e).__name__})")
        runlog.note("transcribe", f"failed: {e}")
        return []
    runlog.note("transcribe", f"{len(texts)} page(s) transcribed by the vision model, chars {[len(t) for t in texts]}")
    pages = []
    for v, text in zip(vision_images, texts):
        if len(text.strip()) >= config.MIN_OCR_CHARS:
            rows = [[(ln, config.VISION_TEXT_CONFIDENCE)] for ln in text.splitlines() if ln.strip()]
            pages.append({"text": text, "rows": rows, "engine": "vision_transcript", "file": v["file"]})
    return pages


def _extract_text_only(paths):
    """mode=text (medical reports): page text and chunks only. No field extraction, no cache."""
    run = runlog.current()
    runlog.note("mode", "text only: no policy field extraction")
    if run:
        run.methods["_text_only"] = True
    text_pages, vision_images, warnings = _collect_pages(paths)
    n_pages = len(text_pages) + len(vision_images)
    pages = text_pages + _transcribe(vision_images, warnings)
    if not pages:
        raise ExtractionError("no readable text in the document")
    source = "+".join(sorted({pg["engine"] for pg in pages}))
    log.info("done   text only, source=%s pages=%d", source, n_pages)
    return {
        "schema_version": config.SCHEMA_VERSION,
        "mode": "text",
        "cached": False,
        "run_id": run.id,
        "source": source,
        "pages": n_pages,
        "warnings": warnings,
        "full_text_chunks": build_chunks([pg["text"] for pg in pages]),
        "methods": _build_methods("bypassed", source),
    }


def _extract(paths, use_cache):
    run = runlog.current()
    digest = hashlib.sha256(
        ("".join(sorted(_file_hash(p) for p in paths)) + _config_fingerprint()).encode()).hexdigest()
    cache_file = config.CACHE_DIR / f"{digest}.json"
    runlog.note("config", f"text={config.TEXT_MODEL} fallback={config.TEXT_MODEL_FALLBACK} vision={config.VISION_MODEL} "
                f"ocr={config.OCR_ENGINES} crosscheck={config.VISION_CROSSCHECK} config_fingerprint={_config_fingerprint()[:10]}")
    runlog.note("cache", f"key {digest[:10]}, " + ("lookup allowed" if use_cache else "bypassed by request"))
    log.info("start  %d file(s), cache %s", len(paths), "allowed" if use_cache else "bypassed")
    cache_state = "miss" if use_cache else "bypassed"
    if use_cache and cache_file.exists():
        cached = json.loads(cache_file.read_text(encoding="utf-8"))
        if cached.get("schema_version") == config.SCHEMA_VERSION:
            log.info("cache  HIT: saved result returned, OCR and AI models were NOT run")
            runlog.note("cache", f"HIT: returning the result saved earlier by run {cached.get('run_id')}. "
                        "pdfplumber, OCR and Groq were NOT run.")
            cached["cached"] = True  # served from disk: OCR and the AI models were NOT run this time
            cached["cached_from_run"] = cached.get("run_id")
            cached["run_id"] = run.id
            cached["methods"] = _build_methods("hit", cached.get("source"))
            return cached

    text_pages, vision_images, warnings = _collect_pages(paths)
    n_pages = len(text_pages) + len(vision_images)
    transcripts = _transcribe(vision_images, warnings)

    if text_pages and transcripts:
        # Mixed upload (e.g. a card photo + a PDF): the transcribed pages join the text pages,
        # so the card's number is not silently dropped. LLM transcription has no OCR confidence:
        # its values get VISION_TEXT_CONFIDENCE (below the review threshold) and are flagged.
        text_pages = text_pages + transcripts
    if text_pages:
        # key fields: KEY_PAGES pages of each file (the first page + the pages that look most like a
        # policy schedule); the rest is kept for chunks only
        key_pages = select_key_pages(text_pages)
        text = "\n\n".join(f"--- page {i} ---\n{pg['text']}" for i, pg in enumerate(key_pages, 1))
        runlog.note("prompt", f"sending {len(text)} chars from {len(key_pages)} page(s) "
                    f"({len(text_pages) - len(key_pages)} later page(s) kept only for chunks) to the text model")
        raw, llm = extract_from_text(text)
        evidence_pages = key_pages
        source = "+".join(sorted({pg["engine"] for pg in text_pages}))
        engines = sorted({pg["engine"] for pg in text_pages})
        chunk_texts = [pg["text"] for pg in text_pages]
    elif vision_images:
        runlog.note("prompt", "no OCR text available: sending the page image(s) to the vision model instead")
        try:
            raw, llm = extract_from_images([v["jpeg"] for v in vision_images[: config.KEY_PAGES]])
        except Exception as e:
            raise ExtractionError(
                "No OCR engine could read the document and the vision model failed "
                f"({type(e).__name__}). Install rapidocr-onnxruntime or Tesseract."
            ) from e
        evidence_pages, source, engines = [], "vision", []
        chunk_texts = [pg["text"] for pg in transcripts]  # empty if transcription failed: the API reads it itself
    else:
        raise ExtractionError("no readable pages")

    shaped = normalise_shape(mask_deep(raw))
    evidence = {}
    conf, evidence_notes = field_confidence(shaped, evidence_pages, evidence) if evidence_pages else ({}, {})
    record, notes = validate_extraction(raw, confidence=conf, evidence_notes=evidence_notes)
    runlog.note("evidence", f"{sum(1 for e in evidence.values() if e['found'])} of {len(evidence)} extracted values "
                "were found verbatim in the source text; "
                f"not found: {[f for f, e in evidence.items() if not e['found']]}")
    runlog.note("validate", f"plain-code rules done, needs_review={record['needs_review']}")

    cross = {"model": None, "disagreements": {}}
    jpegs = [pg["jpeg"] for pg in evidence_pages if "jpeg" in pg]
    skip = None
    if not config.VISION_CROSSCHECK:
        skip = "cross-check is switched off in config (VISION_CROSSCHECK)"
    elif not jpegs:
        skip = "no page images: this was read from a PDF text layer, which is exact, so no second read is needed"
    if skip:
        if run:
            run.methods["_vision_skip"] = skip
        runlog.note("crosscheck", "skipped: " + skip)
    else:
        try:
            other, cross["model"] = extract_from_images(jpegs, "vision_crosscheck")
            cross["disagreements"] = cross_check(record, other)
            runlog.note("crosscheck", f"vision model compared: disagreements on {list(cross['disagreements']) or 'none'}")
        except Exception as e:  # preview model may be gone: never fail the extraction for this
            warnings.append(f"vision cross-check skipped ({e})")
            runlog.note("crosscheck", f"failed, extraction continues without it: {e}")
        for field, reason in cross["disagreements"].items():
            if field not in record["needs_review"]:
                record["needs_review"].append(field)
            notes[field] = f"{notes[field]}; {reason}" if field in notes else reason
            conf[field] = min(conf.get(field, 1.0), 0.5)

    present = [k for k, v in record.items()
               if k in config.SCHEMA_TEMPLATE and k != "needs_review" and v not in (None, [], "")]
    if run:
        for field in present:
            entry = {"confidence": conf.get(field), "found_in_source": evidence.get(field, {}).get("found"),
                     "needs_review": field in record["needs_review"], "note": notes.get(field)}
            if config.RUN_LOG_CONTENT:
                entry["value"] = record[field]
                entry["matched_source_row"] = evidence.get(field, {}).get("matched_row")
            run.fields[field] = entry
    record.update({
        "schema_version": config.SCHEMA_VERSION,
        "cached": False,
        "run_id": run.id,
        "source": source,
        "confidence": conf,
        "field_provenance": {  # SRS FR-POL-6
            k: {"source": "ocr", "engine": source, "confidence": conf.get(k)} for k in present
        },
        "model_versions": {"ocr": engines, "llm": llm, "vision_crosscheck": cross["model"]},
        "cross_check": cross["disagreements"],
        "pages": n_pages,
        "warnings": warnings,
        "validation_notes": notes,
        "full_text_chunks": build_chunks(chunk_texts),
    })
    record["methods"] = _build_methods(cache_state, source)

    log.info("done   source=%s pages=%d needs_review=%s", source, record["pages"], record["needs_review"])
    if use_cache:
        config.CACHE_DIR.mkdir(exist_ok=True)
        cache_file.write_text(json.dumps(record, ensure_ascii=False), encoding="utf-8")
    return record


def extract_documents(paths, use_cache=True, mode="policy"):
    """Merge one or more files (PDFs / photos of the SAME policy) into one extraction.
    mode="text" (medical reports): only the text chunks, no policy fields.
    Every call writes a run folder (runs/<run_id>/): see runlog.py."""
    paths = [Path(p) for p in paths]
    if not paths:
        raise ExtractionError("no files given")
    run = runlog.start()
    try:
        record = _extract_text_only(paths) if mode == "text" else _extract(paths, use_cache)
    except Exception as e:
        runlog.finish(run, None, _build_methods("miss", None), error=f"{type(e).__name__}: {e}")
        raise
    runlog.finish(run, record, record["methods"])
    return record


def extract_document(path, use_cache=True):
    """Single-file convenience wrapper."""
    return extract_documents([path], use_cache=use_cache)


def main():
    ap = argparse.ArgumentParser(description="Extract fields from insurance policy PDFs/photos")
    ap.add_argument("files", nargs="+", help="one or more files of the same policy")
    ap.add_argument("--no-cache", action="store_true")
    ap.add_argument("--no-chunks", action="store_true", help="omit full_text_chunks from the output")
    args = ap.parse_args()
    try:
        result = extract_documents(args.files, use_cache=not args.no_cache)
    except ExtractionError as e:
        print(f"error: {e}", file=sys.stderr)
        sys.exit(1)
    if args.no_chunks:
        result = {k: v for k, v in result.items() if k != "full_text_chunks"}
    print(json.dumps(result, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
