import { asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { AppDatabase } from '../../db/index.ts';
import {
  appSettings,
  companyBlacklist,
  type AppSetting,
  type CompanyBlacklistItem,
} from '../../db/schema.ts';

export type { CompanyBlacklistItem };

export const APP_SETTING_KEYS = [
  'TG_BOT_TOKEN',
  'TG_ADMIN_ID',
  'HH_IS_LOGGED_IN',
  'LLM_BASE_URL',
  'LLM_MODEL_NAME',
  'LLM_API_KEY',
  'LLM_PROVIDER',
  'AUTO_APPLY_ENABLED',
  'DAILY_LIMIT',
  'MIN_MATCH_SCORE',
  'APPROVAL_MODE',
  'AUTO_BUMP_RESUME',
  'ANSWER_QUESTIONS_ENABLED',
  'SKIP_FOREIGN_VACANCIES',
  'GAMING_MODE',
  'NPU_BASE_URL',
  'NPU_MODEL_NAME',
  'GPU_LOAD_THRESHOLD',
  'TG_CHANNEL_AUTORESPONDER_ENABLED',
  'TG_JOB_CHANNELS',
  'LAST_RESUME_BUMP_TIME',
  'SNIPER_MODE',
  'SNIPER_DRY_RUN',
  'SEARCH_SOURCE',
  'SNIPER_HOURLY_LIMIT',
  'SNIPER_WORK_HOURS',
  'SNIPER_WORK_DAYS',
  'SNIPER_TZ',
  'SNIPER_AUTO_THRESHOLD',
  'SNIPER_MAX_RESPONSES',
  'SNIPER_MAX_AGE_HOURS',
  'SNIPER_EXPERIENCE',
  'SNIPER_MIN_SALARY',
  'SCRAPER_PYTHON',
  'GOVERNOR_STATE_JSON',
] as const;

export const AppSettingKeySchema = z.enum(APP_SETTING_KEYS);
export type AppSettingKey = z.infer<typeof AppSettingKeySchema>;

export const LlmProviderSettingSchema = z.enum(['auto', 'ollama', 'openai_compat']);
export type LlmProviderSetting = z.infer<typeof LlmProviderSettingSchema>;

export const SearchSourceSchema = z.enum(['scrapling', 'browser']);
export type SearchSource = z.infer<typeof SearchSourceSchema>;

export const SniperExperienceSchema = z.enum([
  '',
  'noExperience',
  'between1And3',
  'between3And6',
  'moreThan6',
]);
export type SniperExperience = z.infer<typeof SniperExperienceSchema>;

export interface SniperSettingsSnapshot {
  readonly sniperMode: boolean;
  readonly dryRun: boolean;
  readonly searchSource: SearchSource;
  readonly dailyLimit: number;
  readonly hourlyLimit: number;
  readonly workHours: string;
  readonly workDays: string;
  readonly timezone: string;
  readonly autoThreshold: number;
  readonly minMatchScore: number;
  readonly maxResponses: number;
  readonly maxAgeHours: number;
  readonly experience: SniperExperience;
  readonly minSalary: number | null;
  readonly scraperPython: string;
}

export const GamingModeSchema = z.enum(['auto', 'on', 'off']);
export type GamingMode = z.infer<typeof GamingModeSchema>;

export const GpuLoadThresholdSchema = z.coerce
  .number()
  .int()
  .min(5)
  .max(95);

export const TelegramBotTokenSchema = z
  .string()
  .trim()
  .regex(/^\d+:[A-Za-z0-9_-]{20,}$/, 'Invalid Telegram Bot Token format');

export const TelegramAdminIdSchema = z
  .string()
  .trim()
  .regex(/^\d+$/, 'Telegram Admin ID must contain only digits');

export const DailyLimitSchema = z.coerce
  .number()
  .int()
  .min(1)
  .max(100);

export const MinMatchScoreSchema = z.coerce
  .number()
  .int()
  .min(0)
  .max(100);

export const ApprovalModeSchema = z.enum(['auto', 'manual']);
export type ApprovalMode = z.infer<typeof ApprovalModeSchema>;

const BOOLEAN_STRING_SETTING_KEYS = new Set<AppSettingKey>([
  'AUTO_APPLY_ENABLED',
  'HH_IS_LOGGED_IN',
  'AUTO_BUMP_RESUME',
  'ANSWER_QUESTIONS_ENABLED',
  'SKIP_FOREIGN_VACANCIES',
  'TG_CHANNEL_AUTORESPONDER_ENABLED',
  'SNIPER_MODE',
  'SNIPER_DRY_RUN',
]);

export function normalizeTgJobChannelUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  const urlMatch = trimmed.match(/^(?:https?:\/\/)?(?:t\.me|telegram\.me)\/(?:s\/)?@?([a-zA-Z0-9_]{4,64})\/?$/i);
  if (urlMatch?.[1]) {
    return `https://t.me/${urlMatch[1]}`;
  }
  const slugMatch = trimmed.match(/^@?([a-zA-Z0-9_]{4,64})$/);
  if (slugMatch?.[1]) {
    return `https://t.me/${slugMatch[1]}`;
  }
  return null;
}

