import { asc, eq } from 'drizzle-orm';
import { InlineKeyboard, type Bot, type Context } from 'grammy';
import type { AppDatabase } from '../../db/index.ts';
import {
  searchFilters,
  vacancyCandidates,
  type SearchFilter,
  type VacancyCandidate,
} from '../../db/schema.ts';
import type { IConfigStore, SafeResult } from '../config-store/index.ts';
import type {
  ISniperService,
  ScoreBucketLabel,
  SniperBucketStats,
  SniperStatusSummary,
} from '../sniper/index.ts';
import { escapeHtml } from './telegram-blacklist.ts';
import type { BotContext } from './telegram-wizards.ts';

interface ParsedFitDetails {
  readonly fitScore: number | null;
  readonly mustHaveMissing: string[];
  readonly matchedMustHaves: string[];
  readonly seniorityFit: 'under' | 'match' | 'over' | null;
  readonly redFlags: string[];
  readonly reasoning: string | null;
}

const REPORT_BUCKET_ORDER: ReadonlyArray<ScoreBucketLabel> = ['90-100', '80-89', '70-79', '<70'];

function formatCandidateAgeHours(publishedAt: string, nowMs: number): string {
  const publishedMs = Date.parse(publishedAt);
  if (Number.isNaN(publishedMs)) {
    return 'н/д';
  }
  const hours = Math.max(0, (nowMs - publishedMs) / 3_600_000);
  if (hours < 1) {
    return `${Math.max(1, Math.round(hours * 60))} мин`;
  }
  if (hours < 24) {
    return `${Math.round(hours)} ч`;
  }
  return `${Math.round(hours)} ч (${Math.floor(hours / 24)} д)`;
}

function formatDurationMinutes(ms: number): string {
  const totalMinutes = Math.max(1, Math.ceil(ms / 60_000));
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  if (hours > 0 && mins > 0) {
    return `${hours}ч ${mins}м`;
  }
  if (hours > 0) {
    return `${hours}ч`;
  }
  return `${mins}м`;
}

function formatCandidateSalary(candidate: VacancyCandidate): string {
  const { salaryFrom, salaryTo, currency, gross } = candidate;
  if (salaryFrom == null && salaryTo == null) {
    return 'Не указана';
  }
  const cur = currency && currency.trim().length > 0 ? currency.trim() : 'RUR';
  let base: string;
  if (salaryFrom != null && salaryTo != null) {
    base = `${salaryFrom}–${salaryTo} ${cur}`;
  } else if (salaryFrom != null) {
    base = `от ${salaryFrom} ${cur}`;
  } else {
    base = `до ${salaryTo} ${cur}`;
  }

  if (gross === false) {
    return `${base} (на руки)`;
  }
  if (gross === true) {
    return `${base} (до вычета)`;
  }
  return base;
}

function parseCandidateFitJson(fitJson: string | null | undefined): ParsedFitDetails {
  const empty: ParsedFitDetails = {
    fitScore: null,
    mustHaveMissing: [],
    matchedMustHaves: [],
    seniorityFit: null,
    redFlags: [],
    reasoning: null,
  };
  if (!fitJson || fitJson.trim().length === 0) {
    return empty;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(fitJson);
  } catch {
    return empty;
  }

  if (typeof parsed !== 'object' || parsed === null) {
    return empty;
  }

  const obj = parsed as Record<string, unknown>;
  const toStringArray = (val: unknown): string[] =>
    Array.isArray(val)
      ? val
          .filter((item): item is string => typeof item === 'string')
          .map((item) => item.trim())
          .filter((item) => item.length > 0)
      : [];

  const seniorityFit =
    obj.seniorityFit === 'under' || obj.seniorityFit === 'match' || obj.seniorityFit === 'over'
      ? obj.seniorityFit
      : null;

  const fitScore =
    typeof obj.fitScore === 'number' && Number.isFinite(obj.fitScore)
      ? Math.round(obj.fitScore)
      : null;

  const reasoning =
    typeof obj.reasoning === 'string' && obj.reasoning.trim().length > 0
      ? obj.reasoning.trim()
      : null;

  return {
    fitScore,
    mustHaveMissing: toStringArray(obj.mustHaveMissing),
    matchedMustHaves: toStringArray(obj.matchedMustHaves),
    seniorityFit,
    redFlags: toStringArray(obj.redFlags),
    reasoning,
  };
}

