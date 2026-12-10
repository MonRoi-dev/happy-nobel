import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  CircuitBreaker,
  type CircuitBreakerState,
} from '../../utils/circuit-breaker.util.ts';
import { createLogger } from '../../utils/logger.ts';
import type { IConfigStore, SafeResult } from '../config-store/config-store.service.ts';
import type { HhVacancyShortItem, IHhHybridService } from '../hh-hybrid/index.ts';
import {
  ScrapedSerpItemSchema,
  ScrapedVacancyDetailsSchema,
  type IScraperBridgeService,
  type ScrapedSerpItem,
  type ScrapedVacancyDetails,
  type ScraperSearchFilter,
  type ScraperSearchOptions,
} from './sniper.types.ts';

const logger = createLogger('SniperScraper');

const DEFAULT_BLOCK_COOLDOWN_MS = 2 * 60 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 300_000;
const MAX_VACANCY_IDS_PER_BATCH = 15;

export interface ScraperBlockedEvent {
  readonly reason: string;
  readonly statusCodeOrExit: number;
}

export type SpawnFunction = (
  command: string,
  args: ReadonlyArray<string>,
  options: { readonly stdio: ['ignore', 'pipe', 'pipe'] }
) => ChildProcess;

export interface ScraperBridgeOptions {
  readonly spawnFn?: SpawnFunction;
  readonly existsSyncFn?: (targetPath: string) => boolean;
  readonly circuitBreaker?: CircuitBreaker;
  readonly hhHybrid?: IHhHybridService;
  readonly onBlocked?: (event: ScraperBlockedEvent) => void | Promise<void>;
  readonly scriptPath?: string;
  readonly timeoutMs?: number;
  readonly nowFn?: () => number;
  readonly minDelaySec?: number;
  readonly maxDelaySec?: number;
}

interface SubprocessOutcome {
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly spawnError: string | null;
  readonly stdout: string;
  readonly stderr: string;
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return min;
  }
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

function extractBlockReason(stderr: string): string {
  const lines = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    const idx = line.indexOf('BLOCKED:');
    if (idx !== -1) {
      return line.slice(idx + 'BLOCKED:'.length).trim() || 'Blocked by HH.ru';
    }
  }

  return lines[lines.length - 1] ?? 'Blocked by HH.ru (exit code 2)';
}

function summarizeStderr(stderr: string): string {
  const lines = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) {
    return '';
  }
  return lines[lines.length - 1]!.slice(0, 300);
}

function parseJsonlLines<TSchema extends z.ZodTypeAny>(
  stdout: string,
  schema: TSchema,
  label: string
): Array<z.infer<TSchema>> {
  const results: Array<z.infer<TSchema>> = [];
  const lines = stdout.split(/\r?\n/);

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      continue;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(trimmed);
    } catch (err) {
      logger.warn(
        `Skipped malformed JSONL line (${label}): ${
          err instanceof Error ? err.message : 'invalid JSON'
        }`
      );
      continue;
    }

    const validated = schema.safeParse(parsedJson);
    if (!validated.success) {
      const issue = validated.error.issues[0];
      logger.warn(
        `Skipped schema-invalid JSONL line (${label}): ${
          issue ? `${issue.path.join('.')}: ${issue.message}` : 'validation failed'
        }`
      );
      continue;
    }

    results.push(validated.data);
  }

  return results;
}

export class ScraperBridgeService implements IScraperBridgeService {
  private readonly configStore: IConfigStore;
  private readonly spawnFn: SpawnFunction;
  private readonly existsSyncFn: (targetPath: string) => boolean;
  private readonly circuitBreaker: CircuitBreaker;
  private readonly hhHybrid?: IHhHybridService;
  private readonly onBlocked?: (event: ScraperBlockedEvent) => void | Promise<void>;
  private readonly scriptPath: string;
  private readonly timeoutMs: number;
  private readonly nowFn: () => number;
  private readonly minDelaySec?: number;
  private readonly maxDelaySec?: number;

