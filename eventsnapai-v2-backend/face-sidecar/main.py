"""
EventSnapAI v2 — InsightFace / ArcFace Sidecar
FastAPI service wrapping InsightFace buffalo_l.

Endpoints:
  POST /detect  — full photo → detected faces with 512-d embeddings
  POST /embed   — selfie    → single best-face embedding
  GET  /health  — liveness probe
  GET  /metrics — Prometheus metrics
"""

import os
import time
import logging
import numpy as np
import cv2
from fastapi import FastAPI, File, UploadFile, HTTPException
from fastapi.responses import JSONResponse, PlainTextResponse
from prometheus_client import Counter, Histogram, generate_latest, CONTENT_TYPE_LATEST
import insightface
from insightface.app import FaceAnalysis

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s — %(message)s"
)
log = logging.getLogger("face-sidecar")

# ── Config ────────────────────────────────────────────────────────────────
CTX_ID        = int(os.getenv("CTX_ID", "-1"))          # -1=CPU, 0=GPU
DET_THRESHOLD = float(os.getenv("DET_THRESHOLD", "0.5"))
DET_SIZE      = int(os.getenv("DET_SIZE", "640"))
MODEL_DIR     = os.getenv("INSIGHTFACE_MODEL_DIR", "/models/insightface")

# ── Prometheus metrics ────────────────────────────────────────────────────
detect_requests  = Counter("insightface_detect_requests_total", "Total /detect calls")
embed_requests   = Counter("insightface_embed_requests_total", "Total /embed calls")
faces_detected   = Counter("insightface_faces_detected_total", "Total faces detected")
detect_no_face   = Counter("insightface_detect_no_face_total", "Photos with no face")
embed_no_face    = Counter("insightface_embed_no_face_total", "Selfies with no face")

inference_time = Histogram(
    "insightface_inference_ms",
    "Inference duration in milliseconds",
    buckets=[50, 100, 200, 400, 800, 1600, 3200]
)

# ── Model load ────────────────────────────────────────────────────────────
face_app = None

def load_model():
    global face_app
    log.info("Loading buffalo_l (ctx_id=%d, det_size=%d) …", CTX_ID, DET_SIZE)
    t0 = time.time()
    fa = FaceAnalysis(
        name="buffalo_l",
        allowed_modules=["detection", "recognition"],
        root=MODEL_DIR,
    )
    fa.prepare(ctx_id=CTX_ID, det_size=(DET_SIZE, DET_SIZE), det_thresh=DET_THRESHOLD)
    face_app = fa
    log.info("buffalo_l ready in %.2fs", time.time() - t0)

load_model()

# ── FastAPI ───────────────────────────────────────────────────────────────
api = FastAPI(title="EventSnapAI InsightFace Sidecar", version="2.0.0")

def decode_image(data: bytes) -> np.ndarray:
    buf = np.frombuffer(data, dtype=np.uint8)
    img = cv2.imdecode(buf, cv2.IMREAD_COLOR)
    if img is None:
        raise HTTPException(status_code=400, detail="Cannot decode image — ensure JPEG/PNG")
    return img


@api.get("/health")
def health():
    return {
        "status": "ok",
        "model":  "buffalo_l",
        "ctx_id": CTX_ID,
        "det_size": DET_SIZE,
    }


@api.get("/metrics")
def metrics():
    return PlainTextResponse(generate_latest(), media_type=CONTENT_TYPE_LATEST)


@api.post("/detect")
async def detect(file: UploadFile = File(...)):
    """
    Full-photo detection + embedding.
    Called by the compression/indexing worker for every uploaded photo.
    Returns list of detected faces each with a 512-d ArcFace embedding.
    """
    detect_requests.inc()
    raw = await file.read()
    img = decode_image(raw)

    t0    = time.time()
    faces = face_app.get(img)
    elapsed_ms = (time.time() - t0) * 1000

    inference_time.observe(elapsed_ms)

    if not faces:
        detect_no_face.inc()
        return JSONResponse({"faces": [], "elapsed_ms": round(elapsed_ms, 1)})

    results = []
    for i, face in enumerate(faces):
        if face.embedding is None:
            log.warning("Face %d has no embedding — skipping", i)
            continue
        results.append({
            "face_index": i,
            "bbox":       [round(float(v), 1) for v in face.bbox],
            "det_score":  round(float(face.det_score), 4),
            "embedding":  face.embedding.tolist(),
        })

    faces_detected.inc(len(results))
    log.info("/detect → %d faces in %.0f ms", len(results), elapsed_ms)
    return JSONResponse({"faces": results, "elapsed_ms": round(elapsed_ms, 1)})


@api.post("/embed")
async def embed(file: UploadFile = File(...)):
    """
    Single-face embedding for visitor selfie search.
    Returns embedding of the highest-confidence detected face.
    Returns HTTP 422 if no face detected.
    """
    embed_requests.inc()
    raw = await file.read()
    img = decode_image(raw)

    t0    = time.time()
    faces = face_app.get(img)
    elapsed_ms = (time.time() - t0) * 1000

    inference_time.observe(elapsed_ms)

    if not faces:
        embed_no_face.inc()
        raise HTTPException(
            status_code=422,
            detail="No face detected in selfie — try better lighting or a clearer photo"
        )

    best = max(faces, key=lambda f: f.det_score)
    if best.embedding is None:
        raise HTTPException(
            status_code=422,
            detail="Face detected but embedding failed — try a clearer photo"
        )

    log.info("/embed → det_score=%.3f in %.0f ms", best.det_score, elapsed_ms)
    return JSONResponse({
        "embedding":  best.embedding.tolist(),
        "det_score":  round(float(best.det_score), 4),
        "elapsed_ms": round(elapsed_ms, 1),
    })
