"""Flow tests. The Groq calls are mocked; documents are synthetic. One test runs the REAL OCR engine."""
import json

import fitz
import pytest
from PIL import Image, ImageDraw, ImageFont

import config
import extract

GOOD = {"document_type": "private_policy", "insurer_or_scheme": "Demo Insurer",
        "policy_or_card_number": "DEMO-001", "phone": "9876543210",
        "sum_insured": "500000", "policy_start": "01/01/2099", "policy_end": "31/12/2099"}

POLICY_TEXT = ("POLICY SCHEDULE\nInsurer: Demo Insurer\nPolicy No: DEMO-001\nMobile: 9876543210\n"
               "Sum Insured: 500000\nPolicy Period: 01/01/2099 to 31/12/2099\n"
               "EXCLUSIONS\nCosmetic surgery is not covered.\n")


@pytest.fixture(autouse=True)
def isolate(monkeypatch, tmp_path):
    monkeypatch.setattr(config, "CACHE_DIR", tmp_path / "cache")
    monkeypatch.setattr(config, "RUNS_DIR", tmp_path / "runs")
    monkeypatch.setattr(config, "VISION_CROSSCHECK", False)  # enabled explicitly in its own tests


def say(monkeypatch, payload=GOOD, calls=None):
    def fake(model, msgs):
        if calls is not None:
            calls.append((model, msgs))
        return json.dumps(payload)
    monkeypatch.setattr(extract, "_chat", fake)


def make_text_pdf(path, text=POLICY_TEXT):
    doc = fitz.open()
    doc.new_page().insert_textbox(fitz.Rect(40, 40, 550, 800), text, fontsize=11)
    doc.save(path)


def make_image(path, lines=("DEMO POLICY",)):
    img = Image.new("RGB", (1400, 900), "white")
    d = ImageDraw.Draw(img)
    font = ImageFont.load_default(size=34)
    for i, line in enumerate(lines):
        d.text((60, 60 + i * 60), line, fill="black", font=font)
    img.save(path, "JPEG")


def fake_ocr(text, score=0.97):
    """Stand-in for ocr_image: one row per line, constant confidence."""
    rows = [[(ln, score)] for ln in text.splitlines() if ln.strip()]
    return lambda jpeg: {"text": text, "rows": rows, "engine": "rapidocr"}


# ---------- text PDF (pdfplumber) ----------
def test_text_pdf_uses_pdfplumber_and_text_model(tmp_path, monkeypatch):
    pdf = tmp_path / "p.pdf"
    make_text_pdf(pdf)
    calls = []
    say(monkeypatch, calls=calls)
    r = extract.extract_document(pdf)
    assert r["source"] == "pdf_text" and [m for m, _ in calls] == [config.TEXT_MODEL]
    assert r["policy_or_card_number"] == "DEMO-001" and r["policy_start"] == "2099-01-01"
    assert r["schema_version"] == config.SCHEMA_VERSION
    assert r["needs_review"] == []
    assert r["confidence"]["policy_or_card_number"] == 1.0
    assert r["field_provenance"]["phone"] == {"source": "ocr", "engine": "pdf_text", "confidence": 1.0}
    assert r["model_versions"] == {"ocr": ["pdf_text"], "llm": config.TEXT_MODEL, "vision_crosscheck": None}
    # headings stay in the chunk text, so "exclusions" can be found by keyword search
    assert any("EXCLUSIONS\nCosmetic surgery" in c["text"] for c in r["full_text_chunks"])