function formatSeniorityFitLabel(fit: 'under' | 'match' | 'over'): string {
  if (fit === 'under') return 'ниже требуемого (under)';
  if (fit === 'over') return 'выше требуемого (over)';
  return 'соответствует (match)';
}

function truncateLabel(raw: string, maxLen: number): string {
  const trimmed = raw.trim();
  if (trimmed.length <= maxLen) {
    return trimmed;
  }
  return `${trimmed.slice(0, Math.max(1, maxLen - 1))}…`;
}

export function formatSniperDashboardText(
  summary: SniperStatusSummary,
  nowMs = Date.now()
): string {
  const circuitBadge =
    summary.scraperCircuitState === 'OPEN'
      ? '🔴 OPEN (пауза)'
      : summary.scraperCircuitState === 'HALF_OPEN'
        ? '🟡 HALF_OPEN'
        : '🟢 CLOSED';

  const lines: string[] = [
    '🎯 <b>Снайпер-режим HH.ru — Панель и очередь</b>',
    '',
    `<b>Снайпер:</b> ${summary.enabled ? '🟢 ВКЛ' : '⚪ ВЫКЛ'} | <b>Dry-Run:</b> ${summary.dryRun ? '🧪 ВКЛ' : '⚪ ВЫКЛ'}`,
    `<b>Источник поиска:</b> <code>${escapeHtml(summary.searchSource)}</code> | <b>Скрапер:</b> ${circuitBadge}`,
  ];

  const gov = summary.governor;
  if (gov) {
    const halvedNote = gov.isBudgetHalvedToday ? ' ⚠️ <i>(урезан вдвое после капчи)</i>' : '';
    lines.push(
      `<b>Бюджет сегодня:</b> ${gov.todayApplied}/${gov.effectiveDailyLimit}${halvedNote}`,
      `<b>За час (отклики / действия):</b> ${gov.hourlyApplied}/${gov.hourlyLimit} (всего действий: ${gov.actionsLastHour}/${gov.maxActionsPerHour})`,
      `<b>Рабочее окно:</b> ${gov.inWorkHours ? '🟢 Активно' : '🌙 Вне рабочих часов'}`
    );

    if (gov.captchaCooldownUntil !== null && gov.captchaCooldownUntil > nowMs) {
      lines.push(
        `🛑 <b>Капча-пауза:</b> осталось ${formatDurationMinutes(gov.captchaCooldownUntil - nowMs)}`
      );
    } else if (gov.nextApplyAllowedAt !== null && gov.nextApplyAllowedAt > nowMs) {
      lines.push(
        `⏳ <b>Пауза до след. отклика:</b> ${formatDurationMinutes(gov.nextApplyAllowedAt - nowMs)}`
      );
    }
  } else {
    lines.push('<b>Губернатор бюджета:</b> <i>не подключен</i>');
  }

  const c = summary.counts;
  lines.push(
    '',
    '📊 <b>Воронка кандидатов:</b>',
    `• Shortlist: <b>${c.shortlisted ?? 0}</b> | На одобрении: <b>${c.approval_pending ?? 0}</b>`,
    `• В очереди: <b>${c.queued ?? 0}</b> | Отправлено: <b>${c.applied ?? 0}</b> | Отсеяно: <b>${c.rejected ?? 0}</b>`,
    ''
  );

  const top = summary.topQueue.slice(0, 5);
  if (top.length === 0) {
    lines.push('📭 <b>Топ очереди (пусто):</b> нет готовых вакансий к отправке.');
  } else {
    lines.push(`🔥 <b>Топ-${top.length} в очереди (по Final Score):</b>`);
    for (let i = 0; i < top.length; i++) {
      const item = top[i]!;
      const age = formatCandidateAgeHours(item.publishedAt, nowMs);
      const responses = item.responsesCount !== null && item.responsesCount !== undefined
        ? `${item.responsesCount} откл.`
        : 'откл. н/д';
      lines.push(
        `${i + 1}. <a href="${escapeHtml(item.url)}"><b>${escapeHtml(item.name)}</b></a> — ${escapeHtml(item.companyName)}`,
        `   ⭐ Final: <b>${item.finalScore ?? 0}</b> (Fit ${item.fitScore ?? 0} / Chance ${item.chanceScore ?? 0}) | 👥 ${responses} | 🕒 ${age}`
      );
    }
  }

  return lines.join('\n');
}