  constructor(configStore: IConfigStore, options?: ScraperBridgeOptions) {
    this.configStore = configStore;
    this.spawnFn =
      options?.spawnFn ??
      ((cmd, args, opts) => spawn(cmd, [...args], opts));
    this.existsSyncFn = options?.existsSyncFn ?? existsSync;
    this.nowFn = options?.nowFn ?? (() => Date.now());
    this.circuitBreaker =
      options?.circuitBreaker ??
      new CircuitBreaker({
        failureThreshold: 1,
        cooldownMs: DEFAULT_BLOCK_COOLDOWN_MS,
        nowFn: this.nowFn,
      });
    this.hhHybrid = options?.hhHybrid;
    this.onBlocked = options?.onBlocked;
    this.scriptPath =
      options?.scriptPath ??
      path.resolve(process.cwd(), 'scripts', 'hh-scraper', 'hh_scraper.py');
    this.timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.minDelaySec = options?.minDelaySec;
    this.maxDelaySec = options?.maxDelaySec;
  }

  public canExecute(): boolean {
    return this.circuitBreaker.canExecute();
  }

  public getCircuitState(): CircuitBreakerState {
    return this.circuitBreaker.getState();
  }

  public resolvePythonExecutable(): string {
    const configured = this.configStore.get('SCRAPER_PYTHON').data?.trim() ?? '';
    if (configured.length > 0) {
      return configured;
    }

    const venvPython = path.resolve(
      process.cwd(),
      'scripts',
      'hh-scraper',
      '.venv',
      'bin',
      'python'
    );
    if (this.existsSyncFn(venvPython)) {
      return venvPython;
    }

    return 'python3';
  }

  public async runSearch(
    filter: ScraperSearchFilter,
    opts?: ScraperSearchOptions
  ): Promise<SafeResult<ScrapedSerpItem[]>> {
    const queryText = filter.queryText.trim();
    if (!queryText) {
      return { data: null, error: 'Search queryText cannot be empty' };
    }

    if (this.isBrowserSearchMode() && this.hhHybrid) {
      return this.runBrowserSearchFallback(filter, opts);
    }

    if (!this.circuitBreaker.canExecute()) {
      return { data: null, error: 'SCRAPER_CIRCUIT_OPEN' };
    }

    const pages = clampInt(opts?.pages ?? 2, 1, 3);
    const periodDays = clampInt(opts?.periodDays ?? 3, 1, 30);

    const args: string[] = [
      this.scriptPath,
      'search',
      '--text',
      queryText,
      '--pages',
      String(pages),
      '--period',
      String(periodDays),
    ];

    if (filter.excludedWords && filter.excludedWords.trim().length > 0) {
      args.push('--excluded', filter.excludedWords.trim());
    }
    if (filter.areaId && filter.areaId.trim().length > 0) {
      args.push('--area', filter.areaId.trim());
    }
    if (filter.schedule && filter.schedule.trim().length > 0) {
      args.push('--schedule', filter.schedule.trim());
    }
    if (filter.salaryFrom != null && filter.salaryFrom > 0) {
      args.push('--salary', String(Math.trunc(filter.salaryFrom)));
    }
    if (this.minDelaySec !== undefined) {
      args.push('--min-delay', String(this.minDelaySec));
    }
    if (this.maxDelaySec !== undefined) {
      args.push('--max-delay', String(this.maxDelaySec));
    }

    const outcome = await this.execPython(args);
    const handledError = await this.handleSubprocessFailure(outcome);
    if (handledError !== null) {
      return { data: null, error: handledError };
    }

    this.circuitBreaker.recordSuccess();
    const items = parseJsonlLines(outcome.stdout, ScrapedSerpItemSchema, 'search');
    return { data: items, error: null };
  }