# ---------- PDF text and chunks ----------
def test_tables_are_read_once_in_reading_order(tmp_path):
    pdf = tmp_path / "t.pdf"
    doc = fitz.open()
    doc.new_page().insert_htmlbox(fitz.Rect(40, 40, 550, 800),
        "<p>Room rent rules below.</p><table><tr><td>Room rent</td><td>1% of sum insured</td></tr>"
        "<tr><td>ICU</td><td>2% of sum insured</td></tr></table><p>Claims: call the TPA.</p>",
        css="table { border-collapse: collapse; } td { border: 1px solid black; padding: 3px; }")
    doc.save(pdf)
    [text] = extract.read_pdf_pages(pdf)
    assert text.count("ICU") == 1                       # not once in the text layer and again as a table
    assert "Room rent | 1% of sum insured" in text      # columns of a row stay together
    assert text.index("Room rent rules") < text.index("ICU | 2%") < text.index("Claims: call")


def test_chunks_keep_headings_and_ignore_capitalised_names():
    page = ("Policyholder: RAMESH KUMAR DEMO\nEAST GODAVARI\n" + "Schedule line.\n" * 30 +
            "SECTION 5. EXCLUSIONS\nCosmetic surgery\nDental treatment\n")
    chunks = extract.build_chunks([page, "War and nuclear perils\n"])
    assert not any(c["section"] in ("RAMESH KUMAR DEMO", "EAST GODAVARI") for c in chunks)
    excl = [c for c in chunks if c["section"] == "SECTION 5. EXCLUSIONS"]
    assert excl[0]["text"].startswith("SECTION 5. EXCLUSIONS\nCosmetic surgery")
    assert excl[1]["page"] == 2                          # the section carries over to the next page
    assert all(len(c["text"]) <= config.CHUNK_MAX_CHARS for c in chunks)


def test_text_mode_returns_chunks_without_field_extraction(tmp_path, monkeypatch):
    pdf = tmp_path / "report.pdf"
    make_text_pdf(pdf, "DISCHARGE SUMMARY\nPatient: Priya Demo, 24/F. Admitted 12/10/2026.\n"
                       "Diagnosis: Dengue fever with thrombocytopenia\nTotal bill Rs 59,500\n")
    calls = []
    say(monkeypatch, calls=calls)
    r = extract.extract_documents([pdf], use_cache=False, mode="text")
    assert calls == [] and r["mode"] == "text" and r["source"] == "pdf_text"
    assert "Dengue fever" in r["full_text_chunks"][0]["text"] and "policy_or_card_number" not in r


def test_invented_value_is_flagged(tmp_path, monkeypatch):
    pdf = tmp_path / "p.pdf"
    make_text_pdf(pdf)
    say(monkeypatch, {**GOOD, "plan_name": "Platinum Plus"})  # not in the document
    r = extract.extract_document(pdf)
    assert r["confidence"]["plan_name"] == config.NOT_FOUND_CONFIDENCE
    assert "plan_name" in r["needs_review"] and "not found" in r["validation_notes"]["plan_name"]


def test_result_is_cached_by_file_hash(tmp_path, monkeypatch):
    pdf = tmp_path / "p.pdf"
    make_text_pdf(pdf)
    n = []
    say(monkeypatch, calls=n)
    extract.extract_document(pdf)
    extract.extract_document(pdf)
    assert len(n) == 1


def test_invalid_json_twice_falls_back_to_second_model(tmp_path, monkeypatch):
    pdf = tmp_path / "p.pdf"
    make_text_pdf(pdf)
    calls = []

    def fake(model, msgs):
        calls.append(model)
        return "not json" if model == config.TEXT_MODEL else json.dumps(GOOD)

    monkeypatch.setattr(extract, "_chat", fake)
    r = extract.extract_document(pdf)
    assert calls == [config.TEXT_MODEL, config.TEXT_MODEL, config.TEXT_MODEL_FALLBACK]
    assert r["model_versions"]["llm"] == config.TEXT_MODEL_FALLBACK


# ---------- photos and scans: OCR model, then chat model ----------
def test_photo_goes_through_ocr_then_text_model(tmp_path, monkeypatch):
    img = tmp_path / "p.jpg"
    make_image(img)
    calls = []
    say(monkeypatch, calls=calls)
    monkeypatch.setattr(extract, "ocr_image", fake_ocr(POLICY_TEXT, 0.97))
    r = extract.extract_document(img)
    assert r["source"] == "rapidocr" and [m for m, _ in calls] == [config.TEXT_MODEL]
    assert "Policy No: DEMO-001" in calls[0][1][1]["content"]  # the model saw the OCR text
    assert r["confidence"]["policy_or_card_number"] == 0.97 and r["needs_review"] == []


