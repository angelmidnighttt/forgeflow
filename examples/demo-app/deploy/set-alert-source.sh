#!/usr/bin/env bash
# Points the demo's Alertmanager at a ForgeFlow alert source (Cảnh báo → Nguồn alert, kind
# Alertmanager). As root on the server, with the token on stdin so it stays out of the shell
# history:
#   bash set-alert-source.sh 'https://<forgeflow>/api/v1/webhooks/alertmanager/<id>'
#   (then paste the token and press Enter)
set -euo pipefail

url=${1:?usage: set-alert-source.sh '<webhook URL>' (token on stdin)}
[[ $url =~ ^https?://[^[:space:]]+/api/v1/webhooks/alertmanager/[0-9a-f-]{36}$ ]] || {
  echo 'Expected the Alertmanager webhook URL ForgeFlow shows for the alert source.' >&2
  exit 1
}
[[ $EUID -eq 0 ]] || {
  echo 'Run as root.' >&2
  exit 1
}
root=${DEMO_ROOT:-/opt/forgeflow-demo}

[[ -t 0 ]] && printf 'Token: ' >&2
IFS= read -rs token || true
[[ -t 0 ]] && echo >&2
[[ $token =~ ^[A-Za-z0-9_-]{20,}$ ]] || {
  echo 'That does not look like a ForgeFlow token.' >&2
  exit 1
}

umask 077
printf '%s' "$url" > "$root/secrets/forgeflow-url"
printf '%s' "$token" > "$root/secrets/forgeflow-token"
unset token
chown 65534:65534 "$root/secrets/forgeflow-url" "$root/secrets/forgeflow-token"
chmod 0400 "$root/secrets/forgeflow-url" "$root/secrets/forgeflow-token"

# Alertmanager reads the files on each notification; a reload checks the config still loads.
docker compose --project-name forgeflow-demo kill --signal HUP alertmanager > /dev/null 2>&1 || true
echo 'Alertmanager now posts to that ForgeFlow alert source.'