function parseStrictIntInRange(raw: string, min: number, max: number): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    return null;
  }
  return parsed;
}

function normalizeWorkHours(raw: string): string | null {
  const trimmed = raw.trim();
  const match = /^(\d{1,2})-(\d{1,2})$/.exec(trimmed);
  if (!match) {
    return null;
  }
  const start = Number.parseInt(match[1]!, 10);
  const end = Number.parseInt(match[2]!, 10);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > 24 || start >= end) {
    return null;
  }
  return trimmed;
}

function normalizeWorkDays(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  const rangeMatch = /^([1-7])-([1-7])$/.exec(trimmed);
  if (rangeMatch) {
    const start = Number.parseInt(rangeMatch[1]!, 10);
    const end = Number.parseInt(rangeMatch[2]!, 10);
    return start <= end ? `${start}-${end}` : null;
  }

  const parts = trimmed.split(',').map((part) => part.trim());
  if (parts.length === 0 || parts.some((part) => !/^[1-7]$/.test(part))) {
    return null;
  }
  return parts.join(',');
}

function isValidIanaTimezone(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) {
    return false;
  }
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: trimmed });
    return true;
  } catch {
    return false;
  }
}

export const PaginationSchema = z.object({
  limit: z.number().int().min(1).max(100).default(50),
  offset: z.number().int().min(0).default(0),
});

export type PaginationOptions = z.input<typeof PaginationSchema>;

export interface SafeResult<T> {
  readonly data: T | null;
  readonly error: string | null;
}

export const DEFAULT_APP_SETTINGS: Readonly<Partial<Record<AppSettingKey, string>>> = {
  HH_IS_LOGGED_IN: 'false',
  LLM_BASE_URL: 'http://127.0.0.1:11434',
  LLM_MODEL_NAME: 'gemma4:64k',
  LLM_PROVIDER: 'auto',
  AUTO_APPLY_ENABLED: 'false',
  DAILY_LIMIT: '20',
  MIN_MATCH_SCORE: '70',
  APPROVAL_MODE: 'auto',
  AUTO_BUMP_RESUME: 'true',
  ANSWER_QUESTIONS_ENABLED: 'true',
  SKIP_FOREIGN_VACANCIES: 'true',
  GAMING_MODE: 'auto',
  NPU_BASE_URL: 'http://127.0.0.1:11435',
  NPU_MODEL_NAME: 'qwen2.5-3b-npu',
  GPU_LOAD_THRESHOLD: '25',
  TG_CHANNEL_AUTORESPONDER_ENABLED: 'true',
  TG_JOB_CHANNELS: 'https://t.me/node_js_jobs_vakansii',
  LAST_RESUME_BUMP_TIME: '0',
  SNIPER_MODE: 'true',
  SNIPER_DRY_RUN: 'false',
  SEARCH_SOURCE: 'scrapling',
  SNIPER_HOURLY_LIMIT: '3',
  SNIPER_WORK_HOURS: '10-19',
  SNIPER_WORK_DAYS: '1-5',
  SNIPER_TZ: 'Europe/Moscow',
  SNIPER_AUTO_THRESHOLD: '85',
  SNIPER_MAX_RESPONSES: '800',
  SNIPER_MAX_AGE_HOURS: '120',
  SNIPER_EXPERIENCE: '',
  SNIPER_MIN_SALARY: '',
  SCRAPER_PYTHON: '',
};