def test_low_ocr_confidence_flags_the_field(tmp_path, monkeypatch):
    img = tmp_path / "p.jpg"
    make_image(img)
    say(monkeypatch)
    monkeypatch.setattr(extract, "ocr_image", fake_ocr(POLICY_TEXT, 0.55))
    r = extract.extract_document(img)
    assert "policy_or_card_number" in r["needs_review"]
    assert "0.55" in r["validation_notes"]["policy_or_card_number"]


def test_ocr_drops_spaces_but_value_is_still_found(tmp_path, monkeypatch):
    img = tmp_path / "p.jpg"
    make_image(img)
    say(monkeypatch, {**GOOD, "policyholder_name": "Ramesh Kumar"})
    monkeypatch.setattr(extract, "ocr_image", fake_ocr(POLICY_TEXT + "Policyholder:RameshKumar\n"))
    r = extract.extract_document(img)
    assert r["confidence"]["policyholder_name"] == 0.97


def test_scanned_pdf_is_rendered_and_ocrd(tmp_path, monkeypatch):
    import io
    pdf = tmp_path / "scan.pdf"
    buf = io.BytesIO()
    Image.new("RGB", (600, 800), "white").save(buf, "PNG")
    doc = fitz.open()
    page = doc.new_page()
    page.insert_image(page.rect, stream=buf.getvalue())  # image only, no text layer
    doc.save(pdf)
    say(monkeypatch)
    monkeypatch.setattr(extract, "ocr_image", fake_ocr(POLICY_TEXT))
    r = extract.extract_document(pdf)
    assert r["source"] == "rapidocr" and r["full_text_chunks"]


def test_several_photos_are_merged_into_one_extraction(tmp_path, monkeypatch):
    a, b = tmp_path / "a.jpg", tmp_path / "b.jpg"
    make_image(a, ("PAGE ONE",))
    make_image(b, ("PAGE TWO",))
    texts = iter(["Insurer: Demo Insurer\nPolicy No: DEMO-001\n", "Mobile: 9876543210\nSum Insured: 500000\n"])

    def ocr(jpeg):
        t = next(texts)
        return {"text": t, "rows": [[(ln, 0.95)] for ln in t.splitlines()], "engine": "rapidocr"}

    calls = []
    say(monkeypatch, {"document_type": "private_policy", "insurer_or_scheme": "Demo Insurer",
                      "policy_or_card_number": "DEMO-001", "phone": "9876543210",
                      "sum_insured": "500000"}, calls=calls)
    monkeypatch.setattr(extract, "ocr_image", ocr)
    r = extract.extract_documents([a, b])
    assert len(calls) == 1 and r["pages"] == 2           # ONE chat call for both photos
    body = calls[0][1][1]["content"]
    assert "Policy No: DEMO-001" in body and "Mobile: 9876543210" in body
    assert r["needs_review"] == []                        # facts from both pages were found


def test_no_ocr_engine_falls_back_to_vision_model(tmp_path, monkeypatch):
    img = tmp_path / "p.jpg"
    make_image(img)
    seen = {}

    def fake(model, msgs):
        seen["model"], seen["msgs"] = model, msgs
        return json.dumps(GOOD)

    monkeypatch.setattr(extract, "_chat", fake)
    monkeypatch.setattr(extract, "ocr_image", lambda jpeg: None)
    r = extract.extract_document(img)
    assert r["source"] == "vision" and seen["model"] == config.VISION_MODEL
    assert seen["msgs"][1]["content"][1]["image_url"]["url"].startswith("data:image/jpeg;base64,")
    assert r["confidence"] == {} and r["warnings"]       # no OCR evidence, and it says so


