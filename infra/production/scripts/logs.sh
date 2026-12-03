#!/usr/bin/env bash
# ForgeFlow's log lines from the server's journal (compose.yml sends them there), kept across
# deploys for 30 days. As root (bootstrap.sh links it as /usr/local/bin/forgeflow-logs):
#   forgeflow-logs <request id or any text>   the lines that mention it, every service, 7 days
#   forgeflow-logs --errors                   warnings and errors of the api and the workers, 1 hour
#   forgeflow-logs --follow [service…]        new lines as they come (api worker workflow-worker
#                                             web caddy postgres prometheus alertmanager)
# --since / --until take journalctl's times: "2026-12-01 08:15", "2h ago", today, yesterday.
# Lines are JSON after the time and the container: pipe them to jq for more.
set -euo pipefail

project=${FORGEFLOW_PROJECT:-forgeflow}
all=(api worker workflow-worker web caddy postgres prometheus alertmanager)

usage() {
  sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

mode=search
needle=''
since=''
until=''
chosen=()
while (($# > 0)); do
  case $1 in
    --errors) mode=errors ;;
    -f | --follow) mode=follow ;;
    --since)
      since=${2:?--since needs a time}
      shift
      ;;
    --until)
      until=${2:?--until needs a time}
      shift
      ;;
    -h | --help) usage ;;
    -*)
      echo "forgeflow-logs: unknown option $1" >&2
      usage 2
      ;;
    *)
      if [[ $mode == follow ]]; then chosen+=("$1"); else needle=$1; fi
      ;;
  esac
  shift
done

identifiers() {
  local service
  for service in "$@"; do printf -- '-t\n%s-%s-1\n' "$project" "$service"; done
}

range=()
case $mode in
  search) range=(--since "${since:-7 days ago}") ;;
  errors) range=(--since "${since:-1 hour ago}") ;;
esac
[[ -n $until ]] && range+=(--until "$until")

case $mode in
  follow)
    mapfile -t ids < <(identifiers "${chosen[@]:-${all[@]}}")
    exec journalctl --no-pager -o short-iso -n 50 -f "${ids[@]}"
    ;;
  errors)
    mapfile -t ids < <(identifiers api worker workflow-worker)
    # pino levels: 40 warn, 50 error, 60 fatal.
    journalctl --no-pager -o short-iso "${range[@]}" "${ids[@]}" |
      grep -E '"level":(40|50|60)[,}]' || echo '(no warnings or errors)'
    ;;
  search)
    [[ -n $needle ]] || usage 2
    mapfile -t ids < <(identifiers "${all[@]}")
    journalctl --no-pager -o short-iso "${range[@]}" "${ids[@]}" | grep -F -- "$needle" ||
      echo "(no line mentions $needle)"
    ;;
esac
