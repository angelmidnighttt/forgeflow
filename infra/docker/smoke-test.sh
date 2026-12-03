#!/usr/bin/env bash
# Starts a built image the way the server runs it, and fails unless it comes up: what tests cannot
# see (a package missing from the image, a module that does not load in production mode) stops
# here, before the image is pushed and deployed.
#
#   infra/docker/smoke-test.sh api <image>   PostgreSQL, the app role, migrations; then the api
#                                            (its own CMD, tracing on) until /api/v1/ready
#                                            answers, the worker until it beats, and the
#                                            workflow worker until it beats and serves metrics
#   infra/docker/smoke-test.sh web <image>   the web app until /login answers
#
# CI runs it on the images it built (.github/workflows/ci.yml); it runs the same on a laptop.
set -euo pipefail

app=${1:?usage: smoke-test.sh api|web <image>}
image=${2:?usage: smoke-test.sh api|web <image>}
run=smoke-$$
network=$run
postgres_image=${POSTGRES_IMAGE:-pgvector/pgvector:pg17}
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

step() { printf '==> %s\n' "$*"; }
cleanup() {
  docker rm --force "$run-postgres" "$run-api" "$run-worker" "$run-workflow-worker" "$run-web" \n    > /dev/null 2>&1 || true
  docker network rm "$network" > /dev/null 2>&1 || true
}
trap cleanup EXIT

# Waits until `check` succeeds, up to `seconds`; on timeout shows the container's log and fails.
wait_for() {
  local what=$1 container=$2 seconds=$3
  shift 3
  for _ in $(seq 1 "$seconds"); do
    if "$@" > /dev/null 2>&1; then
      step "$what: ok"
      return 0
    fi
    if [[ $(docker inspect --format '{{.State.Running}}' "$container" 2> /dev/null) != true ]]; then
      echo "::error::$what: the container stopped" >&2
      docker logs --tail 80 "$container" >&2 || true
      return 1
    fi
    sleep 1
  done
  echo "::error::$what: not up after ${seconds}s" >&2
  docker logs --tail 80 "$container" >&2 || true
  return 1
}

docker network create "$network" > /dev/null

if [[ $app == web ]]; then
  step "Starting the web app ($image)"
  docker run --detach --name "$run-web" --network "$network" "$image" > /dev/null
  wait_for 'web /login' "$run-web" 60 \
    docker exec "$run-web" wget -q -O /dev/null http://127.0.0.1:3000/login
  exit 0
fi
[[ $app == api ]] || {
  echo "unknown app: $app" >&2
  exit 2
}

step 'Starting PostgreSQL'
docker run --detach --name "$run-postgres" --network "$network" --network-alias postgres \
  -e POSTGRES_USER=forgeflow -e POSTGRES_PASSWORD=forgeflow -e POSTGRES_DB=forgeflow \
  "$postgres_image" > /dev/null
wait_for 'PostgreSQL' "$run-postgres" 60 \
  docker exec "$run-postgres" pg_isready -U forgeflow -d forgeflow -h 127.0.0.1

step "Letting the api's role log in"
docker exec -i -e PGPASSWORD=forgeflow "$run-postgres" \
  psql -h 127.0.0.1 -U forgeflow -d postgres -v ON_ERROR_STOP=1 -q \
  < "$here/../compose/postgres/init/01-app-role.sql"

step 'Applying migrations (with the image)'
docker run --rm --network "$network" -e NODE_ENV=production \
  -e MIGRATION_DATABASE_URL=postgres://forgeflow:forgeflow@postgres:5432/forgeflow \
  "$image" node packages/database/dist/scripts/migrate.js

# Production mode, so the checks of production settings run too. Throwaway secrets; nothing
# listens for SMTP or OTLP: neither is needed to start.
env_args=(
  -e NODE_ENV=production
  -e APP_VERSION=smoke
  -e DATABASE_URL=postgres://forgeflow_app:forgeflow_app@postgres:5432/forgeflow
  -e APP_ORIGIN=https://forgeflow.example
  -e "JWT_SECRET=$(openssl rand -hex 32)"
  -e "SECRET_ENCRYPTION_KEYS=1:$(openssl rand -base64 32)"
  -e SMTP_URL=smtp://127.0.0.1:1
  -e 'MAIL_FROM=ForgeFlow <no-reply@forgeflow.example>'
  -e OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318
)

step "Starting the api ($image)"
docker run --detach --name "$run-api" --network "$network" "${env_args[@]}" \
  -e OTEL_SERVICE_NAME=forgeflow-api -e API_PORT=4000 "$image" > /dev/null
wait_for 'api /api/v1/ready' "$run-api" 90 \
  docker exec "$run-api" wget -q -O /dev/null http://127.0.0.1:4000/api/v1/ready

step 'Starting the worker'
docker run --detach --name "$run-worker" --network "$network" "${env_args[@]}" \
  -e OTEL_SERVICE_NAME=forgeflow-worker "$image" \
  node --enable-source-maps --import ./apps/api/dist/instrumentation.js apps/api/dist/worker.js \
  > /dev/null
# The worker touches this file on every loop (compose.yml's healthcheck reads it too). The $(…)
# runs in the container's shell, hence the single quotes.
# shellcheck disable=SC2016
wait_for 'worker heartbeat' "$run-worker" 90 \
  docker exec "$run-worker" sh -c 'test -n "$(find /tmp/forgeflow-worker.alive -mmin -1)"'

step 'Starting the workflow worker'
docker run --detach --name "$run-workflow-worker" --network "$network" "${env_args[@]}" \
  -e OTEL_SERVICE_NAME=forgeflow-workflow-worker "$image" \
  node --enable-source-maps --import ./apps/api/dist/instrumentation.js \
  apps/api/dist/workflow-worker.js > /dev/null
# shellcheck disable=SC2016
wait_for 'workflow worker heartbeat' "$run-workflow-worker" 90 \
  docker exec "$run-workflow-worker" \
  sh -c 'test -n "$(find /tmp/forgeflow-workflow-worker.alive -mmin -1)"'
# Its metrics read the engine's tables at each scrape: they answer only if the schema is there.
wait_for 'workflow worker /metrics' "$run-workflow-worker" 30 \
  docker exec "$run-workflow-worker" \
  sh -c 'wget -q -O - http://127.0.0.1:9464/metrics | grep -q "^wf_queue_lag_seconds"'