export interface IConfigStore {
  ensureDefaults(): SafeResult<boolean>;
  get(key: AppSettingKey): SafeResult<string>;
  set(key: AppSettingKey, rawValue: string): SafeResult<string>;
  list(options?: PaginationOptions): SafeResult<AppSetting[]>;
  getBootstrapCredentials(): SafeResult<{ botToken: string; adminId: string }>;
  saveBootstrapCredentials(botToken: string, adminId: string): SafeResult<{ botToken: string; adminId: string }>;
  getDailyLimit(): SafeResult<number>;
  setDailyLimit(limit: number): SafeResult<number>;
  getMinMatchScore(): SafeResult<number>;
  setMinMatchScore(score: number): SafeResult<number>;
  getApprovalMode(): SafeResult<ApprovalMode>;
  setApprovalMode(mode: ApprovalMode): SafeResult<ApprovalMode>;
  isAutoBumpResumeEnabled(): SafeResult<boolean>;
  setAutoBumpResumeEnabled(enabled: boolean): SafeResult<boolean>;
  getLastResumeBumpTime(): SafeResult<number>;
  setLastResumeBumpTime(timestamp: number): SafeResult<number>;
  isAnswerQuestionsEnabled(): SafeResult<boolean>;
  setAnswerQuestionsEnabled(enabled: boolean): SafeResult<boolean>;
  isSkipForeignVacanciesEnabled(): SafeResult<boolean>;
  setSkipForeignVacanciesEnabled(enabled: boolean): SafeResult<boolean>;
  isTgChannelEnabled?(): SafeResult<boolean>;
  setTgChannelEnabled?(enabled: boolean): SafeResult<boolean>;
  getTgJobChannels?(): SafeResult<string[]>;
  setTgJobChannels?(channels: ReadonlyArray<string>): SafeResult<string[]>;
  getGamingMode?(): SafeResult<GamingMode>;
  setGamingMode?(mode: GamingMode): SafeResult<GamingMode>;
  getGpuLoadThreshold?(): SafeResult<number>;
  setGpuLoadThreshold?(threshold: number): SafeResult<number>;
  isSniperModeEnabled?(): SafeResult<boolean>;
  setSniperModeEnabled?(enabled: boolean): SafeResult<boolean>;
  isSniperDryRunEnabled?(): SafeResult<boolean>;
  setSniperDryRunEnabled?(enabled: boolean): SafeResult<boolean>;
  getSearchSource?(): SafeResult<SearchSource>;
  getSniperConfig?(): SafeResult<SniperSettingsSnapshot>;
  listBlacklistedCompanies(options?: PaginationOptions): SafeResult<CompanyBlacklistItem[]>;
  addBlacklistedCompany(companyName: string): SafeResult<CompanyBlacklistItem>;
  removeBlacklistedCompany(id: number): SafeResult<boolean>;
  isCompanyBlacklisted(employerName: string | null | undefined): SafeResult<boolean>;
}

export class ConfigStoreService implements IConfigStore {
  private readonly db: AppDatabase;

  constructor(db: AppDatabase) {
    this.db = db;
  }

  public ensureDefaults(): SafeResult<boolean> {
    try {
      const entries = Object.entries(DEFAULT_APP_SETTINGS) as Array<[AppSettingKey, string]>;
      for (const [key, defaultValue] of entries) {
        const existing = this.db
          .select()
          .from(appSettings)
          .where(eq(appSettings.key, key))
          .limit(1)
          .get();

        if (!existing) {
          this.db
            .insert(appSettings)
            .values({ key, value: defaultValue })
            .run();
        }
      }
      return { data: true, error: null };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to initialize default settings';
      return { data: null, error: message };
    }
  }

  public get(key: AppSettingKey): SafeResult<string> {
    const parsedKey = AppSettingKeySchema.safeParse(key);
    if (!parsedKey.success) {
      return { data: null, error: 'Invalid configuration key' };
    }

    try {
      const record = this.db
        .select()
        .from(appSettings)
        .where(eq(appSettings.key, parsedKey.data))
        .limit(1)
        .get();

      if (!record) {
        const fallback = DEFAULT_APP_SETTINGS[parsedKey.data] ?? null;
        return { data: fallback, error: null };
      }

      return { data: record.value, error: null };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Database read failure';
      return { data: null, error: message };
    }
  }

  public set(key: AppSettingKey, rawValue: string): SafeResult<string> {
    const parsedKey = AppSettingKeySchema.safeParse(key);
    if (!parsedKey.success) {
      return { data: null, error: 'Invalid configuration key' };
    }

    const validatedValue = this.validateValueByKey(parsedKey.data, rawValue);
    if (validatedValue.error !== null || validatedValue.data === null) {
      return { data: null, error: validatedValue.error ?? 'Validation error' };
    }

    try {
      this.db
        .insert(appSettings)
        .values({ key: parsedKey.data, value: validatedValue.data })
        .onConflictDoUpdate({
          target: appSettings.key,
          set: { value: validatedValue.data },
        })
        .run();

      return { data: validatedValue.data, error: null };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Database write failure';
      return { data: null, error: message };
    }
  }

  public list(options?: PaginationOptions): SafeResult<AppSetting[]> {
    const parsedPagination = PaginationSchema.safeParse(options ?? {});
    if (!parsedPagination.success) {
      return { data: null, error: 'Invalid pagination parameters' };
    }

    try {
      const rows = this.db
        .select()
        .from(appSettings)
        .limit(parsedPagination.data.limit)
        .offset(parsedPagination.data.offset)
        .all();

      return { data: rows, error: null };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to list settings';
      return { data: null, error: message };
    }
  }

  public getBootstrapCredentials(): SafeResult<{ botToken: string; adminId: string }> {
    const tokenResult = this.get('TG_BOT_TOKEN');
    if (tokenResult.error) {
      return { data: null, error: tokenResult.error };
    }

    const adminResult = this.get('TG_ADMIN_ID');
    if (adminResult.error) {
      return { data: null, error: adminResult.error };
    }

    if (!tokenResult.data || !adminResult.data) {
      return { data: null, error: null };
    }

    const tokenCheck = TelegramBotTokenSchema.safeParse(tokenResult.data);
    const adminCheck = TelegramAdminIdSchema.safeParse(adminResult.data);

    if (!tokenCheck.success || !adminCheck.success) {
      return { data: null, error: null };
    }

    return {
      data: {
        botToken: tokenCheck.data,
        adminId: adminCheck.data,
      },
      error: null,
    };
  }