export function buildSniperDashboardKeyboard(summary: SniperStatusSummary): InlineKeyboard {
  const kb = new InlineKeyboard();
  const top = summary.topQueue.slice(0, 5);

  for (let i = 0; i < top.length; i++) {
    const item = top[i]!;
    const score = item.finalScore ?? 0;
    kb.text(`🚀 #${i + 1} (${score})`, `sniper:now:${item.vacancyId}`)
      .text(`❌ #${i + 1}`, `sniper:skip:${item.vacancyId}`)
      .row();
  }

  kb.text('🔍 Сбор сейчас', 'sniper:discover')
    .text(`🧪 Dry-Run: ${summary.dryRun ? 'ВКЛ' : 'ВЫКЛ'}`, 'sniper:toggle_dryrun')
    .row()
    .text('⚙️ Настройки снайпера', 'sniper:settings')
    .text('📊 Отчёт за 7 дней', 'sniper:weekly')
    .row()
    .text('🔄 Обновить', 'sniper:refresh')
    .text('◀️ В меню', 'menu:back_to_main');

  return kb;
}

export function formatSniperApprovalCard(
  candidate: VacancyCandidate,
  nowMs = Date.now()
): string {
  const fit = parseCandidateFitJson(candidate.fitJson);
  const salaryText = formatCandidateSalary(candidate);
  const ageText = formatCandidateAgeHours(candidate.publishedAt, nowMs);
  const responsesText =
    candidate.responsesCount !== null && candidate.responsesCount !== undefined
      ? String(candidate.responsesCount)
      : 'н/д';
  const recruiterOnlineText =
    candidate.recruiterOnline === true
      ? '🟢 Да'
      : candidate.recruiterOnline === false
        ? '⚪ Нет'
        : 'н/д';
  const fitVal = candidate.fitScore ?? fit.fitScore ?? 0;
  const chanceVal = candidate.chanceScore ?? 0;
  const finalVal = candidate.finalScore ?? 0;

  const lines: string[] = [
    '🎯 <b>Снайпер: требуется одобрение отклика</b>',
    '',
    `💼 <b><a href="${escapeHtml(candidate.url)}">${escapeHtml(candidate.name)}</a></b>`,
    `🏢 <b>Компания:</b> ${escapeHtml(candidate.companyName)}`,
    `💰 <b>Зарплата:</b> ${escapeHtml(salaryText)}`,
    '',
    `📈 <b>Final / Fit / Chance:</b> <b>${finalVal}</b> / ${fitVal} / ${chanceVal}`,
    `👥 <b>Откликов:</b> ${responsesText} | 🕒 <b>Возраст:</b> ${ageText} | 👤 <b>Рекрутер онлайн:</b> ${recruiterOnlineText}`,
  ];

  if (fit.seniorityFit) {
    lines.push(`📏 <b>Уровень (seniority):</b> ${escapeHtml(formatSeniorityFitLabel(fit.seniorityFit))}`);
  }

  if (fit.mustHaveMissing.length > 0) {
    lines.push(
      `⚠️ <b>Пробелы (must-have):</b> ${fit.mustHaveMissing.map((item) => escapeHtml(item)).join(', ')}`
    );
  }

  if (fit.redFlags.length > 0) {
    lines.push(
      `🚩 <b>Красные флаги:</b> ${fit.redFlags.map((item) => escapeHtml(item)).join(', ')}`
    );
  }

  if (fit.reasoning) {
    lines.push('', `💡 <b>Оценка ИИ:</b> <i>${escapeHtml(fit.reasoning)}</i>`);
  }

  return lines.join('\n');
}

