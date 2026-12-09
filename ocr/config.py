"""All model IDs and tunable constants live here. Change models here only."""
from pathlib import Path

# --- Groq models (availability changes; check the Groq console) ---
# llama-3.3-70b-versatile returned 404 (model_not_found) on our Groq account on 2026-12-09.
TEXT_MODEL = "openai/gpt-oss-120b"
TEXT_MODEL_FALLBACK = "openai/gpt-oss-20b"
VISION_MODEL = "qwen/qwen3.8-27b"  # preview model; may be discontinued

# --- Groq request limits / behaviour ---
MAX_IMAGES_PER_REQUEST = 3
MAX_IMAGE_BYTES = 20 * 1024 * 1024  # 20 MB per image
TEMPERATURE = 0
MAX_RETRIES_429 = 5          # attempts per call on HTTP 429
BACKOFF_BASE_SECONDS = 2.0   # waits 2, 4, 8, 16 ...
JSON_ATTEMPTS_PER_MODEL = 2  # invalid JSON twice -> move to fallback model

# --- Input handling ---
MIN_TEXT_CHARS = 100         # below this a PDF is treated as scanned
RENDER_DPI = 200             # scanned PDF page rendering
MAX_IMAGE_SIDE = 2000        # px, longest side
JPEG_QUALITY = 85
KEY_PAGES = 3                # key fields come from N pages per file: page 1 + the most schedule-like pages
MAX_OCR_PAGES = 20           # cap for Tesseract over long scanned PDFs
MAX_PROMPT_CHARS = 24000     # safety cap on text sent to the text model
CHUNK_MAX_CHARS = 1500       # max size of one full_text_chunk

# --- OCR (real OCR model, then the chat model reads its text) ---
# Order matters: first engine that is installed and returns text wins.
#   rapidocr  = PaddleOCR models on ONNX, pip-only, runs locally, gives per-box confidence
#   tesseract = needs the Tesseract program installed
OCR_ENGINES = ["rapidocr", "tesseract"]
MIN_OCR_CHARS = 10           # an OCR result shorter than this counts as "no text"
CONFIDENCE_THRESHOLD = 0.8   # SRS FR-OCR-4: fields below this are highlighted for review
NOT_FOUND_CONFIDENCE = 0.4   # extracted value could not be found in the source text
REQUIRED_FIELDS = ["policy_or_card_number", "insurer_or_scheme", "phone"]  # SRS FR-OCR-2
SCHEMA_VERSION = "1.0"
POLICY_TYPES = {"health", "govt_health_scheme", "life", "accident", "crop", "livestock", "other"}
MAX_UPLOAD_FILES = 10        # per request to the HTTP service
ALLOWED_ORIGINS = ["http://localhost:5173", "http://127.0.0.1:5173"]  # React dev server
# Photos/scans only: a second, independent read by the vision model. Disagreements on key
# fields (policy number, phone, amounts, dates) go to needs_review. Costs one extra Groq call.
VISION_CROSSCHECK = True
# Pages no OCR engine can read are transcribed by the vision model so the chat can search them.
MAX_TRANSCRIBE_PAGES = 10
VISION_TEXT_CONFIDENCE = 0.75  # an LLM transcription has no OCR confidence: below the threshold, so staff check it

# --- Per-run logs (see runlog.py) ---
RUNS_DIR = Path(__file__).parent / "runs"
RUN_LOG_CONTENT = False  # RuralCare is session-only: never write document text, prompts, replies or extracted values to disk
RUNS_KEEP = 200          # newest run folders kept; older ones are deleted

# --- Cache (keyed by SHA-256 of the file) ---
CACHE_DIR = Path(__file__).parent / ".cache"

SCHEMA_TEMPLATE = {
    "document_type": None,   # private_policy | govt_scheme_card | other
    "insurer_or_scheme": None,
    "policy_or_card_number": None,
    "policyholder_name": None,
    "insured_members": [],   # [{"name", "relation", "dob_or_age"}]
    "phone": None,
    "sum_insured": None,
    "policy_start": None,
    "policy_end": None,
    "plan_name": None,
    "policy_type": None,     # one of POLICY_TYPES
    "premium": None,
    "nominee": None,
    "helpline_number": None,
    "tpa_name": None,
    "member_id": None,
    "room_rent_limit": None,
    "co_pay_percent": None,
    "waiting_periods": None,
    "exclusions": [],
    "needs_review": [],
}

DOCUMENT_TYPES = {"private_policy", "govt_scheme_card", "other"}

SYSTEM_PROMPT = (
    "Extract the following fields from the insurance policy document. "
    "Return JSON only. Use null for any field not clearly stated. "
    "Never guess or infer. Copy policy numbers, names, and amounts exactly as written. "
    "If a value is hard to read, set it as read but add the field name to needs_review.\n\n"
    "Return a single JSON object with exactly these keys:\n"
    "{\n"
    '  "document_type": "private_policy | govt_scheme_card | other",\n'
    '  "insurer_or_scheme": null,\n'
    '  "policy_or_card_number": null,\n'
    '  "policyholder_name": null,\n'
    '  "insured_members": [{"name": null, "relation": null, "dob_or_age": null}],\n'
    '  "phone": null,\n'
    '  "sum_insured": null,\n'
    '  "policy_start": null,\n'
    '  "policy_end": null,\n'
    '  "plan_name": null,\n'
    '  "policy_type": null,\n'
    '  "premium": null,\n'
    '  "nominee": null,\n'
    '  "helpline_number": null,\n'
    '  "tpa_name": null,\n'
    '  "member_id": null,\n'
    '  "room_rent_limit": null,\n'
    '  "co_pay_percent": null,\n'
    '  "waiting_periods": null,\n'
    '  "exclusions": [],\n'
    '  "needs_review": []\n'
    "}\n\n"
    "policy_type must be one of: health, govt_health_scheme, life, accident, crop, livestock, other "
    "(null if unclear)."
)
