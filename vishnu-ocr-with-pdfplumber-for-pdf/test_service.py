import json

import fitz
from fastapi.testclient import TestClient

import config
import extract
import service

client = TestClient(service.app)
GOOD = {"document_type": "private_policy", "insurer_or_scheme": "Demo Insurer",
        "policy_or_card_number": "DEMO-001", "phone": "9876543210"}


def pdf_bytes():
    doc = fitz.open()
    doc.new_page().insert_textbox(
        fitz.Rect(40, 40, 550, 800),
        "POLICY SCHEDULE\nInsurer: Demo Insurer\nPolicy No: DEMO-001\nMobile: 9876543210\n" * 3, fontsize=11)
    return doc.tobytes()


def test_health():
    r = client.get("/health")
    assert r.status_code == 200 and r.json()["models"]["text"] == config.TEXT_MODEL


def test_extract_returns_extraction_json(monkeypatch, tmp_path):
    monkeypatch.setattr(config, "CACHE_DIR", tmp_path / "c")
    monkeypatch.setattr(config, "RUNS_DIR", tmp_path / "runs")
    monkeypatch.setattr(extract, "_chat", lambda m, msgs: json.dumps(GOOD))
    r = client.post("/extract", files=[("files", ("policy.pdf", pdf_bytes(), "application/pdf"))])
    assert r.status_code == 200
    body = r.json()
    assert body["policy_or_card_number"] == "DEMO-001" and body["source"] == "pdf_text"
    assert "needs_review" in body and "confidence" in body and "field_provenance" in body


def test_rejects_unsupported_file_type():
    r = client.post("/extract", files=[("files", ("x.txt", b"hello", "text/plain"))])
    assert r.status_code == 415


def test_rejects_too_many_files():
    files = [("files", (f"{i}.pdf", pdf_bytes(), "application/pdf")) for i in range(config.MAX_UPLOAD_FILES + 1)]
    assert client.post("/extract", files=files).status_code == 422