def vision_voice(monkeypatch, transcript, fields=GOOD, calls=None):
    """Vision model: transcription requests get `transcript`, everything else `fields`."""
    def fake(model, msgs):
        kind = "transcribe" if "Transcribe ALL text" in msgs[0]["content"] else "fields"
        if calls is not None:
            calls.append((model, kind))
        return json.dumps({"text": transcript} if kind == "transcribe" else fields)
    monkeypatch.setattr(extract, "_chat", fake)


def test_unreadable_photo_is_transcribed_for_the_chat(tmp_path, monkeypatch):
    img = tmp_path / "p.jpg"
    make_image(img)
    calls = []
    vision_voice(monkeypatch, "Final bill\nICU charges | 15,000\nTOTAL | Rs. 59,500", calls=calls)
    monkeypatch.setattr(extract, "ocr_image", lambda jpeg: None)
    r = extract.extract_document(img)
    assert {k for _, k in calls} == {"fields", "transcribe"} and all(m == config.VISION_MODEL for m, _ in calls)
    assert "TOTAL | Rs. 59,500" in r["full_text_chunks"][0]["text"]
    t = extract.extract_documents([img], use_cache=False, mode="text")
    assert t["source"] == "vision_transcript" and "ICU charges" in t["full_text_chunks"][0]["text"]


def test_photo_next_to_a_pdf_is_not_dropped(tmp_path, monkeypatch):
    pdf, img = tmp_path / "benefits.pdf", tmp_path / "card.jpg"
    make_text_pdf(pdf, "SCHEME BENEFITS\nCover Rs 5,00,000 per family per year, cashless at empanelled "
                       "hospitals.\nPre-existing diseases are covered from day one.\n")
    make_image(img)
    vision_voice(monkeypatch, "Card No. ARS-AP-2025-004417\nHead of family: Gangamma Demo",
                 fields={**GOOD, "policy_or_card_number": "ARS-AP-2025-004417"})
    monkeypatch.setattr(extract, "ocr_image", lambda jpeg: None)
    r = extract.extract_documents([pdf, img], use_cache=False)
    assert r["pages"] == 2 and r["policy_or_card_number"] == "ARS-AP-2025-004417"
    assert r["confidence"]["policy_or_card_number"] == config.VISION_TEXT_CONFIDENCE   # LLM-read: staff check it
    assert "policy_or_card_number" in r["needs_review"]
    assert any("ARS-AP-2025-004417" in c["text"] for c in r["full_text_chunks"])


def test_no_ocr_and_vision_failure_is_a_clear_error(tmp_path, monkeypatch):
    img = tmp_path / "p.jpg"
    make_image(img)
    import groq

    def boom(model, msgs):
        raise groq.APIConnectionError(request=None)

    monkeypatch.setattr(extract, "_chat", boom)
    monkeypatch.setattr(extract, "ocr_image", lambda jpeg: None)
    with pytest.raises(extract.ExtractionError, match="No OCR engine"):
        extract.extract_document(img)


def test_real_ocr_engine_reads_a_synthetic_image(tmp_path, monkeypatch):
    pytest.importorskip("rapidocr_onnxruntime")
    img = tmp_path / "real.jpg"
    make_image(img, ("POLICY SCHEDULE", "Policy No: DEMO-001", "Mobile: 9876543210"))
    calls = []
    say(monkeypatch, calls=calls)
    r = extract.extract_document(img)                    # no OCR mock: real RapidOCR runs
    assert r["source"] == "rapidocr"
    assert "DEMO-001" in calls[0][1][1]["content"].replace(" ", "")
    assert r["confidence"]["policy_or_card_number"] > 0.8


def test_unsupported_file(tmp_path):
    f = tmp_path / "x.txt"
    f.write_text("hello")
    with pytest.raises(extract.ExtractionError):
        extract.extract_document(f)


