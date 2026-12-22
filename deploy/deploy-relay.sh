#!/usr/bin/env bash
# Deploy the zero-knowledge edith-relay WebSocket service to Cloud Run.
# Requires gcloud authenticated against your GCP project and EDITH_RELAY_SECRET
# stored in Secret Manager (or passed via EDITH_RELAY_SECRET_NAME).
set -euo pipefail

PROJECT_ID="${PROJECT_ID:-$(gcloud config get-value project 2>/dev/null || true)}"
REGION="${REGION:-us-central1}"
SERVICE_NAME="${SERVICE_NAME:-edith-relay}"
SECRET_NAME="${EDITH_RELAY_SECRET_NAME:-edith-relay-secret}"
SERVICE_ACCOUNT="${SERVICE_ACCOUNT:-}"
IMAGE="gcr.io/${PROJECT_ID}/${SERVICE_NAME}:$(git rev-parse --short HEAD)"

if [ -z "$PROJECT_ID" ]; then
  echo "Set PROJECT_ID or run 'gcloud config set project <id>'." >&2
  exit 1
fi

echo "== Building ${IMAGE} via Dockerfile.relay"
build_dir="$(mktemp -d)"
build_cfg="${build_dir}/cloudbuild.yaml"
trap 'rm -rf "$build_dir"' EXIT
cat >"$build_cfg" <<'YAML'
steps:
  - name: 'gcr.io/cloud-builders/docker'
    env: ['DOCKER_BUILDKIT=1']
    args: ['build', '-f', 'Dockerfile.relay', '-t', '${_IMAGE}', '.']
images:
  - '${_IMAGE}'
options:
  logging: CLOUD_LOGGING_ONLY
YAML
gcloud builds submit \
  --project "$PROJECT_ID" \
  --config "$build_cfg" \
  --substitutions "_IMAGE=${IMAGE}" \
  .

echo "== Deploying ${SERVICE_NAME} to Cloud Run (${REGION})"
deploy_args=(
  --project "$PROJECT_ID"
  --region "$REGION"
  --image "$IMAGE"
  --platform managed
  --port 8787
  --allow-unauthenticated
  --min-instances 0
  --max-instances 4
  --concurrency 250
  --timeout 3600
  --set-secrets "EDITH_RELAY_SECRET=${SECRET_NAME}:latest"
)
if [ -n "$SERVICE_ACCOUNT" ]; then
  deploy_args+=(--service-account "$SERVICE_ACCOUNT")
fi
gcloud run deploy "$SERVICE_NAME" "${deploy_args[@]}"

SERVICE_URL="$(gcloud run services describe "$SERVICE_NAME" --project "$PROJECT_ID" --region "$REGION" --format 'value(status.url)')"
WS_ORIGIN="${SERVICE_URL/https:\/\//wss:\/\/}"
WSS_URL="${WS_ORIGIN}/ws"

cat <<EOF

Relay deployed: ${SERVICE_URL}

Wire the gateway with these env vars:
  EDITH_RELAY_WS_ORIGIN=${WS_ORIGIN}
  EDITH_RELAY_URL=${WSS_URL}
  EDITH_RELAY_ADMIN_URL=${SERVICE_URL}   # only when private admin listener is routed behind auth/VPC
  EDITH_RELAY_SECRET=<same Secret Manager value as ${SECRET_NAME}>
EOF
