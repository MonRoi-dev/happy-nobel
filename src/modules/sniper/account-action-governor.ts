import { and, gte, inArray } from 'drizzle-orm';
import { z } from 'zod';
import type { AppDatabase } from '../../db/index.ts';
import { applicationRecords } from '../../db/schema.ts';
import { createLogger } from '../../utils/logger.ts';
import type {
  IConfigStore,
  SniperSettingsSnapshot,
} from '../config-store/config-store.service.ts';

const logger = createLogger('SniperGovernor');

const DEFAULT_TIMEZONE = 'Europe/Moscow';
const DEFAULT_WORK_HOURS = '10-19';
const DEFAULT_WORK_DAYS = '1-5';
const DEFAULT_DAILY_LIMIT = 20;
const DEFAULT_HOURLY_LIMIT = 3;

const ONE_MINUTE_MS = 60_000;
const ONE_HOUR_MS = 60 * ONE_MINUTE_MS;
const ONE_DAY_MS = 24 * ONE_HOUR_MS;

const DAYTIME_START_HOUR = 8;
const DAYTIME_END_HOUR = 22;

const DEFAULT_MIN_GLOBAL_GAP_MS: readonly [number, number] = [20_000, 60_000];
const DEFAULT_MIN_APPLY_GAP_MS: readonly [number, number] = [12 * ONE_MINUTE_MS, 25 * ONE_MINUTE_MS];
const DEFAULT_MAX_ACTIONS_PER_HOUR = 20;
const DEFAULT_CAPTCHA_COOLDOWN_MS = 6 * ONE_HOUR_MS;
const DEFAULT_SYNC_NEGOTIATIONS_DAY_MS = 45 * ONE_MINUTE_MS;
const DEFAULT_SYNC_NEGOTIATIONS_NIGHT_MS = 180 * ONE_MINUTE_MS;
const DEFAULT_SYNC_UNREAD_DAY_MS = 20 * ONE_MINUTE_MS;
const DEFAULT_SYNC_UNREAD_NIGHT_MS = 60 * ONE_MINUTE_MS;
const DEFAULT_BUMP_RESUME_INTERVAL_MS = 240 * ONE_MINUTE_MS;

const HH_APPLIED_STATUSES = ['response', 'invitation', 'discard', 'viewed'] as const;

export type AccountAction =
  | 'apply'
  | 'sync_negotiations'
  | 'sync_unread'
  | 'bump_resume'
  | 'login_check';

export type GovernorDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: string; readonly retryAfterMs?: number };

export type GovernorRunResult<T> =
  | { readonly executed: true; readonly result: T }
  | {
      readonly executed: false;
      readonly deferred: true;
      readonly reason: string;
      readonly retryAfterMs?: number;
    };

export interface GovernorStatusSnapshot {
  readonly todayApplied: number;
  readonly effectiveDailyLimit: number;
  readonly isBudgetHalvedToday: boolean;
  readonly hourlyApplied: number;
  readonly hourlyLimit: number;
  readonly actionsLastHour: number;
  readonly maxActionsPerHour: number;
  readonly inWorkHours: boolean;
  readonly isDaytime: boolean;
  readonly nextApplyAllowedAt: number | null;
  readonly captchaCooldownUntil: number | null;
  readonly activeAction: AccountAction | null;
}

export interface IAccountActionGovernor {
  canRun(action: AccountAction): GovernorDecision;
  run<T>(action: AccountAction, fn: () => Promise<T>): Promise<GovernorRunResult<T>>;
  recordCaptchaTriggered(): void;
  recordCaptchaResolved(): void;
  getStatus(): GovernorStatusSnapshot;
  isDaytime(): boolean;
}

export interface AccountActionGovernorDeps {
  readonly configStore: IConfigStore;
  readonly db: AppDatabase;
  readonly isAwaitingCaptcha?: () => boolean;
  readonly isOtpLoginActive?: () => boolean;
  readonly nowFn?: () => number;
  readonly randomFn?: () => number;
  readonly minGlobalGapMs?: readonly [number, number];
  readonly minApplyGapMs?: readonly [number, number];
  readonly maxActionsPerHour?: number;
  readonly captchaCooldownMs?: number;
  readonly syncNegotiationsIntervalDayMs?: number;
  readonly syncNegotiationsIntervalNightMs?: number;
  readonly syncUnreadIntervalDayMs?: number;
  readonly syncUnreadIntervalNightMs?: number;
  readonly bumpResumeIntervalMs?: number;
}