# ---------- numbers must match whole numbers ----------
def test_number_fragment_is_not_accepted_as_found(tmp_path, monkeypatch):
    """OCR read 'Rs.5,00.000'; the model turned it into 500. 500 is only a FRAGMENT of 500000."""
    img = tmp_path / "p.jpg"
    make_image(img)
    say(monkeypatch, {**GOOD, "sum_insured": "500"})
    text = "Insurer: Demo Insurer\nPolicy No: DEMO-001\nMobile: 9876543210\nSum Insured: Rs.500000\n"
    monkeypatch.setattr(extract, "ocr_image", fake_ocr(text))
    r = extract.extract_document(img)
    assert r["confidence"]["sum_insured"] == config.NOT_FOUND_CONFIDENCE
    assert "sum_insured" in r["needs_review"]


def test_indian_grouped_amount_matches_plain_number(tmp_path, monkeypatch):
    img = tmp_path / "p.jpg"
    make_image(img)
    say(monkeypatch, {**GOOD, "sum_insured": "5,00,000"})
    text = "Insurer: Demo Insurer\nPolicy No: DEMO-001\nMobile: 9876543210\nSum Insured: Rs. 5,00,000/-\n"
    monkeypatch.setattr(extract, "ocr_image", fake_ocr(text))
    r = extract.extract_document(img)
    assert r["confidence"]["sum_insured"] == 0.97 and "sum_insured" not in r["needs_review"]


# ---------- vision cross-check ----------
def two_voice_chat(monkeypatch, ocr_side, vision_side, calls):
    def fake(model, msgs):
        calls.append(model)
        return json.dumps(vision_side if model == config.VISION_MODEL else ocr_side)
    monkeypatch.setattr(extract, "_chat", fake)


def test_crosscheck_flags_a_misread_that_ocr_confidence_cannot_see(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "VISION_CROSSCHECK", True)
    img = tmp_path / "p.jpg"
    make_image(img)
    calls = []
    # OCR dropped the '/' (and is 0.95 sure of it); the vision model read it right
    ocr_text = "Insurer: Demo Insurer\nPolicy No: DEMOHLT/2026/00125\nMobile: 9876543210\n"
    two_voice_chat(monkeypatch, {**GOOD, "policy_or_card_number": "DEMOHLT/2026/00125"},
                   {**GOOD, "policy_or_card_number": "DEMO/HLT/2026/00125"}, calls)
    monkeypatch.setattr(extract, "ocr_image", fake_ocr(ocr_text, 0.95))
    r = extract.extract_document(img)
    assert calls == [config.TEXT_MODEL, config.VISION_MODEL]
    assert "policy_or_card_number" in r["needs_review"]
    assert "DEMO/HLT/2026/00125" in r["validation_notes"]["policy_or_card_number"]
    assert r["confidence"]["policy_or_card_number"] <= 0.5
    assert list(r["cross_check"]) == ["policy_or_card_number"]


def test_crosscheck_agreement_flags_nothing(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "VISION_CROSSCHECK", True)
    img = tmp_path / "p.jpg"
    make_image(img)
    calls = []
    two_voice_chat(monkeypatch, GOOD, GOOD, calls)
    monkeypatch.setattr(extract, "ocr_image", fake_ocr(POLICY_TEXT))
    r = extract.extract_document(img)
    assert r["needs_review"] == [] and r["cross_check"] == {}
    assert r["model_versions"]["vision_crosscheck"] == config.VISION_MODEL


def test_crosscheck_failure_never_breaks_extraction(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "VISION_CROSSCHECK", True)
    img = tmp_path / "p.jpg"
    make_image(img)
    import groq

    def fake(model, msgs):
        if model == config.VISION_MODEL:
            raise groq.APIConnectionError(request=None)
        return json.dumps(GOOD)

    monkeypatch.setattr(extract, "_chat", fake)
    monkeypatch.setattr(extract, "ocr_image", fake_ocr(POLICY_TEXT))
    r = extract.extract_document(img)
    assert r["needs_review"] == [] and any("cross-check skipped" in w for w in r["warnings"])


