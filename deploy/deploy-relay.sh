#!/usr/bin/env bash
# Deploy the zero-knowledge edith-relay WebSocket service to Cloud Run.
# Requires gcloud authenticated against your GCP project and EDITH_RELAY_SECRET
# stored in Secret Manager (or passed via EDITH_RELAY_SECRET_NAME).
set -euo pipefail

PROJECT_ID="${PROJECT_ID:-$(gcloud config get-value project 2>/dev/null || true)}"
REGION="${REGION:-us-central1}"
SERVICE_NAME="${SERVICE_NAME:-edith-relay}"
SECRET_NAME="${EDITH_RELAY_SECRET_NAME:-edith-relay-secret}"
IMAGE="gcr.io/${PROJECT_ID}/${SERVICE_NAME}:$(git rev-parse --short HEAD)"

if [ -z "$PROJECT_ID" ]; then
  echo "Set PROJECT_ID or run 'gcloud config set project <id>'." >&2
  exit 1
fi

echo "== Building ${IMAGE} via Dockerfile.relay"
gcloud builds submit \
  --project "$PROJECT_ID" \
  --tag "$IMAGE" \
  --file Dockerfile.relay \
  .

echo "== Deploying ${SERVICE_NAME} to Cloud Run (${REGION})"
gcloud run deploy "$SERVICE_NAME" \
  --project "$PROJECT_ID" \
  --region "$REGION" \
  --image "$IMAGE" \
  --platform managed \
  --port 8787 \
  --allow-unauthenticated \
  --min-instances 0 \
  --max-instances 4 \
  --concurrency 250 \
  --timeout 3600 \
  --set-secrets "EDITH_RELAY_SECRET=${SECRET_NAME}:latest"

SERVICE_URL="$(gcloud run services describe "$SERVICE_NAME" --project "$PROJECT_ID" --region "$REGION" --format 'value(status.url)')"
WSS_URL="${SERVICE_URL/https:\/\//wss:\/\/}/ws"

cat <<EOF

Relay deployed: ${SERVICE_URL}

Wire the gateway with these env vars:
  EDITH_RELAY_URL=${WSS_URL}
  EDITH_RELAY_ADMIN_URL=${SERVICE_URL}   # only when private admin listener is routed behind auth/VPC
  EDITH_RELAY_SECRET=<same Secret Manager value as ${SECRET_NAME}>
EOF