  public saveBootstrapCredentials(
    botToken: string,
    adminId: string
  ): SafeResult<{ botToken: string; adminId: string }> {
    const tokenSave = this.set('TG_BOT_TOKEN', botToken);
    if (tokenSave.error || !tokenSave.data) {
      return { data: null, error: tokenSave.error ?? 'Invalid TG_BOT_TOKEN' };
    }

    const adminSave = this.set('TG_ADMIN_ID', adminId);
    if (adminSave.error || !adminSave.data) {
      return { data: null, error: adminSave.error ?? 'Invalid TG_ADMIN_ID' };
    }

    return {
      data: {
        botToken: tokenSave.data,
        adminId: adminSave.data,
      },
      error: null,
    };
  }

  public getDailyLimit(): SafeResult<number> {
    const raw = this.get('DAILY_LIMIT');
    if (raw.error) {
      return { data: null, error: raw.error };
    }

    const parsed = DailyLimitSchema.safeParse(raw.data ?? '20');
    if (!parsed.success) {
      return { data: 20, error: null };
    }

    return { data: parsed.data, error: null };
  }

  public setDailyLimit(limit: number): SafeResult<number> {
    const clamped = Math.max(1, Math.min(100, Math.trunc(limit)));
    const saved = this.set('DAILY_LIMIT', String(clamped));
    if (saved.error) {
      return { data: null, error: saved.error };
    }

    return { data: clamped, error: null };
  }

  public getMinMatchScore(): SafeResult<number> {
    const raw = this.get('MIN_MATCH_SCORE');
    if (raw.error) {
      return { data: null, error: raw.error };
    }

    const parsed = MinMatchScoreSchema.safeParse(raw.data ?? '70');
    if (!parsed.success) {
      return { data: 70, error: null };
    }

    return { data: parsed.data, error: null };
  }

  public setMinMatchScore(score: number): SafeResult<number> {
    const clamped = Math.max(0, Math.min(100, Math.trunc(score)));
    const saved = this.set('MIN_MATCH_SCORE', String(clamped));
    if (saved.error) {
      return { data: null, error: saved.error };
    }

    return { data: clamped, error: null };
  }

  public getApprovalMode(): SafeResult<ApprovalMode> {
    const raw = this.get('APPROVAL_MODE');
    if (raw.error) {
      return { data: null, error: raw.error };
    }

    const parsed = ApprovalModeSchema.safeParse(raw.data ?? 'auto');
    if (!parsed.success) {
      return { data: 'auto', error: null };
    }

    return { data: parsed.data, error: null };
  }

  public setApprovalMode(mode: ApprovalMode): SafeResult<ApprovalMode> {
    const saved = this.set('APPROVAL_MODE', mode);
    if (saved.error) {
      return { data: null, error: saved.error };
    }

    return { data: mode, error: null };
  }

  public isAutoBumpResumeEnabled(): SafeResult<boolean> {
    const raw = this.get('AUTO_BUMP_RESUME');
    if (raw.error) {
      return { data: null, error: raw.error };
    }

    return { data: raw.data !== 'false', error: null };
  }

  public setAutoBumpResumeEnabled(enabled: boolean): SafeResult<boolean> {
    const saved = this.set('AUTO_BUMP_RESUME', enabled ? 'true' : 'false');
    if (saved.error) {
      return { data: null, error: saved.error };
    }

    return { data: enabled, error: null };
  }

  public getLastResumeBumpTime(): SafeResult<number> {
    const res = this.get('LAST_RESUME_BUMP_TIME');
    if (res.error) {
      return { data: 0, error: null };
    }
    const val = Number.parseInt(res.data ?? '0', 10);
    return { data: Number.isNaN(val) ? 0 : val, error: null };
  }

  public setLastResumeBumpTime(timestamp: number): SafeResult<number> {
    const res = this.set('LAST_RESUME_BUMP_TIME', String(timestamp));
    if (res.error) {
      return { data: null, error: res.error };
    }
    return { data: timestamp, error: null };
  }

  public isAnswerQuestionsEnabled(): SafeResult<boolean> {
    const raw = this.get('ANSWER_QUESTIONS_ENABLED');
    if (raw.error) {
      return { data: null, error: raw.error };
    }

    return { data: raw.data !== 'false', error: null };
  }

  public setAnswerQuestionsEnabled(enabled: boolean): SafeResult<boolean> {
    const saved = this.set('ANSWER_QUESTIONS_ENABLED', enabled ? 'true' : 'false');
    if (saved.error) {
      return { data: null, error: saved.error };
    }

    return { data: enabled, error: null };
  }

  public isSkipForeignVacanciesEnabled(): SafeResult<boolean> {
    const raw = this.get('SKIP_FOREIGN_VACANCIES');
    if (raw.error) {
      return { data: null, error: raw.error };
    }

    return { data: raw.data !== 'false', error: null };
  }

