#!/usr/bin/env bash
# The only command the demo repository's CI key can run on the server: its authorized_keys line
# (bootstrap.sh writes it) is
#   restrict,command="/usr/local/bin/forgeflow-demo-deploy" ssh-ed25519 …
# The workflow sends
#   deploy <version> <registry-user>
# with its registry token on stdin. <version> is the image tag (the commit's short SHA). The
# server runs one environment of the demo app, production.
# Run by hand as the demo-deploy user with SSH_ORIGINAL_COMMAND set the same way.
set -euo pipefail

root=${DEMO_ROOT:-/opt/forgeflow-demo}
sites=${CADDY_SITES_DIR:-/opt/caddy-sites}

refuse() {
  echo "refused: $*" >&2
  exit 2
}
step() { printf '==> %s\n' "$*"; }

read -r -a words <<< "${SSH_ORIGINAL_COMMAND:-}"
[[ ${#words[@]} -eq 3 && ${words[0]} == deploy ]] ||
  refuse "expected 'deploy <version> <registry-user>'"
version=${words[1]}
registry_user=${words[2]}
[[ $version =~ ^[0-9a-f]{7,40}$ ]] || refuse "not a commit SHA: $version"
[[ $registry_user =~ ^[A-Za-z0-9][A-Za-z0-9-]*(\[bot\])?$ ]] || refuse 'bad registry user'

exec 9> "$root/deploy.lock"
flock 9

# The workflow's GITHUB_TOKEN (it expires with the job), in a throwaway Docker config.
IFS= read -r token || true
DOCKER_CONFIG=$(mktemp -d)
export DOCKER_CONFIG
trap 'rm -rf "$DOCKER_CONFIG"' EXIT
if [[ -n ${token:-} ]]; then
  printf '%s' "$token" | docker login ghcr.io --username "$registry_user" --password-stdin > /dev/null
fi
unset token

# Keep going when CI cancels the job or the connection drops: a half-done switch is worse.
trap '' HUP PIPE

step "Checking out $version"
git -C "$root/repo" fetch --quiet origin
git -C "$root/repo" checkout --quiet --detach "$version"

# shellcheck disable=SC1091
image=$(set -a && . "$root/.env" && printf '%s' "${DEMO_IMAGE:-ghcr.io/angelmidnighttt/forgeflow-demo-app}")
step "Pulling $image:$version"
docker pull --quiet "$image:$version" > /dev/null

# What runs now, for compose (and for a look by hand).
printf 'DEMO_VERSION=%s\n' "$version" > "$root/version.env"

compose() {
  docker compose --project-name forgeflow-demo --env-file "$root/.env" --env-file "$root/version.env" \
    -f "$root/repo/deploy/compose.yml" "$@"
}

step "Switching to $version"
compose up --detach --wait --wait-timeout 120 demo

step 'Monitoring, logs, traces and traffic'
compose up --detach --remove-orphans traffic prometheus alertmanager loki tempo
# They read their configuration when they start: restart them when this checkout changed it (not
# on the first deploy, which just started them with it).
config=$(cat "$root"/repo/deploy/{prometheus,alertmanager,loki,tempo}/* | sha256sum | cut -d' ' -f1)
if [[ -f $root/monitoring.sha256 && $(< "$root/monitoring.sha256") != "$config" ]]; then
  compose restart prometheus alertmanager loki tempo > /dev/null
fi
printf '%s\n' "$config" > "$root/monitoring.sha256"

step 'Public addresses'
install -m 0644 "$root/repo/deploy/demo.caddy" "$sites/demo.caddy"
caddy=$(docker ps --quiet --filter label=com.docker.compose.project=forgeflow \
  --filter label=com.docker.compose.service=caddy | head -n 1)

# The user and password of the telemetry names (ForgeFlow's datasources use them): made once and
# kept in .env. Caddy gets the user and a bcrypt hash of the password, never the password.
if ! grep -q '^TELEMETRY_PASSWORD=' "$root/.env"; then
  printf 'TELEMETRY_USER=forgeflow\nTELEMETRY_PASSWORD=%s\n' "$(openssl rand -hex 24)" >> "$root/.env"
  echo "Wrote TELEMETRY_USER and TELEMETRY_PASSWORD to $root/.env (for ForgeFlow's datasources)."
fi
# shellcheck disable=SC1091
telemetry_user=$(set -a && . "$root/.env" && printf '%s' "$TELEMETRY_USER")
[[ $telemetry_user =~ ^[A-Za-z0-9._-]+$ ]] || refuse 'TELEMETRY_USER in .env: letters, digits and ._- only'
# Caddy's own image hashes it. The password is long and random, so a low bcrypt cost is enough
# and keeps each request cheap.
caddy_image=caddy:2.10-alpine
[[ -n $caddy ]] && caddy_image=$(docker inspect --format '{{.Config.Image}}' "$caddy")
# shellcheck disable=SC1091
hash=$(set -a && . "$root/.env" && printf '%s\n' "$TELEMETRY_PASSWORD" |
  docker run --rm -i --network none "$caddy_image" caddy hash-password --bcrypt-cost 10)
[[ $hash =~ ^[A-Za-z0-9./$]+$ ]] || refuse 'caddy hash-password gave no hash'
sed -e "s|__TELEMETRY_USER__|$telemetry_user|" -e "s|__TELEMETRY_HASH__|$hash|" \
  "$root/repo/deploy/telemetry.caddy.tmpl" > "$sites/.demo-telemetry.caddy.new"
chmod 0644 "$sites/.demo-telemetry.caddy.new"
# Caddy imports *.caddy only: the file appears whole.
mv "$sites/.demo-telemetry.caddy.new" "$sites/demo-telemetry.caddy"

if [[ -n $caddy ]]; then
  docker exec "$caddy" caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile ||
    echo "warning: ForgeFlow's Caddy did not take demo.caddy or demo-telemetry.caddy" >&2
fi

# Images of earlier versions stay a week, for a quick rollback.
docker image prune --all --force --filter 'until=168h' \
  --filter 'label=org.opencontainers.image.title=forgeflow-demo-app' > /dev/null
step "Deployed $version"