export function buildSniperApprovalKeyboard(vacancyId: string): InlineKeyboard {
  return new InlineKeyboard()
    .text('✅ В очередь (отклик)', `sniper:approve:${vacancyId}`)
    .row()
    .text('❌ Пропустить', `sniper:reject:${vacancyId}`)
    .text('🚫 Компанию в ЧС', `sniper:bl:${vacancyId}`);
}

export function formatWeeklySniperReport(
  buckets: ReadonlyArray<SniperBucketStats>
): string {
  const byLabel = new Map<ScoreBucketLabel, SniperBucketStats>();
  for (const item of buckets) {
    byLabel.set(item.bucket, item);
  }

  let totalApplied = 0;
  let totalViewed = 0;
  let totalInvitations = 0;
  let totalDiscards = 0;

  const lines: string[] = [
    '📊 <b>Еженедельный отчёт Снайпера (за 7 дней)</b>',
    '',
  ];

  for (const label of REPORT_BUCKET_ORDER) {
    const stat = byLabel.get(label) ?? {
      bucket: label,
      appliedCount: 0,
      viewedCount: 0,
      invitationCount: 0,
      discardCount: 0,
    };

    totalApplied += stat.appliedCount;
    totalViewed += stat.viewedCount;
    totalInvitations += stat.invitationCount;
    totalDiscards += stat.discardCount;

    const inviteRate =
      stat.appliedCount > 0
        ? ((stat.invitationCount / stat.appliedCount) * 100).toFixed(1)
        : '0.0';

    lines.push(
      `• <b>Score ${escapeHtml(label)}:</b> откл. <b>${stat.appliedCount}</b> | просм. ${stat.viewedCount} | 🟢 пригл. <b>${stat.invitationCount}</b> (${inviteRate}%) | 🔴 отк. ${stat.discardCount}`
    );
  }

  const totalInviteRate =
    totalApplied > 0 ? ((totalInvitations / totalApplied) * 100).toFixed(1) : '0.0';

  lines.push(
    '',
    `<b>Итого:</b> откл. <b>${totalApplied}</b> | просм. ${totalViewed} | 🟢 пригл. <b>${totalInvitations}</b> (${totalInviteRate}%) | 🔴 отк. ${totalDiscards}`
  );

  return lines.join('\n');
}

export function buildWeeklySniperReportKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text('🎯 Назад к снайперу', 'sniper:refresh')
    .text('◀️ В меню', 'menu:back_to_main');
}

export function buildFiltersManagerText(filters: ReadonlyArray<SearchFilter>): string {
  const lines: string[] = [
    `🔍 <b>Поисковые фильтры HH.ru (${filters.length})</b>`,
    '',
  ];

  if (filters.length === 0) {
    lines.push(
      '<i>Фильтры поиска ещё не настроены.</i>',
      'Нажмите <b>➕ Добавить фильтр</b>, чтобы создать первый поисковый запрос.'
    );
    return lines.join('\n');
  }

  for (const f of filters) {
    const badge = f.isActive ? '🟢' : '⚪';
    const metaParts: string[] = [];
    if (f.areaId) metaParts.push(`регион: <code>${escapeHtml(f.areaId)}</code>`);
    if (f.schedule) metaParts.push(`график: <code>${escapeHtml(f.schedule)}</code>`);
    if (f.salaryFrom !== null && f.salaryFrom !== undefined) metaParts.push(`ЗП от: <b>${f.salaryFrom}</b>`);
    if (f.excludedWords) metaParts.push(`искл: <i>${escapeHtml(f.excludedWords)}</i>`);

    const metaStr = metaParts.length > 0 ? metaParts.join(' | ') : 'без доп. ограничений';
    lines.push(
      `${badge} <b>#${f.id}</b> — <code>${escapeHtml(f.queryText)}</code>`,
      `   ${metaStr}`
    );
  }

  return lines.join('\n');
}

