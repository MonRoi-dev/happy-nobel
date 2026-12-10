#!/usr/bin/env bash
set -euo pipefail

APP_DIR="${APP_DIR:-/home/david/Проекты/happy-nobel}"
SERVICE_NAME="${SERVICE_NAME:-happy-nobel.service}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/happy-nobel}"
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:3100/healthz}"
BRANCH="${DEPLOY_BRANCH:-main}"
LOCK_FILE="/tmp/happy-nobel-deploy.lock"
CHECK_ONLY="${1:-}"

exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "[deploy] Another deploy is already running. Exiting."
  exit 0
fi

cd "$APP_DIR"

send_tg_alert() {
  local message="$1"
  local creds
  creds=$(/usr/local/bin/node --input-type=module << 'NODE_EOF' 2>/dev/null || true
import { DatabaseSync } from 'node:sqlite';
try {
  const db = new DatabaseSync('./database.sqlite', { readOnly: true });
  const rows = db.prepare("SELECT key, value FROM app_settings WHERE key IN ('TG_BOT_TOKEN', 'TG_ADMIN_ID')").all();
  db.close();
  const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  if (map.TG_BOT_TOKEN && map.TG_ADMIN_ID) {
    process.stdout.write(`${map.TG_BOT_TOKEN}\n${map.TG_ADMIN_ID}`);
  }
} catch {}
NODE_EOF
  )
  local token admin_id
  token=$(printf '%s\n' "$creds" | sed -n '1p')
  admin_id=$(printf '%s\n' "$creds" | sed -n '2p')
  if [[ -n "$token" && -n "$admin_id" ]]; then
    curl -fsS --max-time 10 \
      -X POST "https://api.telegram.org/bot${token}/sendMessage" \
      --data-urlencode "chat_id=${admin_id}" \
      --data-urlencode "text=${message}" >/dev/null 2>&1 || true
  fi
}

restart_service() {
  if [[ "$(id -u)" -eq 0 ]]; then
    systemctl restart "$SERVICE_NAME"
  else
    sudo -n systemctl restart "$SERVICE_NAME"
  fi
}

wait_for_health() {
  local attempts=20
  for ((i=1; i<=attempts; i++)); do
    if curl -fsS --max-time 3 "$HEALTH_URL" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  return 1
}

PREV_SHA=$(git rev-parse HEAD)
REMOTE_SHA=$(GIT_TERMINAL_PROMPT=0 git ls-remote --heads origin "$BRANCH" | awk '{print $1}')

if [[ -z "$REMOTE_SHA" ]]; then
  echo "[deploy] Failed to resolve origin/$BRANCH"
  exit 1
fi

if [[ "$CHECK_ONLY" == "--if-changed" ]]; then
  if [[ "$PREV_SHA" == "$REMOTE_SHA" ]]; then
    exit 0
  fi
  GIT_TERMINAL_PROMPT=0 git fetch origin "$BRANCH" >/dev/null 2>&1 || exit 0
  if ! git merge-base --is-ancestor "$PREV_SHA" "origin/${BRANCH}" 2>/dev/null; then
    echo "[deploy] Skipping auto-deploy: local HEAD ($PREV_SHA) is not an ancestor of origin/$BRANCH."
    exit 0
  fi
fi

echo "[deploy] Updating $PREV_SHA -> $REMOTE_SHA"
PREV_LOCK_HASH=$(sha256sum package-lock.json | awk '{print $1}')

if [[ -f "$APP_DIR/database.sqlite" && -d "$BACKUP_DIR" ]]; then
  SHORT_PREV="${PREV_SHA:0:7}"
  BACKUP_DST="${BACKUP_DIR}/pre-deploy-${SHORT_PREV}-$(date +%Y%m%d%H%M%S).sqlite"
  /usr/local/bin/node --input-type=module -e "
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync('./database.sqlite', { readOnly: true });
    db.exec(\"VACUUM INTO '${BACKUP_DST}'\");
    db.close();
  "
  ls -1t "${BACKUP_DIR}"/pre-deploy-*.sqlite 2>/dev/null | tail -n +6 | xargs -r rm -f
fi

rollback() {
  local reason="$1"
  echo "[deploy] ERROR: $reason. Rolling back to $PREV_SHA..."
  git reset --hard "$PREV_SHA"
  local cur_lock_hash
  cur_lock_hash=$(sha256sum package-lock.json | awk '{print $1}')
  if [[ "$cur_lock_hash" != "$PREV_LOCK_HASH" ]]; then
    npm ci --no-audit --no-fund || true
  fi
  restart_service || true
  send_tg_alert "⚠️ Ошибка деплоя happy-nobel (${reason}). Выполнен авто-откат на ${PREV_SHA:0:7}."
  exit 1
}

GIT_TERMINAL_PROMPT=0 git fetch origin "$BRANCH" || rollback "git fetch failed"
git reset --hard "origin/${BRANCH}" || rollback "git reset failed"

NEW_LOCK_HASH=$(sha256sum package-lock.json | awk '{print $1}')
if [[ "$NEW_LOCK_HASH" != "$PREV_LOCK_HASH" ]]; then
  echo "[deploy] package-lock.json changed, running npm ci..."
  npm ci --no-audit --no-fund || rollback "npm ci failed"
else
  echo "[deploy] package-lock.json unchanged, skipping npm ci."
fi

npm run typecheck || rollback "typecheck failed"
restart_service || rollback "systemctl restart failed"

if ! wait_for_health; then
  rollback "health check timed out at ${HEALTH_URL}"
fi

NEW_SHA=$(git rev-parse --short HEAD)
COMMIT_TITLE=$(git log -1 --pretty=%s)
echo "[deploy] Success! Running $NEW_SHA ($COMMIT_TITLE)"
send_tg_alert "🚀 Деплой happy-nobel выполнен: ${NEW_SHA} — ${COMMIT_TITLE}"