const PersistedGovernorStateSchema = z.object({
  actionTimestamps: z.array(z.number().finite()).default([]),
  applyTimestamps: z.array(z.number().finite()).default([]),
  nextAnyActionAt: z.number().finite().default(0),
  nextApplyAllowedAt: z.number().finite().default(0),
  lastSyncNegotiationsAt: z.number().finite().default(0),
  lastSyncUnreadAt: z.number().finite().default(0),
  lastBumpResumeAt: z.number().finite().default(0),
  captchaCooldownUntil: z.number().finite().nullable().default(null),
  halvedBudgetDateKey: z.string().nullable().default(null),
});

interface MutableGovernorState {
  actionTimestamps: number[];
  applyTimestamps: number[];
  nextAnyActionAt: number;
  nextApplyAllowedAt: number;
  lastSyncNegotiationsAt: number;
  lastSyncUnreadAt: number;
  lastBumpResumeAt: number;
  captchaCooldownUntil: number | null;
  halvedBudgetDateKey: string | null;
}

interface EffectiveGovernorSettings {
  readonly dailyLimit: number;
  readonly hourlyLimit: number;
  readonly workHours: string;
  readonly workDays: string;
  readonly timezone: string;
}

interface LocalTimeParts {
  readonly dateKey: string;
  readonly tomorrowDateKey: string;
  readonly hour: number;
  readonly minute: number;
  readonly isoWeekday: number;
}

function createEmptyState(): MutableGovernorState {
  return {
    actionTimestamps: [],
    applyTimestamps: [],
    nextAnyActionAt: 0,
    nextApplyAllowedAt: 0,
    lastSyncNegotiationsAt: 0,
    lastSyncUnreadAt: 0,
    lastBumpResumeAt: 0,
    captchaCooldownUntil: null,
    halvedBudgetDateKey: null,
  };
}

function parseWorkHoursRange(raw: string): readonly [number, number] {
  const trimmed = raw.trim();
  const match = /^(\d{1,2})-(\d{1,2})$/.exec(trimmed);
  if (!match) {
    return [10, 19];
  }
  const start = Number.parseInt(match[1]!, 10);
  const end = Number.parseInt(match[2]!, 10);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > 24 || start >= end) {
    return [10, 19];
  }
  return [start, end];
}

function parseWorkDaysSet(raw: string): ReadonlySet<number> {
  const trimmed = raw.trim();
  if (!trimmed) {
    return new Set([1, 2, 3, 4, 5]);
  }
  const days = new Set<number>();
  for (const token of trimmed.split(',')) {
    const part = token.trim();
    const rangeMatch = /^([1-7])-([1-7])$/.exec(part);
    if (rangeMatch) {
      const start = Number.parseInt(rangeMatch[1]!, 10);
      const end = Number.parseInt(rangeMatch[2]!, 10);
      if (start > end) {
        return new Set([1, 2, 3, 4, 5]);
      }
      for (let d = start; d <= end; d += 1) {
        days.add(d);
      }
      continue;
    }
    if (/^[1-7]$/.test(part)) {
      days.add(Number.parseInt(part, 10));
      continue;
    }
    return new Set([1, 2, 3, 4, 5]);
  }
  return days.size > 0 ? days : new Set([1, 2, 3, 4, 5]);
}

function parsePositiveIntInRange(raw: string | null | undefined, min: number, max: number, fallback: number): number {
  const trimmed = (raw ?? '').trim();
  if (!/^\d+$/.test(trimmed)) {
    return fallback;
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    return fallback;
  }
  return parsed;
}