  public setSkipForeignVacanciesEnabled(enabled: boolean): SafeResult<boolean> {
    const saved = this.set('SKIP_FOREIGN_VACANCIES', enabled ? 'true' : 'false');
    if (saved.error) {
      return { data: null, error: saved.error };
    }

    return { data: enabled, error: null };
  }

  public isTgChannelEnabled(): SafeResult<boolean> {
    const raw = this.get('TG_CHANNEL_AUTORESPONDER_ENABLED');
    if (raw.error) {
      return { data: null, error: raw.error };
    }

    return { data: raw.data !== 'false', error: null };
  }

  public setTgChannelEnabled(enabled: boolean): SafeResult<boolean> {
    const saved = this.set('TG_CHANNEL_AUTORESPONDER_ENABLED', enabled ? 'true' : 'false');
    if (saved.error) {
      return { data: null, error: saved.error };
    }

    return { data: enabled, error: null };
  }

  public getTgJobChannels(): SafeResult<string[]> {
    const raw = this.get('TG_JOB_CHANNELS');
    if (raw.error) {
      return { data: null, error: raw.error };
    }
    const source = raw.data ?? 'https://t.me/node_js_jobs_vakansii';
    const seen = new Set<string>();
    const normalizedList: string[] = [];
    for (const part of source.split(/[\n,;]+/)) {
      const normalized = normalizeTgJobChannelUrl(part);
      if (normalized && !seen.has(normalized.toLowerCase())) {
        seen.add(normalized.toLowerCase());
        normalizedList.push(normalized);
      }
    }
    return {
      data: normalizedList.length > 0 ? normalizedList : ['https://t.me/node_js_jobs_vakansii'],
      error: null,
    };
  }

  public setTgJobChannels(channels: ReadonlyArray<string>): SafeResult<string[]> {
    const seen = new Set<string>();
    const normalizedList: string[] = [];
    for (const item of channels) {
      const normalized = normalizeTgJobChannelUrl(item);
      if (normalized && !seen.has(normalized.toLowerCase())) {
        seen.add(normalized.toLowerCase());
        normalizedList.push(normalized);
      }
    }
    if (normalizedList.length === 0) {
      return { data: null, error: 'Не указано ни одного корректного Telegram-канала' };
    }
    const saved = this.set('TG_JOB_CHANNELS', normalizedList.join(','));
    if (saved.error) {
      return { data: null, error: saved.error };
    }
    return { data: normalizedList, error: null };
  }

  public getGamingMode(): SafeResult<GamingMode> {
    const raw = this.get('GAMING_MODE');
    if (raw.error) {
      return { data: null, error: raw.error };
    }

    const parsed = GamingModeSchema.safeParse(raw.data ?? 'auto');
    if (!parsed.success) {
      return { data: 'auto', error: null };
    }

    return { data: parsed.data, error: null };
  }

  public setGamingMode(mode: GamingMode): SafeResult<GamingMode> {
    const saved = this.set('GAMING_MODE', mode);
    if (saved.error) {
      return { data: null, error: saved.error };
    }

    return { data: mode, error: null };
  }

  public getGpuLoadThreshold(): SafeResult<number> {
    const raw = this.get('GPU_LOAD_THRESHOLD');
    if (raw.error) {
      return { data: null, error: raw.error };
    }

    const parsed = GpuLoadThresholdSchema.safeParse(raw.data ?? '25');
    if (!parsed.success) {
      return { data: 25, error: null };
    }

    return { data: parsed.data, error: null };
  }

  public setGpuLoadThreshold(threshold: number): SafeResult<number> {
    const clamped = Math.max(5, Math.min(95, Math.trunc(threshold)));
    const saved = this.set('GPU_LOAD_THRESHOLD', String(clamped));
    if (saved.error) {
      return { data: null, error: saved.error };
    }

    return { data: clamped, error: null };
  }

  public isSniperModeEnabled(): SafeResult<boolean> {
    const raw = this.get('SNIPER_MODE');
    if (raw.error) {
      return { data: null, error: raw.error };
    }

    return { data: raw.data !== 'false', error: null };
  }

  public setSniperModeEnabled(enabled: boolean): SafeResult<boolean> {
    const saved = this.set('SNIPER_MODE', enabled ? 'true' : 'false');
    if (saved.error) {
      return { data: null, error: saved.error };
    }

    return { data: enabled, error: null };
  }

  public isSniperDryRunEnabled(): SafeResult<boolean> {
    const raw = this.get('SNIPER_DRY_RUN');
    if (raw.error) {
      return { data: null, error: raw.error };
    }

    return { data: raw.data === 'true', error: null };
  }

  public setSniperDryRunEnabled(enabled: boolean): SafeResult<boolean> {
    const saved = this.set('SNIPER_DRY_RUN', enabled ? 'true' : 'false');
    if (saved.error) {
      return { data: null, error: saved.error };
    }

    return { data: enabled, error: null };
  }

