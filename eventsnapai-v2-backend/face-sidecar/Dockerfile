# ── EventSnapAI InsightFace Sidecar ──────────────────────────────────────────
# CPU base for sandbox/VM without GPU.
#
# CHANGE_IN_PROD (GPU):
#   Replace base image with:
#     FROM nvidia/cuda:12.1.0-cudnn8-runtime-ubuntu22.04
#   Replace in requirements.txt:
#     onnxruntime==1.18.0  →  onnxruntime-gpu==1.18.0
#   Set env in Portainer:
#     CTX_ID=0
#     UVICORN_WORKERS=4
# ─────────────────────────────────────────────────────────────────────────────

FROM python:3.11-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    libglib2.0-0 \
    libgl1-mesa-glx \
    libgomp1 \
    wget \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# Pre-download buffalo_l models at build time (~500 MB).
# Volume-mounted at /models/insightface in production so models
# survive container rebuilds without re-downloading.
ENV INSIGHTFACE_MODEL_DIR=/models/insightface
RUN python -c "\
from insightface.app import FaceAnalysis; \
fa = FaceAnalysis( \
    name='buffalo_l', \
    allowed_modules=['detection','recognition'], \
    root='/models/insightface' \
); \
fa.prepare(ctx_id=-1, det_size=(640,640)); \
print('buffalo_l pre-download complete')"

COPY main.py .

EXPOSE 8001

HEALTHCHECK --interval=30s --timeout=15s --start-period=90s --retries=3 \
    CMD wget -qO- http://localhost:8001/health || exit 1

# CHANGE_IN_PROD (GPU): UVICORN_WORKERS=4 via env var in Portainer
CMD ["sh", "-c", "uvicorn main:api --host 0.0.0.0 --port 8001 --workers ${UVICORN_WORKERS:-2} --timeout-keep-alive 30"]