export function buildFiltersManagerKeyboard(filters: ReadonlyArray<SearchFilter>): InlineKeyboard {
  const kb = new InlineKeyboard();

  for (const f of filters) {
    const badge = f.isActive ? '🟢' : '⚪';
    kb.text(`${badge} #${f.id} ${truncateLabel(f.queryText, 22)}`, `filters:toggle:${f.id}`)
      .text(`🗑 #${f.id}`, `filters:del:${f.id}`)
      .row();
  }

  kb.text('➕ Добавить фильтр', 'filters:add')
    .text('◀️ В меню', 'menu:back_to_main');

  return kb;
}

export interface SniperHandlerDeps {
  readonly configStore: IConfigStore;
  readonly db: AppDatabase;
  readonly sniperService?: ISniperService;
}

export interface SniperCallbackResult {
  readonly toast?: string;
  readonly updatedText?: string;
  readonly updatedKeyboard?: InlineKeyboard;
  readonly enterConversation?: 'sniperSettingsWizard' | 'searchFiltersWizard';
}

export async function handleSniperCallback(
  callbackData: string,
  deps: SniperHandlerDeps
): Promise<SafeResult<SniperCallbackResult>> {
  if (callbackData === 'sniper:settings') {
    return {
      data: {
        enterConversation: 'sniperSettingsWizard',
      },
      error: null,
    };
  }

  if (callbackData === 'sniper:toggle_dryrun') {
    const current =
      deps.configStore.isSniperDryRunEnabled?.().data ??
      (deps.configStore.get('SNIPER_DRY_RUN').data === 'true');
    const next = !current;
    if (typeof deps.configStore.setSniperDryRunEnabled === 'function') {
      const saveRes = deps.configStore.setSniperDryRunEnabled(next);
      if (saveRes.error) {
        return { data: null, error: saveRes.error };
      }
    } else {
      const saveRes = deps.configStore.set('SNIPER_DRY_RUN', next ? 'true' : 'false');
      if (saveRes.error) {
        return { data: null, error: saveRes.error };
      }
    }

    if (!deps.sniperService) {
      return {
        data: {
          toast: next ? '🧪 Dry-Run: ВКЛ' : '🧪 Dry-Run: ВЫКЛ',
        },
        error: null,
      };
    }

    const summary = deps.sniperService.getStatusSummary();
    return {
      data: {
        toast: next ? '🧪 Dry-Run: ВКЛ' : '🧪 Dry-Run: ВЫКЛ',
        updatedText: formatSniperDashboardText(summary),
        updatedKeyboard: buildSniperDashboardKeyboard(summary),
      },
      error: null,
    };
  }

  if (!deps.sniperService) {
    return { data: null, error: 'Модуль Снайпер не подключен.' };
  }

  if (callbackData === 'sniper:refresh') {
    const summary = deps.sniperService.getStatusSummary();
    return {
      data: {
        toast: 'Статус снайпера обновлён',
        updatedText: formatSniperDashboardText(summary),
        updatedKeyboard: buildSniperDashboardKeyboard(summary),
      },
      error: null,
    };
  }

  if (callbackData === 'sniper:discover') {
    const discRes = await deps.sniperService.runDiscoveryCycle();
    if (discRes.error) {
      return { data: null, error: discRes.error };
    }
    if (!discRes.data?.blocked) {
      await deps.sniperService.runScoringCycle();
    }
    const summary = deps.sniperService.getStatusSummary();
    const inserted = discRes.data?.insertedCount ?? 0;
    const shortlisted = discRes.data?.shortlistedCount ?? 0;
    const toast = discRes.data?.blocked
      ? `🛑 Сбор остановлен: ${discRes.data.error ?? 'blocked'}`
      : `🔍 Сбор завершён: новых ${inserted}, shortlist ${shortlisted}`;
    return {
      data: {
        toast,
        updatedText: formatSniperDashboardText(summary),
        updatedKeyboard: buildSniperDashboardKeyboard(summary),
      },
      error: null,
    };
  }

  if (callbackData === 'sniper:weekly') {
    const buckets =
      deps.sniperService.getWeeklyReport?.(7) ??
      deps.sniperService.getStatusSummary().weeklyBuckets;
    return {
      data: {
        toast: 'Отчёт за 7 дней',
        updatedText: formatWeeklySniperReport(buckets),
        updatedKeyboard: buildWeeklySniperReportKeyboard(),
      },
      error: null,
    };
  }

  const actionMatch = /^sniper:(approve|reject|bl|now|skip):(.+)$/.exec(callbackData);
  if (!actionMatch) {
    return { data: null, error: `Неизвестное действие снайпера: ${callbackData}` };
  }

  const action = actionMatch[1] as 'approve' | 'reject' | 'bl' | 'now' | 'skip';
  const vacancyId = actionMatch[2] ?? '';
  if (!vacancyId) {
    return { data: null, error: 'Не указан ID вакансии' };
  }

  const candidate = deps.db
    .select()
    .from(vacancyCandidates)
    .where(eq(vacancyCandidates.vacancyId, vacancyId))
    .limit(1)
    .get();

  const label = candidate
    ? `<a href="${escapeHtml(candidate.url)}">${escapeHtml(candidate.name)}</a> (${escapeHtml(candidate.companyName)})`
    : `<code>${escapeHtml(vacancyId)}</code>`;

  if (action === 'approve') {
    const res = await deps.sniperService.approveCandidate(vacancyId);
    if (res.error || !res.data) {
      return { data: null, error: res.error ?? 'Не удалось одобрить вакансию' };
    }
    return {
      data: {
        toast: '✅ Вакансия поставлена в очередь',
        updatedText: `✅ <b>Одобрено в очередь снайпера:</b>\n${label}`,
      },
      error: null,
    };
  }

  if (action === 'reject') {
    const res = await deps.sniperService.rejectCandidate(vacancyId, 'user_skipped');
    if (res.error || !res.data) {
      return { data: null, error: res.error ?? 'Не удалось отклонить вакансию' };
    }
    return {
      data: {
        toast: '❌ Вакансия пропущена',
        updatedText: `❌ <b>Вакансия пропущена:</b>\n${label}`,
      },
      error: null,
    };
  }

  if (action === 'bl') {
    const res = await deps.sniperService.blacklistAndRejectCompany(vacancyId);
    if (res.error || res.data === null) {
      return { data: null, error: res.error ?? 'Не удалось добавить компанию в ЧС' };
    }
    const companyText = candidate
      ? `«${escapeHtml(candidate.companyName)}»`
      : `вакансии <code>${escapeHtml(vacancyId)}</code>`;
    return {
      data: {
        toast: '🚫 Компания добавлена в ЧС',
        updatedText: `🚫 <b>Компания ${companyText} добавлена в черный список.</b> Отклонено вакансий: ${res.data}.`,
      },
      error: null,
    };
  }

  if (action === 'skip') {
    const res = await deps.sniperService.rejectCandidate(vacancyId, 'user_skipped');
    if (res.error || !res.data) {
      return { data: null, error: res.error ?? 'Не удалось убрать вакансию из очереди' };
    }
    const summary = deps.sniperService.getStatusSummary();
    return {
      data: {
        toast: '❌ Убрано из очереди',
        updatedText: formatSniperDashboardText(summary),
        updatedKeyboard: buildSniperDashboardKeyboard(summary),
      },
      error: null,
    };
  }

  // action === 'now'
  if (!deps.sniperService.applyCandidateNow) {
    return { data: null, error: 'Немедленный отклик не поддерживается.' };
  }
  const dispatchRes = await deps.sniperService.applyCandidateNow(vacancyId);
  if (dispatchRes.error) {
    return { data: null, error: dispatchRes.error };
  }
  const summary = deps.sniperService.getStatusSummary();
  const toast = dispatchRes.data?.applied
    ? '🚀 Отклик успешно отправлен!'
    : dispatchRes.data?.deferredReason
      ? `⏳ Отложено: ${dispatchRes.data.deferredReason}`
      : 'Обработано';
  return {
    data: {
      toast,
      updatedText: formatSniperDashboardText(summary),
      updatedKeyboard: buildSniperDashboardKeyboard(summary),
    },
    error: null,
  };
}

