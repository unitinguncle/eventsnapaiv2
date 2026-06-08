#!/bin/bash
# ──────────────────────────────────────────────────────────────────────────────
# EventSnapAI v2 — Docker Hub Build & Push Script
# Run from repo root on your Mac:  ./build-and-push.sh
# ──────────────────────────────────────────────────────────────────────────────

set -e

DOCKERHUB_USER="unitinguncle"
TAG="${1:-latest}"   # Pass a tag as arg: ./build-and-push.sh v1.2.0 (defaults to latest)

APP_IMAGE="$DOCKERHUB_USER/eventsnapaiv2-app:$TAG"
WORKER_IMAGE="$DOCKERHUB_USER/eventsnapaiv2-worker:$TAG"
SIDECAR_IMAGE="$DOCKERHUB_USER/eventsnapaiv2-insightface:$TAG"

echo "======================================================"
echo "  EventSnapAI v2 — Build & Push to Docker Hub"
echo "  Tag: $TAG"
echo "======================================================"

# ── Ensure Docker is logged in ─────────────────────────────────────────────
echo ""
echo "→ Checking Docker Hub login..."
docker login

# ── Build Node.js App Image ────────────────────────────────────────────────
echo ""
echo "→ Building App image: $APP_IMAGE"
docker build \
  --platform linux/amd64 \
  -f Dockerfile.app \
  -t "$APP_IMAGE" \
  .

# ── Build Worker Image ─────────────────────────────────────────────────────
echo ""
echo "→ Building Worker image: $WORKER_IMAGE"
docker build \
  --platform linux/amd64 \
  -f Dockerfile.worker \
  -t "$WORKER_IMAGE" \
  .

# ── Build InsightFace Sidecar ──────────────────────────────────────────────
echo ""
echo "→ Building InsightFace sidecar: $SIDECAR_IMAGE"
echo "   (First build downloads ~500 MB buffalo_l models — be patient)"
docker build \
  --platform linux/amd64 \
  -f face-sidecar/Dockerfile \
  -t "$SIDECAR_IMAGE" \
  face-sidecar/

# ── Push all images ────────────────────────────────────────────────────────
echo ""
echo "→ Pushing $APP_IMAGE..."
docker push "$APP_IMAGE"

echo ""
echo "→ Pushing $WORKER_IMAGE..."
docker push "$WORKER_IMAGE"

echo ""
echo "→ Pushing $SIDECAR_IMAGE..."
docker push "$SIDECAR_IMAGE"

# ── Done ───────────────────────────────────────────────────────────────────
echo ""
echo "======================================================"
echo "  ✅ All images pushed to Docker Hub"
echo ""
echo "  $APP_IMAGE"
echo "  $WORKER_IMAGE"
echo "  $SIDECAR_IMAGE"
echo ""
echo "  Next: In Portainer → Stack → Pull and Redeploy"
echo "======================================================"