  public getSearchSource(): SafeResult<SearchSource> {
    const raw = this.get('SEARCH_SOURCE');
    if (raw.error) {
      return { data: null, error: raw.error };
    }

    const parsed = SearchSourceSchema.safeParse(raw.data ?? 'scrapling');
    if (!parsed.success) {
      return { data: 'scrapling', error: null };
    }

    return { data: parsed.data, error: null };
  }

  public getSniperConfig(): SafeResult<SniperSettingsSnapshot> {
    const sniperModeRes = this.isSniperModeEnabled();
    if (sniperModeRes.error || sniperModeRes.data === null) {
      return { data: null, error: sniperModeRes.error ?? 'Failed to read SNIPER_MODE' };
    }

    const dryRunRes = this.isSniperDryRunEnabled();
    if (dryRunRes.error || dryRunRes.data === null) {
      return { data: null, error: dryRunRes.error ?? 'Failed to read SNIPER_DRY_RUN' };
    }

    const searchSourceRes = this.getSearchSource();
    if (searchSourceRes.error || searchSourceRes.data === null) {
      return { data: null, error: searchSourceRes.error ?? 'Failed to read SEARCH_SOURCE' };
    }

    const dailyLimitRes = this.getDailyLimit();
    if (dailyLimitRes.error || dailyLimitRes.data === null) {
      return { data: null, error: dailyLimitRes.error ?? 'Failed to read DAILY_LIMIT' };
    }

    const minMatchScoreRes = this.getMinMatchScore();
    if (minMatchScoreRes.error || minMatchScoreRes.data === null) {
      return { data: null, error: minMatchScoreRes.error ?? 'Failed to read MIN_MATCH_SCORE' };
    }

    const hourlyRaw = this.get('SNIPER_HOURLY_LIMIT');
    if (hourlyRaw.error) return { data: null, error: hourlyRaw.error };

    const workHoursRaw = this.get('SNIPER_WORK_HOURS');
    if (workHoursRaw.error) return { data: null, error: workHoursRaw.error };

    const workDaysRaw = this.get('SNIPER_WORK_DAYS');
    if (workDaysRaw.error) return { data: null, error: workDaysRaw.error };

    const tzRaw = this.get('SNIPER_TZ');
    if (tzRaw.error) return { data: null, error: tzRaw.error };

    const autoThreshRaw = this.get('SNIPER_AUTO_THRESHOLD');
    if (autoThreshRaw.error) return { data: null, error: autoThreshRaw.error };

    const maxRespRaw = this.get('SNIPER_MAX_RESPONSES');
    if (maxRespRaw.error) return { data: null, error: maxRespRaw.error };

    const maxAgeRaw = this.get('SNIPER_MAX_AGE_HOURS');
    if (maxAgeRaw.error) return { data: null, error: maxAgeRaw.error };

    const expRaw = this.get('SNIPER_EXPERIENCE');
    if (expRaw.error) return { data: null, error: expRaw.error };

    const minSalaryRaw = this.get('SNIPER_MIN_SALARY');
    if (minSalaryRaw.error) return { data: null, error: minSalaryRaw.error };

    const scraperPyRaw = this.get('SCRAPER_PYTHON');
    if (scraperPyRaw.error) return { data: null, error: scraperPyRaw.error };

    const hourlyLimit = parseStrictIntInRange(hourlyRaw.data ?? '3', 1, 20) ?? 3;
    const workHours = normalizeWorkHours(workHoursRaw.data ?? '10-19') ?? '10-19';
    const workDays = normalizeWorkDays(workDaysRaw.data ?? '1-5') ?? '1-5';
    const tzCandidate = (tzRaw.data ?? 'Europe/Moscow').trim();
    const timezone = isValidIanaTimezone(tzCandidate) ? tzCandidate : 'Europe/Moscow';
    const autoThreshold = parseStrictIntInRange(autoThreshRaw.data ?? '85', 0, 100) ?? 85;
    const maxResponses = parseStrictIntInRange(maxRespRaw.data ?? '800', 10, 10000) ?? 800;
    const maxAgeHours = parseStrictIntInRange(maxAgeRaw.data ?? '120', 1, 720) ?? 120;
    const expParsed = SniperExperienceSchema.safeParse((expRaw.data ?? '').trim());
    const experience: SniperExperience = expParsed.success ? expParsed.data : '';
    const minSalaryVal = (minSalaryRaw.data ?? '').trim();
    const minSalary =
      minSalaryVal.length > 0
        ? parseStrictIntInRange(minSalaryVal, 1, Number.MAX_SAFE_INTEGER)
        : null;
    const scraperPython = (scraperPyRaw.data ?? '').trim();

    return {
      data: {
        sniperMode: sniperModeRes.data,
        dryRun: dryRunRes.data,
        searchSource: searchSourceRes.data,
        dailyLimit: dailyLimitRes.data,
        hourlyLimit,
        workHours,
        workDays,
        timezone,
        autoThreshold,
        minMatchScore: minMatchScoreRes.data,
        maxResponses,
        maxAgeHours,
        experience,
        minSalary,
        scraperPython,
      },
      error: null,
    };
  }