def test_text_pdf_is_not_cross_checked(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "VISION_CROSSCHECK", True)
    pdf = tmp_path / "p.pdf"
    make_text_pdf(pdf)
    calls = []
    say(monkeypatch, calls=calls)
    extract.extract_document(pdf)
    assert len(calls) == 1  # text layer is exact; no second read needed


def test_json_validate_failed_is_retried(tmp_path, monkeypatch):
    import groq
    import httpx
    pdf = tmp_path / "p.pdf"
    make_text_pdf(pdf)
    n = {"c": 0}

    def fake(model, msgs):
        n["c"] += 1
        if n["c"] == 1:
            req = httpx.Request("POST", "https://api.groq.com/x")
            raise groq.BadRequestError("json_validate_failed", response=httpx.Response(400, request=req), body=None)
        return json.dumps(GOOD)

    monkeypatch.setattr(extract, "_chat", fake)
    r = extract.extract_document(pdf)
    assert n["c"] == 2 and r["model_versions"]["llm"] == config.TEXT_MODEL


def test_cached_flag_and_fresh_run(tmp_path, monkeypatch):
    pdf = tmp_path / "p.pdf"
    make_text_pdf(pdf)
    calls = []
    say(monkeypatch, calls=calls)
    first = extract.extract_document(pdf)
    again = extract.extract_document(pdf)
    fresh = extract.extract_document(pdf, use_cache=False)
    assert first["cached"] is False and again["cached"] is True and fresh["cached"] is False
    assert len(calls) == 2  # first + fresh; the repeat did not call the model


def test_changing_config_invalidates_the_cache(tmp_path, monkeypatch):
    pdf = tmp_path / "p.pdf"
    make_text_pdf(pdf)
    calls = []
    say(monkeypatch, calls=calls)
    extract.extract_document(pdf)
    monkeypatch.setattr(config, "TEXT_MODEL", "some/other-model")
    r = extract.extract_document(pdf)
    assert r["cached"] is False and len(calls) == 2


def test_stage_log_shows_what_ran(tmp_path, monkeypatch, caplog):
    import logging
    caplog.set_level(logging.INFO, logger="intake")
    pdf = tmp_path / "p.pdf"
    make_text_pdf(pdf)
    say(monkeypatch)
    extract.extract_document(pdf)
    text = " ".join(r.getMessage() for r in caplog.records)
    assert "text layer" in text and "groq" in text and "done" in text
    assert "DEMO-001" not in text          # the log never contains document content
    caplog.clear()
    extract.extract_document(pdf)           # second call: cache
    assert any("cache  HIT" in r.getMessage() for r in caplog.records)


# ---------- per-run logs ----------
def _run_dirs():
    return sorted(p for p in config.RUNS_DIR.iterdir() if p.is_dir())


def test_run_log_records_what_ran_and_what_did_not(tmp_path, monkeypatch):
    pdf = tmp_path / "p.pdf"
    make_text_pdf(pdf)
    say(monkeypatch)
    r = extract.extract_document(pdf)
    m = r["methods"]
    assert m["pdfplumber"]["ran"] and m["groq_text"]["ran"] and m["validation"]["ran"]
    assert not m["ocr"]["ran"] and "text layer" in m["ocr"]["detail"]
    assert not m["groq_vision"]["ran"] and m["groq_vision"]["detail"].startswith("not called")
    d, = _run_dirs()
    assert d.name == r["run_id"]
    log = (d / "run.log").read_text(encoding="utf-8")
    assert "pdfplumber" in log and "text layer" in log
    summary = json.loads((d / "summary.json").read_text(encoding="utf-8"))
    assert summary["methods"]["groq_text"]["ran"] is True
    assert summary["groq_calls"][0]["purpose"] == "text_extraction"
    # Content logging is off by default (RuralCare stores nothing): only timings/methods are logged.
    assert not (d / "pdfplumber_text_1.txt").exists()


