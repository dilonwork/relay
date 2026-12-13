#!/bin/bash
# Relay auto-update (ticket b5149295): runs every 3 hours (the log shows
# runs at :33 UTC, e.g. 01:33, 04:33, 07:33, 10:33, 13:33 — see
# ~/relay-auto-update.log). The trigger was not found in the opc/root
# crontab, /etc/cron.d, or systemd timers on dylannet-2, so the exact
# trigger file is not recorded here; the schedule is the log's.
# Pulls the latest main from GitHub; if there is an update, builds and
# restarts the service; if there is no update, does nothing. On failure
# it rolls back to the pre-update version and restarts, so the service
# stays up.
# Live path: /home/opc/relay-auto-update.sh on dylannet-2.
# Usage: ~/relay-auto-update.sh; log: ~/relay-auto-update.log.
# Note: .env (the relay_app password) is an untracked file — git pull
# and git reset --hard never touch it.
# The frontend check hits nginx on :80, which serves the production
# build from dist. It used to hit the Vite dev server on :3000, which
# no longer listens (ticket b5149295) — a check against :3000 would
# fail every update and roll it back. The backend check hits
# :8890/api/health. The script never touches nginx.
# This file is the English source of truth (the Relay system is
# English-only); the live script's comments were translated, the
# logic is identical.
set -u
cd ~/relay || { echo "ERROR: Relay directory not found"; exit 1; }
LOG=~/relay-auto-update.log
log() { echo "$(date '+%Y-%m-%d %H:%M:%S %Z') $*" | tee -a "$LOG"; }

rollback() {
  log "Rolling back to $LOCAL"
  git reset --hard "$LOCAL" >>"$LOG" 2>&1
  npm run build >>"$LOG" 2>&1 || true
  sudo systemctl restart relay
  sleep 5
  log "ROLLED_BACK $LOCAL service=$(systemctl is-active relay)"
}

git fetch origin --quiet 2>&1 | tee -a "$LOG"
LOCAL=$(git rev-parse HEAD)
REMOTE=$(git rev-parse origin/main)
if [ "$LOCAL" = "$REMOTE" ]; then
  log "NO_UPDATE $LOCAL"
  exit 0
fi
log "UPDATE_AVAILABLE $LOCAL -> $REMOTE"

CHANGED_FILES=$(git diff --name-only "$LOCAL" "$REMOTE")
if ! git pull origin main >>"$LOG" 2>&1; then
  log "ERROR: git pull failed, service untouched"
  exit 1
fi
if echo "$CHANGED_FILES" | grep -qE '^(package\.json|package-lock\.json)$'; then
  log "package.json changed, running npm install"
  if ! npm install >>"$LOG" 2>&1; then
    log "ERROR: npm install failed, rolling back"
    rollback
    exit 1
  fi
fi
if ! npm run build >>"$LOG" 2>&1; then
  log "ERROR: npm run build failed, rolling back"
  rollback
  exit 1
fi
sudo systemctl restart relay
sleep 5
if [ "$(systemctl is-active relay)" != "active" ]; then
  log "ERROR: service not active after restart, rolling back"
  rollback
  exit 1
fi
# Port 80 redirects to 443 (ticket ad5e67f9); check the frontend over
# HTTPS against the local nginx, keeping TLS verification (the
# certificate is for the public IP, resolved to localhost here).
FRONT_CODE=$(curl -s -o /dev/null -w "%{http_code}" --max-time 10 --resolve 129.146.97.44:443:127.0.0.1 https://129.146.97.44/ || echo 000)
if [ "$FRONT_CODE" != "200" ]; then
  log "ERROR: verification failed, frontend returned $FRONT_CODE (expected 200), rolling back"
  rollback
  exit 1
fi
if ! curl -s --max-time 10 http://127.0.0.1:8890/api/health | grep -q '"status":"ok"'; then
  log "ERROR: verification failed, backend health is not ok, rolling back"
  rollback
  exit 1
fi
NEW_HEAD=$(git rev-parse HEAD)
NEW_MSG=$(git log --oneline -1)
log "UPDATED $LOCAL -> $NEW_HEAD ($NEW_MSG)"
exit 0
