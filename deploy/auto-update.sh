#!/usr/bin/env bash
# Poll GitHub for new commits on main; if there are any, pull + reinstall + restart.
# Runs behind the VPN/private subnet (no inbound needed). Wired via cia-update.timer.
# Requires a read-only deploy key so `git fetch` works unattended (see docs/RUNBOOK.md).
set -euo pipefail

APP_DIR=/opt/cia
U=cia
BUN=/home/$U/.bun/bin/bun
run() { sudo -u "$U" "$@"; }

cd "$APP_DIR"
run git fetch --quiet origin main
if [ "$(run git rev-parse HEAD)" = "$(run git rev-parse origin/main)" ]; then
  exit 0   # already up to date
fi

echo "$(date -u +%FT%TZ) updating to $(run git rev-parse --short origin/main)"
run git reset --hard origin/main
run "$BUN" install
systemctl restart cia
echo "restarted"