  public async fetchDetails(
    vacancyIds: ReadonlyArray<string>
  ): Promise<SafeResult<ScrapedVacancyDetails[]>> {
    const normalizedIds = Array.from(
      new Set(vacancyIds.map((id) => id.trim()).filter((id) => id.length > 0))
    );

    if (normalizedIds.length === 0) {
      return { data: [], error: null };
    }

    if (this.isBrowserSearchMode() && this.hhHybrid) {
      return this.fetchBrowserDetailsFallback(normalizedIds);
    }

    const allDetails: ScrapedVacancyDetails[] = [];

    for (let i = 0; i < normalizedIds.length; i += MAX_VACANCY_IDS_PER_BATCH) {
      if (!this.circuitBreaker.canExecute()) {
        return { data: null, error: 'SCRAPER_CIRCUIT_OPEN' };
      }

      const chunk = normalizedIds.slice(i, i + MAX_VACANCY_IDS_PER_BATCH);
      const args: string[] = [
        this.scriptPath,
        'vacancy',
        '--ids',
        chunk.join(','),
      ];
      if (this.minDelaySec !== undefined) {
        args.push('--min-delay', String(this.minDelaySec));
      }
      if (this.maxDelaySec !== undefined) {
        args.push('--max-delay', String(this.maxDelaySec));
      }

      const outcome = await this.execPython(args);
      const handledError = await this.handleSubprocessFailure(outcome);
      if (handledError !== null) {
        return { data: null, error: handledError };
      }

      this.circuitBreaker.recordSuccess();
      const parsedChunk = parseJsonlLines(
        outcome.stdout,
        ScrapedVacancyDetailsSchema,
        'vacancy'
      );
      allDetails.push(...parsedChunk);
    }

    return { data: allDetails, error: null };
  }

  private isBrowserSearchMode(): boolean {
    const viaMethod = this.configStore.getSearchSource?.();
    if (viaMethod && viaMethod.error === null && viaMethod.data) {
      return viaMethod.data === 'browser';
    }
    return this.configStore.get('SEARCH_SOURCE').data === 'browser';
  }

  private async runBrowserSearchFallback(
    filter: ScraperSearchFilter,
    opts?: ScraperSearchOptions
  ): Promise<SafeResult<ScrapedSerpItem[]>> {
    if (!this.hhHybrid) {
      return { data: null, error: 'BROWSER_SEARCH_UNAVAILABLE' };
    }

    const maxPages = clampInt(opts?.pages ?? 1, 1, 3);
    const collected: ScrapedSerpItem[] = [];
    const seenIds = new Set<string>();
    const fallbackNowIso = new Date(this.nowFn()).toISOString();

    for (let page = 0; page < maxPages; page++) {
      const res = await this.hhHybrid.searchVacancies({
        queryText: filter.queryText,
        excludedWords: filter.excludedWords,
        areaId: filter.areaId,
        schedule: filter.schedule,
        salaryFrom: filter.salaryFrom,
        page,
        perPage: 50,
      });

      if (res.error || !res.data) {
        if (page === 0) {
          return { data: null, error: res.error ?? 'Browser search failed' };
        }
        break;
      }

      for (const item of res.data.items) {
        if (seenIds.has(item.id)) {
          continue;
        }
        seenIds.add(item.id);
        collected.push(this.mapBrowserItemToSerp(item, fallbackNowIso));
      }

      if (res.data.items.length === 0 || res.data.pages <= page + 1) {
        break;
      }
    }

    return { data: collected, error: null };
  }

  private async fetchBrowserDetailsFallback(
    vacancyIds: ReadonlyArray<string>
  ): Promise<SafeResult<ScrapedVacancyDetails[]>> {
    if (!this.hhHybrid) {
      return { data: null, error: 'BROWSER_DETAILS_UNAVAILABLE' };
    }

    const details: ScrapedVacancyDetails[] = [];
    let lastError: string | null = null;

    for (const id of vacancyIds) {
      const res = await this.hhHybrid.getVacancyDetails(id);
      if (res.error || !res.data) {
        lastError = res.error ?? `Failed to fetch details for ${id}`;
        continue;
      }

      const v = res.data.vacancy;
      details.push({
        vacancyId: v.id,
        name: v.name,
        companyName: v.employer?.name ?? 'Работодатель не указан',
        salaryText: res.data.salaryText,
        descriptionHtml: v.description,
        descriptionText: res.data.cleanDescription,
        keySkills: v.key_skills.map((s) => s.name),
        archived: Boolean(v.archived),
        hasTest: Boolean(v.has_test),
        letterRequired: Boolean(v.response_letter_required),
        responsesCount: null,
        url: v.alternate_url,
      });
    }

    if (details.length === 0 && lastError !== null) {
      return { data: null, error: lastError };
    }

    return { data: details, error: null };
  }