export function handleFiltersCallback(
  callbackData: string,
  db: AppDatabase
): SafeResult<SniperCallbackResult> {
  if (callbackData === 'filters:add') {
    return {
      data: {
        enterConversation: 'searchFiltersWizard',
      },
      error: null,
    };
  }

  if (callbackData === 'filters:refresh') {
    const allFilters = db
      .select()
      .from(searchFilters)
      .orderBy(asc(searchFilters.id))
      .all();
    return {
      data: {
        toast: 'Фильтры обновлены',
        updatedText: buildFiltersManagerText(allFilters),
        updatedKeyboard: buildFiltersManagerKeyboard(allFilters),
      },
      error: null,
    };
  }

  const match = /^filters:(toggle|del):(\d+)$/.exec(callbackData);
  if (!match) {
    return { data: null, error: `Неизвестная команда фильтров: ${callbackData}` };
  }

  const action = match[1] as 'toggle' | 'del';
  const id = Number.parseInt(match[2] ?? '-1', 10);
  if (!Number.isSafeInteger(id) || id <= 0) {
    return { data: null, error: 'Некорректный ID фильтра' };
  }

  const existing = db
    .select()
    .from(searchFilters)
    .where(eq(searchFilters.id, id))
    .limit(1)
    .get();

  if (!existing) {
    return { data: null, error: `Фильтр #${id} не найден` };
  }

  let toast = '';
  if (action === 'toggle') {
    const nextActive = !existing.isActive;
    db.update(searchFilters)
      .set({ isActive: nextActive })
      .where(eq(searchFilters.id, id))
      .run();
    toast = nextActive ? `🟢 Фильтр #${id} включён` : `⚪ Фильтр #${id} выключен`;
  } else {
    db.delete(searchFilters).where(eq(searchFilters.id, id)).run();
    toast = `🗑 Фильтр #${id} удалён`;
  }

  const allFilters = db
    .select()
    .from(searchFilters)
    .orderBy(asc(searchFilters.id))
    .all();

  return {
    data: {
      toast,
      updatedText: buildFiltersManagerText(allFilters),
      updatedKeyboard: buildFiltersManagerKeyboard(allFilters),
    },
    error: null,
  };
}

