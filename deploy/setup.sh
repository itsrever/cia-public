#!/usr/bin/env bash
# One-shot box setup for the CIA app. Run AS ROOT on the EC2 instance AFTER you've
# cloned the repo to /opt/cia (git clone with your creds, or scp the folder up):
#
#   sudo bash /opt/cia/deploy/setup.sh
#
# It creates the service user, installs bun, installs deps, and registers the
# systemd service. You then drop in /opt/cia/.env (chmod 600), and `systemctl start cia`. Idempotent — safe to re-run after a git pull.
set -euo pipefail

APP_DIR=/opt/cia
SVC_USER=cia
BUN=/home/$SVC_USER/.bun/bin/bun

[ -d "$APP_DIR" ] || { echo "ERROR: clone the repo to $APP_DIR first"; exit 1; }

echo "▸ service user ($SVC_USER)"
id -u "$SVC_USER" >/dev/null 2>&1 || useradd -m -s /bin/bash "$SVC_USER"
chown -R "$SVC_USER":"$SVC_USER" "$APP_DIR"

echo "▸ bun"
[ -x "$BUN" ] || sudo -iu "$SVC_USER" bash -c 'curl -fsSL https://bun.sh/install | bash'

echo "▸ dependencies"
sudo -iu "$SVC_USER" bash -c "cd $APP_DIR && $BUN install"

echo "▸ systemd service"
install -m 644 "$APP_DIR/deploy/cia.service" /etc/systemd/system/cia.service
systemctl daemon-reload
systemctl enable cia >/dev/null

echo
echo "✓ setup done. Before starting, make sure these exist on the box:"
echo "    $APP_DIR/.env            (chmod 600; see .env.example)"
echo "    $APP_DIR/public/fonts/*.otf   (optional: Roobert font files, if you hold a licence)"
echo
echo "  Then:   sudo systemctl start cia"
echo "  Check:  systemctl status cia  &&  curl -s localhost:3000/api/health"
echo "  Team:   connect the AWS VPN → http://<this box's private DNS>:3000"
