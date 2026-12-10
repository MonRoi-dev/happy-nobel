#!/usr/bin/env bash
set -euo pipefail

APP_DIR="${APP_DIR:-/home/david/Проекты/happy-nobel}"
SERVICE_NAME="${SERVICE_NAME:-happy-nobel.service}"
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:3100/healthz}"
FAIL_COUNT_FILE="/tmp/happy-nobel-watchdog-fails"
ALERT_STAMP_DIR="/tmp/happy-nobel-watchdog-alerts"
TEMP_THRESHOLD_MC="${TEMP_THRESHOLD_MC:-78000}"
MIN_DISK_FREE_KB="${MIN_DISK_FREE_KB:-2097152}"

mkdir -p "$ALERT_STAMP_DIR"

send_tg_alert_throttled() {
  local key="$1"
  local message="$2"
  local ttl_sec="${3:-3600}"
  local stamp_file="${ALERT_STAMP_DIR}/${key}.ts"
  local now
  now=$(date +%s)

  if [[ -f "$stamp_file" ]]; then
    local last
    last=$(cat "$stamp_file" 2>/dev/null || echo 0)
    if (( now - last < ttl_sec )); then
      return 0
    fi
  fi

  local creds
  creds=$(cd "$APP_DIR" && /usr/local/bin/node --input-type=module << 'NODE_EOF' 2>/dev/null || true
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
    if curl -fsS --max-time 10 \
      -X POST "https://api.telegram.org/bot${token}/sendMessage" \
      --data-urlencode "chat_id=${admin_id}" \
      --data-urlencode "text=${message}" >/dev/null 2>&1; then
      printf '%s' "$now" > "$stamp_file"
    fi
  fi
}

# 1. HTTP Health Check (restart after 2 consecutive failures)
if curl -fsS --max-time 5 "$HEALTH_URL" >/dev/null 2>&1; then
  printf '0' > "$FAIL_COUNT_FILE"
else
  fails=$(cat "$FAIL_COUNT_FILE" 2>/dev/null || echo 0)
  fails=$((fails + 1))
  printf '%s' "$fails" > "$FAIL_COUNT_FILE"
  echo "[watchdog] Health check failed ($fails/2) at $HEALTH_URL"
  if (( fails >= 2 )); then
    printf '0' > "$FAIL_COUNT_FILE"
    echo "[watchdog] Restarting $SERVICE_NAME..."
    systemctl restart "$SERVICE_NAME" || true
    send_tg_alert_throttled "health_restart" "⚠️ Watchdog: ${SERVICE_NAME} не отвечал на /healthz 2 проверки подряд и был автоматически перезапущен." 600
  fi
fi

# 2. SoC Temperature Check
if [[ -r /sys/class/thermal/thermal_zone0/temp ]]; then
  temp_mc=$(cat /sys/class/thermal/thermal_zone0/temp 2>/dev/null || echo 0)
  if [[ "$temp_mc" =~ ^[0-9]+$ ]] && (( temp_mc >= TEMP_THRESHOLD_MC )); then
    temp_c=$((temp_mc / 1000))
    send_tg_alert_throttled "cpu_temp" "🔥 Watchdog: высокая температура CPU на сервере (${temp_c} °C)." 3600
  fi
fi

# 3. Root eMMC Disk Space Check
avail_kb=$(df -Pk / | awk 'NR==2 {print $4}')
if [[ "$avail_kb" =~ ^[0-9]+$ ]] && (( avail_kb < MIN_DISK_FREE_KB )); then
  avail_mb=$((avail_kb / 1024))
  send_tg_alert_throttled "disk_low" "💾 Watchdog: мало свободного места на диске сервера (осталось ${avail_mb} МБ)." 3600
fi