export function registerSniperAndFiltersHandlers(
  bot: Bot<BotContext>,
  deps: SniperHandlerDeps & {
    readonly safeEditMessageText: (
      ctx: Context,
      text: string,
      other?: Parameters<Context['editMessageText']>[1]
    ) => Promise<void>;
  }
): void {
  bot.command('sniper', async (ctx) => {
    if (!deps.sniperService) {
      await ctx.reply('⚠️ Модуль Снайпер не подключен.');
      return;
    }
    const summary = deps.sniperService.getStatusSummary();
    await ctx.reply(formatSniperDashboardText(summary), {
      parse_mode: 'HTML',
      reply_markup: buildSniperDashboardKeyboard(summary),
      link_preview_options: { is_disabled: true },
    });
  });

  let manualDiscoverRunning = false;

  bot.callbackQuery(/^sniper:/, async (ctx) => {
    const data = ctx.callbackQuery.data;
    const isDiscover = data === 'sniper:discover';
    const isApplyNow = data.startsWith('sniper:now:');

    if (isDiscover) {
      if (manualDiscoverRunning) {
        await ctx.answerCallbackQuery('⏳ Сбор и оценка уже выполняются...').catch(() => undefined);
        return;
      }
      manualDiscoverRunning = true;
      await ctx.answerCallbackQuery('🔍 Сбор и оценка запущены в фоне...').catch(() => undefined);
      void (async () => {
        try {
          const res = await handleSniperCallback(data, deps);
          if (res.error || !res.data) {
            await ctx
              .reply(`❌ ${escapeHtml(res.error ?? 'Ошибка снайпера')}`, { parse_mode: 'HTML' })
              .catch(() => undefined);
            return;
          }
          if (res.data.updatedText !== undefined) {
            await deps
              .safeEditMessageText(ctx, res.data.updatedText, {
                parse_mode: 'HTML',
                reply_markup: res.data.updatedKeyboard,
                link_preview_options: { is_disabled: true },
              })
              .catch(() => undefined);
          }
          if (res.data.toast) {
            await ctx.reply(escapeHtml(res.data.toast), { parse_mode: 'HTML' }).catch(() => undefined);
          }
        } catch (err) {
          await ctx
            .reply(
              `❌ Ошибка сбора: ${escapeHtml(err instanceof Error ? err.message : String(err))}`,
              { parse_mode: 'HTML' }
            )
            .catch(() => undefined);
        } finally {
          manualDiscoverRunning = false;
        }
      })();
      return;
    }

    if (isApplyNow) {
      await ctx.answerCallbackQuery({ text: '🚀 Запускаю отклик в фоне...' }).catch(() => undefined);
      void (async () => {
        try {
          const res = await handleSniperCallback(data, deps);
          if (res.error || !res.data) {
            await ctx
              .reply(`❌ ${escapeHtml(res.error ?? 'Ошибка снайпера')}`, { parse_mode: 'HTML' })
              .catch(() => undefined);
            return;
          }
          if (res.data.toast && res.data.toast.startsWith('⏳')) {
            await ctx.reply(escapeHtml(res.data.toast), { parse_mode: 'HTML' }).catch(() => undefined);
          }
          if (res.data.updatedText !== undefined) {
            await deps
              .safeEditMessageText(ctx, res.data.updatedText, {
                parse_mode: 'HTML',
                reply_markup: res.data.updatedKeyboard,
                link_preview_options: { is_disabled: true },
              })
              .catch(() => undefined);
          }
        } catch (err) {
          await ctx
            .reply(
              `❌ Ошибка отклика: ${escapeHtml(err instanceof Error ? err.message : String(err))}`,
              { parse_mode: 'HTML' }
            )
            .catch(() => undefined);
        }
      })();
      return;
    }

    const res = await handleSniperCallback(data, deps);
    if (res.error || !res.data) {
      await ctx.answerCallbackQuery({
        text: `❌ ${res.error ?? 'Ошибка снайпера'}`,
        show_alert: true,
      });
      return;
    }

    await ctx.answerCallbackQuery(res.data.toast);

    if (res.data.enterConversation) {
      await ctx.conversation.enter(res.data.enterConversation);
      return;
    }

    if (res.data.updatedText !== undefined) {
      await deps.safeEditMessageText(ctx, res.data.updatedText, {
        parse_mode: 'HTML',
        reply_markup: res.data.updatedKeyboard,
        link_preview_options: { is_disabled: true },
      });
    }
  });

  bot.callbackQuery(/^filters:/, async (ctx) => {
    const res = handleFiltersCallback(ctx.callbackQuery.data, deps.db);
    if (res.error || !res.data) {
      await ctx.answerCallbackQuery({
        text: `❌ ${res.error ?? 'Ошибка фильтров'}`,
        show_alert: true,
      });
      return;
    }

    await ctx.answerCallbackQuery(res.data.toast);

    if (res.data.enterConversation) {
      await ctx.conversation.enter(res.data.enterConversation);
      return;
    }

    if (res.data.updatedText !== undefined) {
      await deps.safeEditMessageText(ctx, res.data.updatedText, {
        parse_mode: 'HTML',
        reply_markup: res.data.updatedKeyboard,
        link_preview_options: { is_disabled: true },
      });
    }
  });
}