export class AccountActionGovernor implements IAccountActionGovernor {
  private readonly deps: AccountActionGovernorDeps;
  private readonly nowFn: () => number;
  private readonly randomFn: () => number;
  private readonly minGlobalGapMs: readonly [number, number];
  private readonly minApplyGapMs: readonly [number, number];
  private readonly maxActionsPerHour: number;
  private readonly captchaCooldownMs: number;
  private readonly syncNegotiationsIntervalDayMs: number;
  private readonly syncNegotiationsIntervalNightMs: number;
  private readonly syncUnreadIntervalDayMs: number;
  private readonly syncUnreadIntervalNightMs: number;
  private readonly bumpResumeIntervalMs: number;
  private readonly formatterCache = new Map<string, Intl.DateTimeFormat>();

  private activeAction: AccountAction | null = null;

  constructor(deps: AccountActionGovernorDeps) {
    this.deps = deps;
    this.nowFn = deps.nowFn ?? Date.now;
    this.randomFn = deps.randomFn ?? Math.random;
    this.minGlobalGapMs = deps.minGlobalGapMs ?? DEFAULT_MIN_GLOBAL_GAP_MS;
    this.minApplyGapMs = deps.minApplyGapMs ?? DEFAULT_MIN_APPLY_GAP_MS;
    this.maxActionsPerHour = Math.max(1, deps.maxActionsPerHour ?? DEFAULT_MAX_ACTIONS_PER_HOUR);
    this.captchaCooldownMs = Math.max(0, deps.captchaCooldownMs ?? DEFAULT_CAPTCHA_COOLDOWN_MS);
    this.syncNegotiationsIntervalDayMs = Math.max(
      0,
      deps.syncNegotiationsIntervalDayMs ?? DEFAULT_SYNC_NEGOTIATIONS_DAY_MS
    );
    this.syncNegotiationsIntervalNightMs = Math.max(
      0,
      deps.syncNegotiationsIntervalNightMs ?? DEFAULT_SYNC_NEGOTIATIONS_NIGHT_MS
    );
    this.syncUnreadIntervalDayMs = Math.max(0, deps.syncUnreadIntervalDayMs ?? DEFAULT_SYNC_UNREAD_DAY_MS);
    this.syncUnreadIntervalNightMs = Math.max(
      0,
      deps.syncUnreadIntervalNightMs ?? DEFAULT_SYNC_UNREAD_NIGHT_MS
    );
    this.bumpResumeIntervalMs = Math.max(0, deps.bumpResumeIntervalMs ?? DEFAULT_BUMP_RESUME_INTERVAL_MS);
  }

  public isDaytime(): boolean {
    const now = this.nowFn();
    const settings = this.readSettings();
    const parts = this.getTimeParts(now, settings.timezone);
    return this.isDaytimeForParts(parts);
  }

