#!/usr/bin/env bash
# Runs Nyaya on a server with Docker. See docs/deployment.md.
set -euo pipefail
cd "$(dirname "$0")"

usage() {
  cat <<'TXT'
Usage: ./nyaya.sh <command>

  init <domain>       first time: make the data key and settings
  setup <options>     create an office and its administrator, for example
                      setup --office "Smith & Lee LLP" --admin jsmith --name "J. Smith" --role Partner
  start               start Nyaya (builds it the first time)
  stop                stop Nyaya
  status              is it running, is the disk filling up, when was the last backup
  logs                follow the server's messages
  backup              make a backup now
  check-backup [name]    test that a backup can be restored (newest if no name)
  restore <name>      replace the live data with a backup
  law                 download the full law library (about 11,000 sections)
  update              back up, then rebuild and restart after a "git pull"
TXT
}

dc() { docker compose "$@"; }
tool() { dc run --rm --no-deps -T app node --disable-warning=ExperimentalWarning "$@"; }
backups_dir() { local d; d=$(sed -n 's/^NYAYA_BACKUPS=//p' .env | tail -1); echo "${d:-./backups}"; }
newest() { ls -1 "$(backups_dir)/nyaya" 2>/dev/null | grep '^nyaya-' | sort | tail -1 || true; }
running() { [ -n "$(dc ps -q --status running app 2>/dev/null)" ]; }
ready() { [ -f .env ] && [ -f nyaya.env ] && [ -s secrets/data_key ] || { echo "Run ./nyaya.sh init <domain> first." >&2; exit 1; }; }

# Tools that write to the data need the server stopped, and it is started
# again only if it was running and the tool succeeded.
while_stopped() {
  local was=0
  if running; then was=1; echo "Stopping Nyaya..."; dc stop app; fi
  "$@" || { echo "That did not work. Nyaya is stopped; start it with ./nyaya.sh start once this is sorted out." >&2; exit 1; }
  if [ "$was" = 1 ]; then dc start app; fi
}

backup_now() { tool server/backup.js; }

cmd=${1:-}; [ $# -gt 0 ] && shift
case "$cmd" in
  init)
    domain=${1:-}; [ -n "$domain" ] || { usage; exit 1; }
    case "$(uname -s)" in Linux) [ "$(id -u)" = 0 ] || [ "$(id -u)" = 1000 ] || { echo "Run this with sudo, so the server can be given its key and backup folder." >&2; exit 1; } ;; esac
    umask 077
    mkdir -p secrets
    if [ -s secrets/data_key ]; then echo "Keeping the data key that is already here."
    else head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > secrets/data_key; fi
    # The server runs as user 1000 in the container and must read the key.
    chmod 600 secrets/data_key; if [ "$(id -u)" = 0 ]; then chown 1000 secrets/data_key; fi
    [ -f .env ] || printf 'NYAYA_DOMAIN=%s\n# Where backups go. A different disk is safer than this one.\nNYAYA_BACKUPS=./backups\n' "$domain" > .env
    [ -f nyaya.env ] || cp nyaya.env.example nyaya.env
    mkdir -p "$(backups_dir)"; if [ "$(id -u)" = 0 ]; then chown 1000 "$(backups_dir)"; fi
    echo "Done. Now:"
    echo "  1. Copy deploy/secrets/data_key to a password manager. Without it, no backup can ever be opened."
    echo "  2. Put your Claude key in deploy/nyaya.env."
    echo "  3. ./nyaya.sh setup --office ... --admin ... --name ... --role ..."
    echo "  4. ./nyaya.sh start"
    ;;
  setup) ready; dc build -q app; while_stopped tool server/setup.js "$@" ;;
  start)
    ready
    if dc up -d --build --wait --wait-timeout 120; then echo "Nyaya is running at https://$(sed -n 's/^NYAYA_DOMAIN=//p' .env)"
    else dc logs --tail 15 app; dc stop; exit 1; fi
    ;;
  stop) dc stop ;;
  logs) dc logs -f --tail 100 app ;;
  status)
    ready; dc ps
    echo; echo "Newest backup: $(newest || true)"
    df -h "$(backups_dir)" | tail -2
    ;;
  backup) ready; while_stopped backup_now; echo "Newest backup: $(newest)" ;;
  check-backup)
    ready; name=${1:-$(newest)}; [ -n "$name" ] || { echo "There is no backup yet."; exit 1; }
    while_stopped tool server/restore.js "/backups/nyaya/$name"
    ;;
  restore)
    ready; name=${1:-}; [ -n "$name" ] || { echo "Which backup? One of:"; ls -1 "$(backups_dir)/nyaya"; exit 1; }
    read -r -p "Replace the live data with $name? The current data is moved aside, not deleted. Type yes: " a
    [ "$a" = yes ] || { echo "Nothing changed."; exit 1; }
    while_stopped tool server/restore.js "/backups/nyaya/$name" --apply
    ;;
  law) ready; tool law/build.js; if running; then dc restart app; fi ;;
  update) ready; while_stopped backup_now; dc up -d --build --wait --wait-timeout 120 ;;
  *) usage; [ -z "$cmd" ] || exit 1 ;;
esac
