import type { HealthSnapshot } from '../health/index.ts';
import { escapeHtml } from './telegram-blacklist.ts';

function formatUptime(uptimeSec: number): string {
  const days = Math.floor(uptimeSec / 86400);
  const hours = Math.floor((uptimeSec % 86400) / 3600);
  const mins = Math.floor((uptimeSec % 3600) / 60);
  if (days > 0) {
    return `${days}д ${hours}ч ${mins}м`;
  }
  if (hours > 0) {
    return `${hours}ч ${mins}м`;
  }
  return `${mins}м ${uptimeSec % 60}с`;
}

export function formatServerHealthReport(snapshot: HealthSnapshot): string {
  const statusIcon =
    snapshot.status === 'ok'
      ? '🟢 OK'
      : snapshot.status === 'degraded'
        ? '🟡 DEGRADED'
        : '🔴 ERROR';

  const tempStr =
    snapshot.system.cpuTempC !== null ? `${snapshot.system.cpuTempC.toFixed(1)} °C` : 'н/д';
  const diskStr =
    snapshot.system.diskFreeGb !== null ? `${snapshot.system.diskFreeGb.toFixed(2)} ГБ свободно` : 'н/д';

  return [
    '🩺 <b>Здоровье сервера (DevOps Health Check)</b>',
    '',
    `<b>Статус:</b> ${statusIcon}`,
    `<b>Версия (Git):</b> <code>${escapeHtml(snapshot.gitSha)}</code>`,
    `<b>Аптайм:</b> ${formatUptime(snapshot.uptimeSec)}`,
    '',
    '<b>Сервисы:</b>',
    `• SQLite: ${snapshot.checks.sqliteOk ? `🟢 OK (${snapshot.checks.sqliteLatencyMs} мс)` : '🔴 Ошибка'}`,
    `• HH.ru сессия: ${snapshot.checks.hhLoggedIn ? '🟢 Авторизована' : '🔴 Не выполнен вход'}`,
    `• Автоотклик: ${snapshot.checks.autoApplyEnabled ? '🟢 Включен' : '⚪ На паузе'}`,
    `• Капча: ${snapshot.checks.awaitingCaptcha ? '🟡 Ожидает ввода' : '🟢 Нет'}`,
    `• LLM: <code>${escapeHtml(snapshot.checks.llmModel)}</code> (${snapshot.checks.llmProvider})`,
    '',
    '<b>Ресурсы:</b>',
    `• ОЗУ (RSS / Heap): ${snapshot.system.rssMb} МБ / ${snapshot.system.heapUsedMb} МБ`,
    `• Load Average (1m): ${snapshot.system.loadAvg1m}`,
    `• Температура CPU: ${tempStr}`,
    `• Диск (eMMC): ${diskStr}`,
  ].join('\n');
}
