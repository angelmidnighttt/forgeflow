#!/usr/bin/env bash
# The only command the demo repository's CI key can run on the server: its authorized_keys line
# (bootstrap.sh writes it) is
#   restrict,command="/usr/local/bin/forgeflow-demo-deploy" ssh-ed25519 …
# The workflow sends
#   deploy <staging|production> <version> <registry-user>
# with its registry token on stdin. <version> is the image tag (the commit's short SHA).
# Run by hand as the demo-deploy user with SSH_ORIGINAL_COMMAND set the same way.
set -euo pipefail

root=${DEMO_ROOT:-/opt/forgeflow-demo}
sites=${CADDY_SITES_DIR:-/opt/forgeflow/caddy-sites}

refuse() {
  echo "refused: $*" >&2
  exit 2
}
step() { printf '==> %s\n' "$*"; }

read -r -a words <<< "${SSH_ORIGINAL_COMMAND:-}"
[[ ${#words[@]} -eq 4 && ${words[0]} == deploy ]] ||
  refuse "expected 'deploy <staging|production> <version> <registry-user>'"
environment=${words[1]}
version=${words[2]}
registry_user=${words[3]}
[[ $environment =~ ^(staging|production)$ ]] || refuse "unknown environment: $environment"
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

# versions.env holds what runs in each environment; the first deploy puts this version in both.
versions="$root/versions.env"
touch "$versions"
upper=${environment^^}
other=$([[ $environment == staging ]] && echo PRODUCTION || echo STAGING)
{
  grep -v "^${upper}_VERSION=" "$versions" || true
  echo "${upper}_VERSION=$version"
} > "$versions.new"
grep -q "^${other}_VERSION=" "$versions.new" || echo "${other}_VERSION=$version" >> "$versions.new"
mv "$versions.new" "$versions"

compose() {
  docker compose --project-name forgeflow-demo --env-file "$root/.env" --env-file "$versions" \
    -f "$root/repo/deploy/compose.yml" "$@"
}

step "Switching $environment to $version"
compose up --detach --wait --wait-timeout 120 "demo-$environment"

step 'Monitoring and traffic'
compose up --detach --remove-orphans traffic prometheus alertmanager
# Their configuration files may have changed with this checkout.
compose kill --signal HUP prometheus alertmanager > /dev/null

step 'Public addresses'
install -m 0644 "$root/repo/deploy/demo.caddy" "$sites/demo.caddy"
caddy=$(docker ps --quiet --filter label=com.docker.compose.project=forgeflow \
  --filter label=com.docker.compose.service=caddy)
if [[ -n $caddy ]]; then
  docker exec "$caddy" caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile ||
    echo "warning: ForgeFlow's Caddy did not take demo.caddy" >&2
fi

# Images of earlier versions stay a week, for a quick rollback.
docker image prune --all --force --filter 'until=168h' \
  --filter 'label=org.opencontainers.image.title=forgeflow-demo-app' > /dev/null
step "Deployed $version to $environment"
