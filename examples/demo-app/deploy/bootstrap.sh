#!/usr/bin/env bash
# Prepares the ForgeFlow server for the demo app, once (running it again is harmless).
# As root, with the public half of the demo repository's CI deploy key:
#   bash bootstrap.sh 'ssh-ed25519 AAAA… forgeflow-demo-app CI'
# It sets up
# - a "demo-deploy" user whose key can only run forgeflow-demo-deploy (demo-deploy.sh);
# - /opt/forgeflow-demo: a clone of this repository, .env (the admin token of /admin/fault) and
#   secrets/ (the ForgeFlow alert source's URL and token: set-alert-source.sh writes them);
# - /opt/caddy-sites, where demo.caddy (the app) and demo-telemetry.caddy (its Prometheus, Loki and
#   Tempo, behind basic auth) go for ForgeFlow's Caddy. The first deploy adds TELEMETRY_USER and
#   TELEMETRY_PASSWORD to .env: ForgeFlow's datasources use them.
# Run it again after demo-deploy.sh changes, to install the new one.
# ForgeFlow must already run on the server (its Docker network and Caddy).
set -euo pipefail

public_key=${1:?usage: bootstrap.sh '<CI public key>'}
[[ $public_key =~ ^ssh-(ed25519|rsa)\ [A-Za-z0-9+/=]+( .*)?$ ]] || {
  echo 'That does not look like an SSH public key.' >&2
  exit 1
}
[[ $EUID -eq 0 ]] || {
  echo 'Run as root.' >&2
  exit 1
}

root=${DEMO_ROOT:-/opt/forgeflow-demo}
repo_url=${DEMO_REPO_URL:-https://github.com/angelmidnighttt/forgeflow-demo-app.git}
sites=${CADDY_SITES_DIR:-/opt/caddy-sites}

docker network inspect forgeflow_default > /dev/null ||
  {
    echo 'ForgeFlow does not run here (no forgeflow_default network).' >&2
    exit 1
  }

id demo-deploy > /dev/null 2>&1 || useradd --create-home --shell /bin/bash demo-deploy
usermod --password '*' --append --groups docker demo-deploy

install -d -o demo-deploy -g demo-deploy -m 0750 "$root"
if [[ -d $root/repo/.git ]]; then
  runuser -u demo-deploy -- git -C "$root/repo" fetch --quiet origin
else
  runuser -u demo-deploy -- git clone --quiet "$repo_url" "$root/repo"
fi

if [[ ! -f $root/.env ]]; then
  umask 077
  printf 'ADMIN_TOKEN=%s\n' "$(openssl rand -hex 24)" > "$root/.env"
  chown demo-deploy:demo-deploy "$root/.env"
  echo "Wrote $root/.env (ADMIN_TOKEN for PUT /admin/fault)."
fi

# Alertmanager runs as nobody (65534) and reads these.
install -d -o root -g root -m 0755 "$root/secrets"
for file in forgeflow-url forgeflow-token; do
  [[ -f $root/secrets/$file ]] || install -o 65534 -g 65534 -m 0400 /dev/null "$root/secrets/$file"
done

install -d -o root -g docker -m 2775 "$sites"

# From the latest commit, not the checkout of the last deploy (git runs as the repository's owner).
runuser -u demo-deploy -- git -C "$root/repo" show origin/HEAD:deploy/demo-deploy.sh \
  > /usr/local/bin/forgeflow-demo-deploy
chmod 0755 /usr/local/bin/forgeflow-demo-deploy

install -d -o demo-deploy -g demo-deploy -m 0700 /home/demo-deploy/.ssh
printf 'restrict,command="/usr/local/bin/forgeflow-demo-deploy" %s\n' "$public_key" \
  > /home/demo-deploy/.ssh/authorized_keys
chown demo-deploy:demo-deploy /home/demo-deploy/.ssh/authorized_keys
chmod 0600 /home/demo-deploy/.ssh/authorized_keys

echo 'Ready. Next: set-alert-source.sh with the ForgeFlow alert source, then deploy from CI.'