  public canRun(action: AccountAction): GovernorDecision {
    if (this.activeAction !== null) {
      return { allowed: false, reason: 'busy' };
    }

    if (this.deps.isOtpLoginActive?.()) {
      return { allowed: false, reason: 'otp_login_active' };
    }

    if (action !== 'login_check' && this.deps.isAwaitingCaptcha?.()) {
      return { allowed: false, reason: 'captcha_active' };
    }

    const now = this.nowFn();
    const state = this.loadState(now);

    if (state.nextAnyActionAt > 0 && now < state.nextAnyActionAt) {
      return {
        allowed: false,
        reason: 'global_gap',
        retryAfterMs: state.nextAnyActionAt - now,
      };
    }

    if (state.actionTimestamps.length >= this.maxActionsPerHour) {
      const oldestActionTs = state.actionTimestamps[0];
      const retryAfterMs =
        oldestActionTs !== undefined ? Math.max(1, oldestActionTs + ONE_HOUR_MS - now) : undefined;
      return retryAfterMs !== undefined
        ? { allowed: false, reason: 'global_hourly_limit', retryAfterMs }
        : { allowed: false, reason: 'global_hourly_limit' };
    }

    const settings = this.readSettings();
    const timeParts = this.getTimeParts(now, settings.timezone);
    const daytime = this.isDaytimeForParts(timeParts);

    if (action === 'sync_negotiations') {
      const interval = daytime
        ? this.syncNegotiationsIntervalDayMs
        : this.syncNegotiationsIntervalNightMs;
      if (state.lastSyncNegotiationsAt > 0 && now < state.lastSyncNegotiationsAt + interval) {
        return {
          allowed: false,
          reason: 'sync_negotiations_cooldown',
          retryAfterMs: state.lastSyncNegotiationsAt + interval - now,
        };
      }
      return { allowed: true };
    }

    if (action === 'sync_unread') {
      const interval = daytime ? this.syncUnreadIntervalDayMs : this.syncUnreadIntervalNightMs;
      if (state.lastSyncUnreadAt > 0 && now < state.lastSyncUnreadAt + interval) {
        return {
          allowed: false,
          reason: 'sync_unread_cooldown',
          retryAfterMs: state.lastSyncUnreadAt + interval - now,
        };
      }
      return { allowed: true };
    }

    if (action === 'bump_resume') {
      if (state.lastBumpResumeAt > 0 && now < state.lastBumpResumeAt + this.bumpResumeIntervalMs) {
        return {
          allowed: false,
          reason: 'bump_resume_cooldown',
          retryAfterMs: state.lastBumpResumeAt + this.bumpResumeIntervalMs - now,
        };
      }
      return { allowed: true };
    }

    if (action === 'login_check') {
      return { allowed: true };
    }

    // 'apply' action checks
    if (!this.isInWorkHours(timeParts, settings.workHours, settings.workDays)) {
      return { allowed: false, reason: 'outside_work_hours' };
    }

    if (state.captchaCooldownUntil !== null && now < state.captchaCooldownUntil) {
      return {
        allowed: false,
        reason: 'captcha_cooldown',
        retryAfterMs: state.captchaCooldownUntil - now,
      };
    }

    if (state.nextApplyAllowedAt > 0 && now < state.nextApplyAllowedAt) {
      return {
        allowed: false,
        reason: 'apply_gap',
        retryAfterMs: state.nextApplyAllowedAt - now,
      };
    }

    const hourlyApplies = state.applyTimestamps.filter((ts) => ts > now - ONE_HOUR_MS);
    if (hourlyApplies.length >= settings.hourlyLimit) {
      const oldestApplyTs = hourlyApplies[0];
      const retryAfterMs =
        oldestApplyTs !== undefined ? Math.max(1, oldestApplyTs + ONE_HOUR_MS - now) : undefined;
      return retryAfterMs !== undefined
        ? { allowed: false, reason: 'apply_hourly_limit', retryAfterMs }
        : { allowed: false, reason: 'apply_hourly_limit' };
    }

    const dbTodayCount = this.countTodayDbApplications(now, settings.timezone, timeParts.dateKey);
    const todayApplyTimestampsCount = this.countTimestampsOnDateKey(
      state.applyTimestamps,
      settings.timezone,
      timeParts.dateKey
    );
    const todayApplied = Math.max(dbTodayCount, todayApplyTimestampsCount);
    const isBudgetHalvedToday = state.halvedBudgetDateKey === timeParts.dateKey;
    const effectiveDailyLimit = isBudgetHalvedToday
      ? Math.max(1, Math.floor(settings.dailyLimit / 2))
      : settings.dailyLimit;

    if (todayApplied >= effectiveDailyLimit) {
      return { allowed: false, reason: 'apply_daily_limit' };
    }

    return { allowed: true };
  }

  public async run<T>(action: AccountAction, fn: () => Promise<T>): Promise<GovernorRunResult<T>> {
    const decision = this.canRun(action);
    if (!decision.allowed) {
      return {
        executed: false,
        deferred: true,
        reason: decision.reason,
        ...(decision.retryAfterMs !== undefined ? { retryAfterMs: decision.retryAfterMs } : {}),
      };
    }

    this.activeAction = action;
    try {
      const now = this.nowFn();
      const state = this.loadState(now);

      state.actionTimestamps.push(now);
      state.nextAnyActionAt = now + this.randomInRange(this.minGlobalGapMs);

      if (action === 'sync_negotiations') {
        state.lastSyncNegotiationsAt = now;
      } else if (action === 'sync_unread') {
        state.lastSyncUnreadAt = now;
      } else if (action === 'bump_resume') {
        state.lastBumpResumeAt = now;
      } else if (action === 'apply') {
        state.applyTimestamps.push(now);
        state.nextApplyAllowedAt = now + this.randomInRange(this.minApplyGapMs);
      }

      this.saveState(state, now);

      const result = await fn();
      return { executed: true, result };
    } finally {
      this.activeAction = null;
    }
  }

