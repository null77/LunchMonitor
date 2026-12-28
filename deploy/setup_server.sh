#!/bin/bash
# One-time setup on the server, as root, from a copy of deploy/. Safe to run again, and after changing any file here.
#   sudo bash setup_server.sh HOST_NAME DEPLOY_USER      (DEPLOY_USER is in the docker group)
set -euo pipefail
cd "$(dirname "$0")"
host=${1:-} user=${2:-}
[[ $EUID == 0 && $host =~ ^[a-z0-9-]+(\.[a-z0-9-]+)+$ && $user =~ ^[a-z][a-z0-9_-]*$ ]] ||
  { echo 'usage: sudo bash setup_server.sh HOST_NAME DEPLOY_USER' >&2; exit 1; }
id -nG "$user" | grep -qw docker
docker network inspect edge > /dev/null
install -d -m 755 /opt/lunchmonitor
install -d -m 755 -o "$user" -g "$user" /opt/lunchmonitor/state
install -d -m 700 -o 10061 -g 10061 /opt/lunchmonitor/data
install -m 644 compose.yml /opt/lunchmonitor/compose.yml
printf 'LUNCHMONITOR_ORIGIN=https://%s\n' "$host" > /opt/lunchmonitor/site.env
chmod 644 /opt/lunchmonitor/site.env
install -m 755 lunchmonitor lunchmonitor-update /usr/local/bin/
install -m 644 lunchmonitor-update.service lunchmonitor-update.timer /etc/systemd/system/
sed -i "s/^User=DEPLOY_USER$/User=$user/" /etc/systemd/system/lunchmonitor-update.service
systemctl daemon-reload
systemctl enable --now lunchmonitor-update.timer
echo 'done: the first build is fetched within a couple of minutes (journalctl -u lunchmonitor-update)'
