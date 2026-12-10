#!/usr/bin/env bash
set -euo pipefail

APP_DIR="${APP_DIR:-/home/david/Проекты/happy-nobel}"
SERVICE_NAME="${SERVICE_NAME:-happy-nobel.service}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/happy-nobel}"
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:3100/healthz}"
BRANCH="${DEPLOY_BRANCH:-main}"
LOCK_FILE="${DEPLOY_LOCK_FILE:-/tmp/happy-nobel-deploy.lock}"
CHECK_ONLY="${1:-}"
SKIP_CI_CHECK="${SKIP_CI_CHECK:-0}"
NODE_BIN="${NODE_BIN:-$(command -v node || echo /usr/local/bin/node)}"
REQ_FILE="scripts/hh-scraper/requirements.txt"
VENV_DIR="scripts/hh-scraper/.venv"

exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "[deploy] Another deploy is already running. Exiting."
  exit 0
fi

cd "$APP_DIR"

send_tg_alert() {
  local message="$1"
  local creds=""
  if ! creds=$("$NODE_BIN" --input-type=module << 'NODE_EOF'
import { DatabaseSync } from 'node:sqlite';
try {
  const db = new DatabaseSync('./database.sqlite', { readOnly: true });
  const rows = db.prepare("SELECT key, value FROM app_settings WHERE key IN ('TG_BOT_TOKEN', 'TG_ADMIN_ID')").all();
  db.close();
  const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  if (map.TG_BOT_TOKEN && map.TG_ADMIN_ID) {
    process.stdout.write(`${map.TG_BOT_TOKEN}\n${map.TG_ADMIN_ID}`);
  }
} catch (err) {
  process.stderr.write(`[deploy] warn: sqlite TG creds error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}
NODE_EOF
  ); then
    echo "[deploy] warn: failed reading TG creds from sqlite" >&2
    return 0
  fi
  local token admin_id
  token=$(printf '%s\n' "$creds" | sed -n '1p')
  admin_id=$(printf '%s\n' "$creds" | sed -n '2p')
  if [[ -n "$token" && -n "$admin_id" ]]; then
    printf 'url = "https://api.telegram.org/bot%s/sendMessage"\n' "$token" | \
      curl -fsS --max-time 10 -K - \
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
  local attempts="${HEALTH_WAIT_ATTEMPTS:-45}"
  for ((i=1; i<=attempts; i++)); do
    if curl -fsS --max-time 3 "$HEALTH_URL" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  return 1
}

check_remote_ci() {
  local target_sha="$1"
  if ! command -v gh >/dev/null 2>&1; then
    return 0
  fi
  if [[ -z "${GH_TOKEN:-}" && -z "${GITHUB_TOKEN:-}" ]] && ! gh auth status >/dev/null 2>&1; then
    return 0
  fi

  local origin_url gh_repo=""
  origin_url=$(git remote get-url origin 2>/dev/null || true)
  origin_url="${origin_url%/}"
  if [[ -n "${GH_REPO:-}" ]]; then
    gh_repo="$GH_REPO"
  elif [[ "$origin_url" =~ github\.com(:[0-9]+)?[:/]([^/]+/[^/]+)$ ]]; then
    gh_repo="${BASH_REMATCH[2]}"
    gh_repo="${gh_repo%.git}"
  fi

  if [[ -z "$gh_repo" ]]; then
    echo "[deploy] warn: could not infer GitHub repo from origin ($origin_url), skipping CI check." >&2
    return 0
  fi

  local api_out
  if ! api_out=$(gh api "repos/${gh_repo}/commits/${target_sha}/check-runs" 2>&1); then
    echo "[deploy] Skipping auto-deploy: failed to fetch CI check-runs for ${target_sha:0:7}: $api_out"
    exit 0
  fi

  local ci_verdict=""
  if ! ci_verdict=$(printf '%s' "$api_out" | "$NODE_BIN" --input-type=module -e '
import fs from "node:fs";
let data;
try {
  data = JSON.parse(fs.readFileSync(0, "utf8"));
} catch (err) {
  console.log(`invalid JSON response: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
const runs = Array.isArray(data.check_runs) ? data.check_runs : [];
if (runs.length === 0) {
  console.log("pending: no check-runs found");
  process.exit(1);
}
const allowed = new Set(["success", "skipped", "neutral"]);
const pending = runs.filter((r) => r.status !== "completed");
if (pending.length > 0) {
  console.log(`pending: ${pending.map((r) => `${r.name}(${r.status})`).join(", ")}`);
  process.exit(1);
}
const failed = runs.filter((r) => !allowed.has(r.conclusion));
if (failed.length > 0) {
  console.log(`failed: ${failed.map((r) => `${r.name}(${r.conclusion ?? "null"})`).join(", ")}`);
  process.exit(2);
}
console.log(`ok: ${runs.map((r) => `${r.name}(${r.conclusion})`).join(", ")}`);
'
  ); then
    echo "[deploy] Skipping auto-deploy for ${target_sha:0:7} ($ci_verdict)."
    exit 0
  fi

  echo "[deploy] CI check-runs passed for ${target_sha:0:7} ($ci_verdict)."
}

PREV_SHA=$(git rev-parse HEAD)
REMOTE_SHA=$(GIT_TERMINAL_PROMPT=0 git ls-remote --heads origin "$BRANCH" | awk 'NR==1{print $1}')

if [[ -z "$REMOTE_SHA" ]]; then
  echo "[deploy] Failed to resolve origin/$BRANCH" >&2
  exit 1
fi

if [[ "$CHECK_ONLY" == "--if-changed" ]]; then
  if [[ "$PREV_SHA" == "$REMOTE_SHA" ]]; then
    exit 0
  fi
  GIT_TERMINAL_PROMPT=0 git fetch origin "$BRANCH" >/dev/null 2>&1 || exit 0
  if ! git merge-base --is-ancestor "$PREV_SHA" "$REMOTE_SHA" 2>/dev/null; then
    echo "[deploy] Skipping auto-deploy: local HEAD ($PREV_SHA) is not an ancestor of $REMOTE_SHA."
    exit 0
  fi
  if [[ "$SKIP_CI_CHECK" != "1" ]]; then
    check_remote_ci "$REMOTE_SHA"
  fi
fi

echo "[deploy] Updating $PREV_SHA -> $REMOTE_SHA"
PREV_LOCK_HASH=$(sha256sum package-lock.json | awk '{print $1}')
PREV_REQ_HASH=""
if [[ -f "$REQ_FILE" ]]; then
  PREV_REQ_HASH=$(sha256sum "$REQ_FILE" | awk '{print $1}')
fi

mkdir -p "$BACKUP_DIR" 2>/dev/null || true
if [[ -f "$APP_DIR/database.sqlite" ]]; then
  if ! [[ -d "$BACKUP_DIR" && -w "$BACKUP_DIR" ]]; then
    echo "[deploy] ERROR: Backup directory '$BACKUP_DIR' does not exist or is not writable." >&2
    send_tg_alert "❌ Деплой happy-nobel отменён: каталог бэкапов ${BACKUP_DIR} недоступен для записи."
    exit 1
  fi
  SHORT_PREV="${PREV_SHA:0:7}"
  BACKUP_DST="${BACKUP_DIR}/pre-deploy-${SHORT_PREV}-$(date +%Y%m%d%H%M%S).sqlite"
  if ! BACKUP_DST="$BACKUP_DST" "$NODE_BIN" --input-type=module << 'NODE_EOF'
import { DatabaseSync } from 'node:sqlite';
const dst = process.env.BACKUP_DST;
if (!dst || dst.includes('\0')) {
  throw new Error('Invalid BACKUP_DST');
}
const escaped = dst.replace(/'/g, "''");
const db = new DatabaseSync('./database.sqlite', { readOnly: true });
try {
  db.exec(`VACUUM INTO '${escaped}'`);
} finally {
  db.close();
}
NODE_EOF
  then
    echo "[deploy] ERROR: SQLite pre-deploy backup failed at $BACKUP_DST." >&2
    send_tg_alert "❌ Деплой happy-nobel отменён: ошибка создания бэкапа БД."
    exit 1
  fi
  ls -1t "${BACKUP_DIR}"/pre-deploy-*.sqlite 2>/dev/null | tail -n +6 | xargs -r rm -f
fi

rollback() {
  trap - ERR
  set +e
  local reason="$1"
  echo "[deploy] ERROR: $reason. Rolling back to $PREV_SHA..." >&2
  local deployed_lock_hash="" deployed_req_hash=""
  if [[ -f package-lock.json ]]; then
    deployed_lock_hash=$(sha256sum package-lock.json | awk '{print $1}')
  fi
  if [[ -f "$REQ_FILE" ]]; then
    deployed_req_hash=$(sha256sum "$REQ_FILE" | awk '{print $1}')
  fi
  git reset --hard "$PREV_SHA"
  local restored_lock_hash=""
  if [[ -f package-lock.json ]]; then
    restored_lock_hash=$(sha256sum package-lock.json | awk '{print $1}')
  fi
  if [[ "$deployed_lock_hash" != "$PREV_LOCK_HASH" || "$restored_lock_hash" != "$PREV_LOCK_HASH" ]]; then
    npm ci --no-audit --no-fund || true
  fi
  if [[ -f "$REQ_FILE" ]]; then
    local restored_req_hash
    restored_req_hash=$(sha256sum "$REQ_FILE" | awk '{print $1}')
    if [[ "$deployed_req_hash" != "$PREV_REQ_HASH" || "$restored_req_hash" != "$PREV_REQ_HASH" || ! -x "$VENV_DIR/bin/pip" ]]; then
      rm -rf "$VENV_DIR" || true
      (python3 -m venv "$VENV_DIR" && "$VENV_DIR/bin/pip" install --no-input -r "$REQ_FILE") || rm -rf "$VENV_DIR" || true
    fi
  fi
  restart_service || true
  local health_status="(health FAILED!)"
  if wait_for_health; then
    health_status="(health OK)"
  fi
  send_tg_alert "⚠️ Ошибка деплоя happy-nobel (${reason}). Выполнен авто-откат на ${PREV_SHA:0:7} ${health_status}."
  exit 1
}

trap 'rollback "unexpected error at line $LINENO"' ERR

GIT_TERMINAL_PROMPT=0 git fetch origin "$BRANCH" || rollback "git fetch failed"
git reset --hard "$REMOTE_SHA" || rollback "git reset failed"

NEW_LOCK_HASH=$(sha256sum package-lock.json | awk '{print $1}')
if [[ "$NEW_LOCK_HASH" != "$PREV_LOCK_HASH" ]]; then
  echo "[deploy] package-lock.json changed, running npm ci..."
  npm ci --no-audit --no-fund || rollback "npm ci failed"
else
  echo "[deploy] package-lock.json unchanged, skipping npm ci."
fi

if [[ -f "$REQ_FILE" ]]; then
  NEW_REQ_HASH=$(sha256sum "$REQ_FILE" | awk '{print $1}')
  if [[ ! -x "$VENV_DIR/bin/pip" || "$NEW_REQ_HASH" != "$PREV_REQ_HASH" ]]; then
    echo "[deploy] Syncing Python venv at $VENV_DIR..."
    rm -rf "$VENV_DIR"
    if ! python3 -m venv "$VENV_DIR"; then
      rm -rf "$VENV_DIR"
      rollback "python3-venv failed (install: sudo apt install python3-venv)"
    fi
    "$VENV_DIR/bin/pip" install --no-input -r "$REQ_FILE" || rollback "pip install failed"
  else
    echo "[deploy] Python requirements unchanged, skipping pip install."
  fi
fi

npm run typecheck || rollback "typecheck failed"
restart_service || rollback "systemctl restart failed"

if ! wait_for_health; then
  rollback "health check timed out at ${HEALTH_URL}"
fi

trap - ERR

NEW_SHA=$(git rev-parse --short HEAD)
COMMIT_TITLE=$(git log -1 --pretty=%s)
echo "[deploy] Success! Running $NEW_SHA ($COMMIT_TITLE)"
send_tg_alert "🚀 Деплой happy-nobel выполнен: ${NEW_SHA} — ${COMMIT_TITLE}"