  public recordCaptchaTriggered(): void {
    const now = this.nowFn();
    const settings = this.readSettings();
    const timeParts = this.getTimeParts(now, settings.timezone);
    const state = this.loadState(now);

    state.captchaCooldownUntil = now + this.captchaCooldownMs;
    state.halvedBudgetDateKey = timeParts.tomorrowDateKey;
    this.saveState(state, now);

    logger.warn(
      `Captcha triggered: apply blocked for ${Math.round(this.captchaCooldownMs / ONE_MINUTE_MS)}m; daily budget halved for ${timeParts.tomorrowDateKey}.`
    );
  }

  public recordCaptchaResolved(): void {
    const now = this.nowFn();
    const settings = this.readSettings();
    const timeParts = this.getTimeParts(now, settings.timezone);
    const state = this.loadState(now);

    state.captchaCooldownUntil = now + this.captchaCooldownMs;
    const hasActiveHalvedBudget =
      state.halvedBudgetDateKey === timeParts.dateKey ||
      state.halvedBudgetDateKey === timeParts.tomorrowDateKey;
    if (!hasActiveHalvedBudget) {
      state.halvedBudgetDateKey = timeParts.tomorrowDateKey;
    }
    this.saveState(state, now);

    logger.info(
      `Captcha resolved: post-captcha apply cooldown active for ${Math.round(this.captchaCooldownMs / ONE_MINUTE_MS)}m; daily budget halved for ${state.halvedBudgetDateKey}.`
    );
  }

  public getStatus(): GovernorStatusSnapshot {
    const now = this.nowFn();
    const settings = this.readSettings();
    const timeParts = this.getTimeParts(now, settings.timezone);
    const state = this.loadState(now);

    const dbTodayCount = this.countTodayDbApplications(now, settings.timezone, timeParts.dateKey);
    const todayApplyTimestampsCount = this.countTimestampsOnDateKey(
      state.applyTimestamps,
      settings.timezone,
      timeParts.dateKey
    );
    const todayApplied = Math.max(dbTodayCount, todayApplyTimestampsCount);
    const isBudgetHalvedToday = state.halvedBudgetDateKey === timeParts.dateKey;
    const effectiveDailyLimit = isBudgetHalvedToday
      ? Math.max(1, Math.floor(settings.dailyLimit / 2))
      : settings.dailyLimit;
    const hourlyApplied = state.applyTimestamps.filter((ts) => ts > now - ONE_HOUR_MS).length;

    return {
      todayApplied,
      effectiveDailyLimit,
      isBudgetHalvedToday,
      hourlyApplied,
      hourlyLimit: settings.hourlyLimit,
      actionsLastHour: state.actionTimestamps.length,
      maxActionsPerHour: this.maxActionsPerHour,
      inWorkHours: this.isInWorkHours(timeParts, settings.workHours, settings.workDays),
      isDaytime: this.isDaytimeForParts(timeParts),
      nextApplyAllowedAt: state.nextApplyAllowedAt > now ? state.nextApplyAllowedAt : null,
      captchaCooldownUntil:
        state.captchaCooldownUntil !== null && state.captchaCooldownUntil > now
          ? state.captchaCooldownUntil
          : null,
      activeAction: this.activeAction,
    };
  }

