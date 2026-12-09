# RuralCare document service: PDF text, photo / scan OCR, policy fields, claim-summary PDFs.
# Python 3.12 so the local OCR engine (rapidocr-onnxruntime) installs; Tesseract is the fallback engine.
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1

# libgl / libglib: OpenCV inside RapidOCR. tesseract-ocr: second OCR engine.
RUN apt-get update \
 && apt-get install -y --no-install-recommends libgl1 libglib2.0-0 tesseract-ocr tesseract-ocr-eng \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt .
RUN pip install -r requirements.txt

COPY *.py ./
RUN useradd --create-home --uid 10001 app && mkdir -p runs .cache && chown app:app runs .cache
USER app

EXPOSE 8001
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8001/health', timeout=4)"
# Only the API container talks to this service (compose network); it is not published on the host.
CMD ["uvicorn", "service:app", "--host", "0.0.0.0", "--port", "8001"]