def test_run_log_writes_document_text_only_when_enabled(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "RUN_LOG_CONTENT", True)
    pdf = tmp_path / "p.pdf"
    make_text_pdf(pdf)
    say(monkeypatch)
    extract.extract_document(pdf)
    d, = _run_dirs()
    assert (d / "pdfplumber_text_1.txt").exists()


def test_cache_hit_gets_its_own_run_that_says_nothing_ran(tmp_path, monkeypatch):
    pdf = tmp_path / "p.pdf"
    make_text_pdf(pdf)
    say(monkeypatch)
    first = extract.extract_document(pdf)
    second = extract.extract_document(pdf)
    assert second["cached"] and second["run_id"] != first["run_id"]
    assert second["cached_from_run"] == first["run_id"]
    m = second["methods"]
    assert m["cache"]["ran"] and not m["pdfplumber"]["ran"] and not m["groq_text"]["ran"]
    assert len(_run_dirs()) == 2


def test_run_log_content_can_be_switched_off(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "RUN_LOG_CONTENT", False)
    pdf = tmp_path / "p.pdf"
    make_text_pdf(pdf)
    say(monkeypatch)
    extract.extract_document(pdf)
    d, = _run_dirs()
    assert not (d / "pdfplumber_text_1.txt").exists()
    assert "DEMO-001" not in (d / "summary.json").read_text(encoding="utf-8")


def test_failed_run_is_logged(tmp_path, monkeypatch):
    pdf = tmp_path / "p.pdf"
    make_text_pdf(pdf)

    def boom(model, msgs):
        raise RuntimeError("x")
    monkeypatch.setattr(extract, "_chat", boom)
    with pytest.raises(Exception):
        extract.extract_document(pdf)
    d, = _run_dirs()
    assert "error" in json.loads((d / "summary.json").read_text(encoding="utf-8"))


def test_daily_rate_limit_moves_to_the_fallback_model_without_waiting(tmp_path, monkeypatch):
    import groq
    import httpx
    pdf = tmp_path / "p.pdf"
    make_text_pdf(pdf)
    calls = []

    class Done:
        choices = [type("C", (), {"message": type("M", (), {"content": json.dumps(GOOD)})()})()]
        usage = None

    def create(model, **kw):
        calls.append(model)
        if model == config.TEXT_MODEL:
            resp = httpx.Response(429, request=httpx.Request("POST", "https://api.groq.com"))
            raise groq.RateLimitError("Rate limit reached on tokens per day (TPD): Limit 200000", response=resp, body=None)
        return Done()

    client = type("Client", (), {"chat": type("Chat", (), {"completions": type("Comp", (), {"create": staticmethod(create)})()})()})()
    monkeypatch.setattr(extract, "_get_client", lambda: client)
    monkeypatch.setattr(extract.time, "sleep", lambda s: pytest.fail("must not wait for a daily limit"))
    r = extract.extract_document(pdf, use_cache=False)
    assert calls == [config.TEXT_MODEL, config.TEXT_MODEL_FALLBACK]
    assert r["model_versions"]["llm"] == config.TEXT_MODEL_FALLBACK


def test_key_pages_find_the_schedule_after_a_welcome_letter():
    pages = [{"file": "p.pdf", "text": t} for t in [
        "Welcome to Demo Life. Congratulations!", "Disclaimers and grievance offices.", "Contents",
        "Free look period: 15 days.", "PART A Policy Schedule\\nPolicy Number: 123\\nSum Assured: 6,00,000\\n"
        "Policy Commencement Date: 01/01/2025\\nMaturity Date: 01/01/2037\\nNominee: X\\nPremium: 60,000",
        "Definitions of words"]]
    keys = extract.select_key_pages(pages)
    idx = [pages.index(p) for p in keys]
    assert idx[0] == 0 and 4 in idx and idx == sorted(idx)   # page 1 + the schedule page, in page order
    assert len(keys) == config.KEY_PAGES