  private readSettings(): EffectiveGovernorSettings {
    if (typeof this.deps.configStore.getSniperConfig === 'function') {
      const snapRes = this.deps.configStore.getSniperConfig();
      if (!snapRes.error && snapRes.data) {
        const snap: SniperSettingsSnapshot = snapRes.data;
        return {
          dailyLimit: Math.max(1, snap.dailyLimit),
          hourlyLimit: Math.max(1, snap.hourlyLimit),
          workHours: snap.workHours,
          workDays: snap.workDays,
          timezone: this.normalizeTimezone(snap.timezone),
        };
      }
    }

    const dailyLimitRes = this.deps.configStore.getDailyLimit();
    const dailyLimit =
      !dailyLimitRes.error && dailyLimitRes.data !== null
        ? Math.max(1, dailyLimitRes.data)
        : DEFAULT_DAILY_LIMIT;

    const hourlyRaw = this.deps.configStore.get('SNIPER_HOURLY_LIMIT');
    const hourlyLimit = parsePositiveIntInRange(hourlyRaw.data, 1, 20, DEFAULT_HOURLY_LIMIT);

    const workHoursRaw = this.deps.configStore.get('SNIPER_WORK_HOURS');
    const workHours = workHoursRaw.data ?? DEFAULT_WORK_HOURS;

    const workDaysRaw = this.deps.configStore.get('SNIPER_WORK_DAYS');
    const workDays = workDaysRaw.data ?? DEFAULT_WORK_DAYS;

    const tzRaw = this.deps.configStore.get('SNIPER_TZ');
    const timezone = this.normalizeTimezone(tzRaw.data ?? DEFAULT_TIMEZONE);

    return {
      dailyLimit,
      hourlyLimit,
      workHours,
      workDays,
      timezone,
    };
  }

  private normalizeTimezone(candidate: string): string {
    const trimmed = candidate.trim();
    if (!trimmed) {
      return DEFAULT_TIMEZONE;
    }
    try {
      this.getFormatter(trimmed);
      return trimmed;
    } catch {
      return DEFAULT_TIMEZONE;
    }
  }

  private getFormatter(timezone: string): Intl.DateTimeFormat {
    const cached = this.formatterCache.get(timezone);
    if (cached) {
      return cached;
    }
    const created = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    this.formatterCache.set(timezone, created);
    return created;
  }

  private getTimeParts(timestampMs: number, timezone: string): LocalTimeParts {
    const safeMs = Number.isFinite(timestampMs) ? timestampMs : Date.now();
    let formatter: Intl.DateTimeFormat;
    try {
      formatter = this.getFormatter(timezone);
    } catch {
      formatter = this.getFormatter('UTC');
    }

    const parts = formatter.formatToParts(new Date(safeMs));
    let yearStr = '1970';
    let monthStr = '01';
    let dayStr = '01';
    let hourStr = '00';
    let minuteStr = '00';

    for (const part of parts) {
      if (part.type === 'year') yearStr = part.value;
      else if (part.type === 'month') monthStr = part.value;
      else if (part.type === 'day') dayStr = part.value;
      else if (part.type === 'hour') hourStr = part.value;
      else if (part.type === 'minute') minuteStr = part.value;
    }

    const yearNum = Number.parseInt(yearStr, 10);
    const monthNum = Number.parseInt(monthStr, 10);
    const dayNum = Number.parseInt(dayStr, 10);
    const rawHour = Number.parseInt(hourStr, 10);
    const hour = rawHour === 24 ? 0 : rawHour;
    const minute = Number.parseInt(minuteStr, 10);

    const utcToday = new Date(Date.UTC(yearNum, monthNum - 1, dayNum));
    const utcDow = utcToday.getUTCDay();
    const isoWeekday = utcDow === 0 ? 7 : utcDow;

    const tomorrowUtc = new Date(Date.UTC(yearNum, monthNum - 1, dayNum + 1));
    const tomorrowYear = String(tomorrowUtc.getUTCFullYear()).padStart(4, '0');
    const tomorrowMonth = String(tomorrowUtc.getUTCMonth() + 1).padStart(2, '0');
    const tomorrowDay = String(tomorrowUtc.getUTCDate()).padStart(2, '0');

    return {
      dateKey: `${yearStr.padStart(4, '0')}-${monthStr.padStart(2, '0')}-${dayStr.padStart(2, '0')}`,
      tomorrowDateKey: `${tomorrowYear}-${tomorrowMonth}-${tomorrowDay}`,
      hour,
      minute,
      isoWeekday,
    };
  }

  private isDaytimeForParts(parts: LocalTimeParts): boolean {
    return parts.hour >= DAYTIME_START_HOUR && parts.hour < DAYTIME_END_HOUR;
  }