  public listBlacklistedCompanies(options?: PaginationOptions): SafeResult<CompanyBlacklistItem[]> {
    const parsedPagination = PaginationSchema.safeParse(options ?? {});
    if (!parsedPagination.success) {
      return { data: null, error: 'Invalid pagination parameters' };
    }

    try {
      const rows = this.db
        .select()
        .from(companyBlacklist)
        .orderBy(asc(companyBlacklist.id))
        .limit(parsedPagination.data.limit)
        .offset(parsedPagination.data.offset)
        .all();

      return { data: rows, error: null };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to list blacklisted companies';
      return { data: null, error: message };
    }
  }

  public addBlacklistedCompany(companyName: string): SafeResult<CompanyBlacklistItem> {
    const normalized = companyName.trim().toLowerCase();
    if (normalized.length === 0) {
      return { data: null, error: 'Название компании не может быть пустым' };
    }

    try {
      const existing = this.db
        .select()
        .from(companyBlacklist)
        .where(eq(companyBlacklist.companyName, normalized))
        .limit(1)
        .get();

      if (existing) {
        return { data: existing, error: null };
      }

      this.db
        .insert(companyBlacklist)
        .values({
          companyName: normalized,
          addedAt: new Date().toISOString(),
        })
        .run();

      const inserted = this.db
        .select()
        .from(companyBlacklist)
        .where(eq(companyBlacklist.companyName, normalized))
        .limit(1)
        .get();

      if (!inserted) {
        return { data: null, error: 'Failed to retrieve inserted company' };
      }

      return { data: inserted, error: null };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to add blacklisted company';
      return { data: null, error: message };
    }
  }

  public removeBlacklistedCompany(id: number): SafeResult<boolean> {
    if (!Number.isInteger(id) || id <= 0) {
      return { data: null, error: 'Invalid company ID' };
    }

    try {
      const existing = this.db
        .select()
        .from(companyBlacklist)
        .where(eq(companyBlacklist.id, id))
        .limit(1)
        .get();

      if (!existing) {
        return { data: false, error: null };
      }

      this.db
        .delete(companyBlacklist)
        .where(eq(companyBlacklist.id, id))
        .run();

      return { data: true, error: null };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to remove blacklisted company';
      return { data: null, error: message };
    }
  }

  public isCompanyBlacklisted(employerName: string | null | undefined): SafeResult<boolean> {
    const normalizedEmployer = (employerName ?? '').trim().toLowerCase();
    if (normalizedEmployer.length === 0) {
      return { data: false, error: null };
    }

    try {
      const rows = this.db
        .select()
        .from(companyBlacklist)
        .limit(500)
        .all();

      const isBlacklisted = rows.some(
        (row) => row.companyName.length > 0 && normalizedEmployer.includes(row.companyName)
      );

      return { data: isBlacklisted, error: null };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to check company blacklist status';
      return { data: null, error: message };
    }
  }

