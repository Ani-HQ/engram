#!/usr/bin/env bash
# Build and deploy the Edith cloud host runner and host container image to Cloud Run.
# Requires gcloud authenticated against your GCP project.
set -euo pipefail

PROJECT_ID="${PROJECT_ID:-$(gcloud config get-value project 2>/dev/null || true)}"
REGION="${REGION:-us-central1}"
SERVICE_NAME="${SERVICE_NAME:-edith-cloud-runner}"
SECRET_NAME="${RUNNER_TOKEN_SECRET_NAME:-engram-cloud-host-runner-token}"
RUNNER_SA_NAME="${RUNNER_SA_NAME:-edith-cloud-runner}"
TENANT_SA_NAME="${TENANT_SA_NAME:-edith-cloud-tenant}"
RUNTIME_SA_EMAIL="${RUNTIME_SA_EMAIL:-engram-runtime@${PROJECT_ID}.iam.gserviceaccount.com}"
ENGRAMD_RELAY_URL="${ENGRAMD_RELAY_URL:-}"
SHA="$(git rev-parse --short HEAD)"
HOST_IMAGE="gcr.io/${PROJECT_ID}/edith-host:latest"
RUNNER_IMAGE="gcr.io/${PROJECT_ID}/${SERVICE_NAME}:${SHA}"
RUNNER_SA_EMAIL="${RUNNER_SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"
TENANT_SA_EMAIL="${TENANT_SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"

if [ -z "$PROJECT_ID" ]; then
  echo "Set PROJECT_ID or run 'gcloud config set project <id>'." >&2
  exit 1
fi

echo "== Building ${HOST_IMAGE} via Dockerfile.host and ${RUNNER_IMAGE} via Dockerfile.cloud-runner"
build_dir="$(mktemp -d)"
build_cfg="${build_dir}/cloudbuild.yaml"
trap 'rm -rf "$build_dir"' EXIT
cat >"$build_cfg" <<'YAML'
steps:
  - name: 'gcr.io/cloud-builders/docker'
    env: ['DOCKER_BUILDKIT=1']
    args: ['build', '-f', 'Dockerfile.host', '-t', '${_HOST_IMAGE}', '.']
  - name: 'gcr.io/cloud-builders/docker'
    env: ['DOCKER_BUILDKIT=1']
    args: ['build', '-f', 'Dockerfile.cloud-runner', '-t', '${_RUNNER_IMAGE}', '.']
images:
  - '${_HOST_IMAGE}'
  - '${_RUNNER_IMAGE}'
options:
  logging: CLOUD_LOGGING_ONLY
YAML
gcloud builds submit \
  --project "$PROJECT_ID" \
  --config "$build_cfg" \
  --substitutions "_HOST_IMAGE=${HOST_IMAGE},_RUNNER_IMAGE=${RUNNER_IMAGE}" \
  .

echo "== Ensuring Secret Manager secret ${SECRET_NAME}"
if ! gcloud secrets describe "$SECRET_NAME" --project "$PROJECT_ID" >/dev/null 2>&1; then
  gcloud secrets create "$SECRET_NAME" \
    --project "$PROJECT_ID" \
    --replication-policy="automatic" >/dev/null
fi
if ! gcloud secrets versions describe latest --secret "$SECRET_NAME" --project "$PROJECT_ID" >/dev/null 2>&1; then
  openssl rand -hex 32 | tr -d '\n' | gcloud secrets versions add "$SECRET_NAME" \
    --project "$PROJECT_ID" \
    --data-file=- >/dev/null
fi

echo "== Ensuring service account ${RUNNER_SA_EMAIL}"
if ! gcloud iam service-accounts describe "$RUNNER_SA_EMAIL" --project "$PROJECT_ID" >/dev/null 2>&1; then
  gcloud iam service-accounts create "$RUNNER_SA_NAME" \
    --project "$PROJECT_ID" \
    --display-name="Edith Cloud Host Runner" >/dev/null
fi

echo "== Ensuring zero-role tenant service account ${TENANT_SA_EMAIL}"
if ! gcloud iam service-accounts describe "$TENANT_SA_EMAIL" --project "$PROJECT_ID" >/dev/null 2>&1; then
  gcloud iam service-accounts create "$TENANT_SA_NAME" \
    --project "$PROJECT_ID" \
    --display-name="Edith Cloud Host Tenant (zero-role)" >/dev/null
fi

gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:${RUNNER_SA_EMAIL}" \
  --role="roles/run.admin" \
  --condition=None \
  --quiet >/dev/null

# Grant serviceAccountUser strictly on the dedicated zero-role tenant SA (never project-wide).
gcloud iam service-accounts add-iam-policy-binding "$TENANT_SA_EMAIL" \
  --project "$PROJECT_ID" \
  --member="serviceAccount:${RUNNER_SA_EMAIL}" \
  --role="roles/iam.serviceAccountUser" \
  --quiet >/dev/null

gcloud secrets add-iam-policy-binding "$SECRET_NAME" \
  --project "$PROJECT_ID" \
  --member="serviceAccount:${RUNNER_SA_EMAIL}" \
  --role="roles/secretmanager.secretAccessor" \
  --quiet >/dev/null

echo "== Granting ${RUNTIME_SA_EMAIL} access to ${SECRET_NAME}"
gcloud secrets add-iam-policy-binding "$SECRET_NAME" \
  --project "$PROJECT_ID" \
  --member="serviceAccount:${RUNTIME_SA_EMAIL}" \
  --role="roles/secretmanager.secretAccessor" \
  --quiet >/dev/null

env_vars="GCP_PROJECT_ID=${PROJECT_ID},CLOUD_RUN_REGION=${REGION},EDITH_HOST_IMAGE=${HOST_IMAGE},EDITH_HOST_SERVICE_ACCOUNT=${TENANT_SA_EMAIL}"
if [ -n "$ENGRAMD_RELAY_URL" ]; then
  env_vars="${env_vars},ENGRAMD_RELAY_URL=${ENGRAMD_RELAY_URL}"
fi

echo "== Deploying ${SERVICE_NAME} to Cloud Run (${REGION})"
gcloud run deploy "$SERVICE_NAME" \
  --project "$PROJECT_ID" \
  --region "$REGION" \
  --image "$RUNNER_IMAGE" \
  --platform managed \
  --port 8080 \
  --allow-unauthenticated \
  --service-account "$RUNNER_SA_EMAIL" \
  --min-instances 0 \
  --max-instances 2 \
  --set-env-vars "$env_vars" \
  --set-secrets "ENGRAM_CLOUD_HOST_RUNNER_TOKEN=${SECRET_NAME}:latest" \
  --quiet

SERVICE_URL="$(gcloud run services describe "$SERVICE_NAME" --project "$PROJECT_ID" --region "$REGION" --format 'value(status.url)')"

echo "== Verifying ${SERVICE_URL}/health"
curl -fsS "${SERVICE_URL}/health" >/dev/null

cat <<EOF

Cloud runner deployed: ${SERVICE_URL}

Wire deploy/release.py with:
  --cloud-host-runner-url ${SERVICE_URL}
  --cloud-host-runner-token-secret ${SECRET_NAME}
EOF