  private isInWorkHours(parts: LocalTimeParts, workHoursRaw: string, workDaysRaw: string): boolean {
    const [startHour, endHour] = parseWorkHoursRange(workHoursRaw);
    const allowedDays = parseWorkDaysSet(workDaysRaw);
    return allowedDays.has(parts.isoWeekday) && parts.hour >= startHour && parts.hour < endHour;
  }

  private loadState(now: number): MutableGovernorState {
    const res = this.deps.configStore.get('GOVERNOR_STATE_JSON');
    if (res.error) {
      logger.warn(`Failed reading GOVERNOR_STATE_JSON: ${res.error}`);
      return createEmptyState();
    }
    if (!res.data) {
      return createEmptyState();
    }

    try {
      const rawJson: unknown = JSON.parse(res.data);
      const parsed = PersistedGovernorStateSchema.safeParse(rawJson);
      if (!parsed.success) {
        logger.warn('Invalid GOVERNOR_STATE_JSON schema; resetting governor state');
        return createEmptyState();
      }
      return this.pruneState(parsed.data, now);
    } catch (err) {
      logger.warn(
        `Failed parsing GOVERNOR_STATE_JSON; resetting governor state (${err instanceof Error ? err.message : 'parse error'})`
      );
      return createEmptyState();
    }
  }

  private pruneState(state: z.infer<typeof PersistedGovernorStateSchema>, now: number): MutableGovernorState {
    const oneHourAgo = now - ONE_HOUR_MS;
    const oneDayAgo = now - ONE_DAY_MS;
    return {
      actionTimestamps: state.actionTimestamps
        .filter((ts) => ts > oneHourAgo)
        .sort((a, b) => a - b),
      applyTimestamps: state.applyTimestamps
        .filter((ts) => ts > oneDayAgo)
        .sort((a, b) => a - b),
      nextAnyActionAt: state.nextAnyActionAt,
      nextApplyAllowedAt: state.nextApplyAllowedAt,
      lastSyncNegotiationsAt: state.lastSyncNegotiationsAt,
      lastSyncUnreadAt: state.lastSyncUnreadAt,
      lastBumpResumeAt: state.lastBumpResumeAt,
      captchaCooldownUntil: state.captchaCooldownUntil,
      halvedBudgetDateKey: state.halvedBudgetDateKey,
    };
  }

  private saveState(state: MutableGovernorState, now: number): void {
    const pruned = this.pruneState(state, now);
    const serialized = JSON.stringify(pruned);
    const res = this.deps.configStore.set('GOVERNOR_STATE_JSON', serialized);
    if (res.error) {
      logger.warn(`Failed persisting GOVERNOR_STATE_JSON: ${res.error}`);
    }
  }

  private countTodayDbApplications(nowMs: number, timezone: string, todayDateKey: string): number {
    const searchStartIso = new Date(nowMs - 2 * ONE_DAY_MS).toISOString();
    const rows = this.deps.db
      .select({ appliedAt: applicationRecords.appliedAt })
      .from(applicationRecords)
      .where(
        and(
          inArray(applicationRecords.status, [...HH_APPLIED_STATUSES]),
          gte(applicationRecords.appliedAt, searchStartIso)
        )
      )
      .all();

    let count = 0;
    for (const row of rows) {
      const parsedMs = Date.parse(row.appliedAt);
      if (!Number.isNaN(parsedMs) && this.getTimeParts(parsedMs, timezone).dateKey === todayDateKey) {
        count += 1;
      }
    }
    return count;
  }

  private countTimestampsOnDateKey(
    timestamps: ReadonlyArray<number>,
    timezone: string,
    dateKey: string
  ): number {
    let count = 0;
    for (const ts of timestamps) {
      if (this.getTimeParts(ts, timezone).dateKey === dateKey) {
        count += 1;
      }
    }
    return count;
  }

  private randomInRange(range: readonly [number, number]): number {
    const low = Math.max(0, Math.min(range[0], range[1]));
    const high = Math.max(low, Math.max(range[0], range[1]));
    if (low === high) {
      return low;
    }
    const raw = this.randomFn();
    const clamped = Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 0;
    return Math.round(low + clamped * (high - low));
  }
}