  private validateValueByKey(key: AppSettingKey, rawValue: string): SafeResult<string> {
    const trimmed = rawValue.trim();

    if (key === 'SNIPER_EXPERIENCE') {
      const parsed = SniperExperienceSchema.safeParse(trimmed);
      return parsed.success
        ? { data: parsed.data, error: null }
        : {
            data: null,
            error:
              'SNIPER_EXPERIENCE must be "", "noExperience", "between1And3", "between3And6", or "moreThan6"',
          };
    }

    if (key === 'SNIPER_MIN_SALARY') {
      if (trimmed === '') {
        return { data: '', error: null };
      }
      const parsed = parseStrictIntInRange(trimmed, 1, Number.MAX_SAFE_INTEGER);
      return parsed !== null
        ? { data: String(parsed), error: null }
        : { data: null, error: 'SNIPER_MIN_SALARY must be empty or a positive integer' };
    }

    if (key === 'SCRAPER_PYTHON') {
      return { data: trimmed, error: null };
    }

    if (trimmed.length === 0) {
      return { data: null, error: `Setting ${key} cannot be empty` };
    }

    if (key === 'TG_BOT_TOKEN') {
      const parsed = TelegramBotTokenSchema.safeParse(trimmed);
      return parsed.success
        ? { data: parsed.data, error: null }
        : { data: null, error: parsed.error.issues[0]?.message ?? 'Invalid TG_BOT_TOKEN' };
    }

    if (key === 'TG_ADMIN_ID') {
      const parsed = TelegramAdminIdSchema.safeParse(trimmed);
      return parsed.success
        ? { data: parsed.data, error: null }
        : { data: null, error: parsed.error.issues[0]?.message ?? 'Invalid TG_ADMIN_ID' };
    }

    if (key === 'DAILY_LIMIT') {
      const parsed = DailyLimitSchema.safeParse(trimmed);
      return parsed.success
        ? { data: String(parsed.data), error: null }
        : { data: null, error: 'DAILY_LIMIT must be an integer between 1 and 100' };
    }

    if (key === 'MIN_MATCH_SCORE') {
      const parsed = MinMatchScoreSchema.safeParse(trimmed);
      return parsed.success
        ? { data: String(parsed.data), error: null }
        : { data: null, error: 'MIN_MATCH_SCORE must be an integer between 0 and 100' };
    }

    if (key === 'APPROVAL_MODE') {
      const parsed = ApprovalModeSchema.safeParse(trimmed);
      return parsed.success
        ? { data: parsed.data, error: null }
        : { data: null, error: 'APPROVAL_MODE must be "auto" or "manual"' };
    }

    if (BOOLEAN_STRING_SETTING_KEYS.has(key)) {
      if (trimmed !== 'true' && trimmed !== 'false') {
        return { data: null, error: `${key} must be "true" or "false"` };
      }
      return { data: trimmed, error: null };
    }

    if (key === 'LLM_BASE_URL' || key === 'NPU_BASE_URL') {
      const urlSchema = z.string().url();
      const parsed = urlSchema.safeParse(trimmed);
      return parsed.success
        ? { data: parsed.data, error: null }
        : { data: null, error: `${key} must be a valid URL` };
    }

    if (key === 'GAMING_MODE') {
      const parsed = GamingModeSchema.safeParse(trimmed);
      return parsed.success
        ? { data: parsed.data, error: null }
        : { data: null, error: 'GAMING_MODE must be "auto", "on", or "off"' };
    }

    if (key === 'GPU_LOAD_THRESHOLD') {
      const parsed = GpuLoadThresholdSchema.safeParse(trimmed);
      return parsed.success
        ? { data: String(parsed.data), error: null }
        : { data: null, error: 'GPU_LOAD_THRESHOLD must be an integer between 5 and 95' };
    }

    if (key === 'LLM_PROVIDER') {
      const parsed = LlmProviderSettingSchema.safeParse(trimmed);
      return parsed.success
        ? { data: parsed.data, error: null }
        : { data: null, error: 'LLM_PROVIDER must be "auto", "ollama", or "openai_compat"' };
    }

    if (key === 'SEARCH_SOURCE') {
      const parsed = SearchSourceSchema.safeParse(trimmed);
      return parsed.success
        ? { data: parsed.data, error: null }
        : { data: null, error: 'SEARCH_SOURCE must be "scrapling" or "browser"' };
    }

    if (key === 'SNIPER_HOURLY_LIMIT') {
      const parsed = parseStrictIntInRange(trimmed, 1, 20);
      return parsed !== null
        ? { data: String(parsed), error: null }
        : { data: null, error: 'SNIPER_HOURLY_LIMIT must be an integer between 1 and 20' };
    }

    if (key === 'SNIPER_WORK_HOURS') {
      const normalized = normalizeWorkHours(trimmed);
      return normalized !== null
        ? { data: normalized, error: null }
        : { data: null, error: 'SNIPER_WORK_HOURS must be HH-HH with 0 <= start < end <= 24' };
    }

    if (key === 'SNIPER_WORK_DAYS') {
      const normalized = normalizeWorkDays(trimmed);
      return normalized !== null
        ? { data: normalized, error: null }
        : { data: null, error: 'SNIPER_WORK_DAYS must be a range like 1-5 or comma list of 1..7' };
    }

    if (key === 'SNIPER_TZ') {
      return isValidIanaTimezone(trimmed)
        ? { data: trimmed, error: null }
        : { data: null, error: 'SNIPER_TZ must be a valid IANA timezone' };
    }

    if (key === 'SNIPER_AUTO_THRESHOLD') {
      const parsed = parseStrictIntInRange(trimmed, 0, 100);
      return parsed !== null
        ? { data: String(parsed), error: null }
        : { data: null, error: 'SNIPER_AUTO_THRESHOLD must be an integer between 0 and 100' };
    }

    if (key === 'SNIPER_MAX_RESPONSES') {
      const parsed = parseStrictIntInRange(trimmed, 10, 10000);
      return parsed !== null
        ? { data: String(parsed), error: null }
        : { data: null, error: 'SNIPER_MAX_RESPONSES must be an integer between 10 and 10000' };
    }

    if (key === 'SNIPER_MAX_AGE_HOURS') {
      const parsed = parseStrictIntInRange(trimmed, 1, 720);
      return parsed !== null
        ? { data: String(parsed), error: null }
        : { data: null, error: 'SNIPER_MAX_AGE_HOURS must be an integer between 1 and 720' };
    }

    if (key === 'GOVERNOR_STATE_JSON') {
      try {
        JSON.parse(trimmed);
        return { data: trimmed, error: null };
      } catch {
        return { data: null, error: 'GOVERNOR_STATE_JSON must be valid JSON' };
      }
    }

    return { data: trimmed, error: null };
  }
}