  private mapBrowserItemToSerp(
    item: HhVacancyShortItem,
    publishedAtIso: string
  ): ScrapedSerpItem {
    return {
      vacancyId: item.id,
      name: item.name,
      companyId: item.employer?.id ?? null,
      companyName: item.employer?.name ?? 'Работодатель не указан',
      employerRating: null,
      accredited: false,
      trusted: false,
      salaryFrom: item.salary?.from ?? null,
      salaryTo: item.salary?.to ?? null,
      currency: item.salary?.currency ?? null,
      gross: item.salary?.gross ?? null,
      experience: null,
      workFormats: [],
      areaId: null,
      areaName: null,
      publishedAt: publishedAtIso,
      responsesCount: null,
      recruiterOnline: null,
      hasTest: Boolean(item.has_test),
      letterRequired: Boolean(item.response_letter_required),
      closed: Boolean(item.archived),
      url: item.alternate_url,
    };
  }

  private async handleSubprocessFailure(
    outcome: SubprocessOutcome
  ): Promise<string | null> {
    if (outcome.timedOut) {
      return `SCRAPER_TIMEOUT: Scraper timed out after ${this.timeoutMs}ms`;
    }

    if (outcome.spawnError !== null) {
      return `SCRAPER_SPAWN_ERROR: ${outcome.spawnError}`;
    }

    if (outcome.exitCode === 2) {
      const reason = extractBlockReason(outcome.stderr);
      this.circuitBreaker.recordFailure();
      if (this.onBlocked) {
        try {
          await this.onBlocked({ reason, statusCodeOrExit: 2 });
        } catch (err) {
          logger.error('onBlocked callback failed', err);
        }
      }
      return 'SCRAPER_BLOCKED';
    }

    if (outcome.exitCode !== 0) {
      const detail = summarizeStderr(outcome.stderr);
      return detail
        ? `SCRAPER_EXIT_${outcome.exitCode ?? 'NULL'}: ${detail}`
        : `SCRAPER_EXIT_${outcome.exitCode ?? 'NULL'}`;
    }

    return null;
  }

  private execPython(args: ReadonlyArray<string>): Promise<SubprocessOutcome> {
    const pythonBin = this.resolvePythonExecutable();

    return new Promise<SubprocessOutcome>((resolve) => {
      let child: ChildProcess;
      try {
        child = this.spawnFn(pythonBin, args, {
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        resolve({
          exitCode: null,
          timedOut: false,
          spawnError: err instanceof Error ? err.message : String(err),
          stdout: '',
          stderr: '',
        });
        return;
      }

      let stdout = '';
      let stderr = '';
      let settled = false;
      let closeFallbackTimer: ReturnType<typeof setTimeout> | null = null;

      const finish = (outcome: SubprocessOutcome): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timeoutTimer);
        if (closeFallbackTimer !== null) {
          clearTimeout(closeFallbackTimer);
          closeFallbackTimer = null;
        }
        resolve(outcome);
      };

      const timeoutTimer = setTimeout(() => {
        try {
          child.kill?.('SIGKILL');
        } catch {
          // ignore kill failures if child already exited
        }
        finish({
          exitCode: null,
          timedOut: true,
          spawnError: null,
          stdout,
          stderr,
        });
      }, this.timeoutMs);

      child.stdout?.on('data', (chunk: unknown) => {
        stdout += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      });

      child.stderr?.on('data', (chunk: unknown) => {
        stderr += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      });

      child.once?.('error', (err: Error) => {
        finish({
          exitCode: null,
          timedOut: false,
          spawnError: err.message,
          stdout,
          stderr,
        });
      });

      child.once?.('close', (code: number | null) => {
        finish({
          exitCode: code,
          timedOut: false,
          spawnError: null,
          stdout,
          stderr,
        });
      });

      child.once?.('exit', (code: number | null) => {
        if (!settled && closeFallbackTimer === null) {
          closeFallbackTimer = setTimeout(() => {
            finish({
              exitCode: code,
              timedOut: false,
              spawnError: null,
              stdout,
              stderr,
            });
          }, 10);
          closeFallbackTimer.unref?.();
        }
      });
    });
  }
}
