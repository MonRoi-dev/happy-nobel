import { eq } from 'drizzle-orm';
import type { AppDatabase } from '../../db/index.ts';
import {
  applicationRecords,
  userProfiles,
  type CandidateStatus,
  type SearchFilter,
  type UserProfile,
  type VacancyCandidate,
} from '../../db/schema.ts';
import { createLogger } from '../../utils/logger.ts';
import type {
  IConfigStore,
  SafeResult,
  SearchSource,
  SniperExperience,
  SniperSettingsSnapshot,
} from '../config-store/config-store.service.ts';
import type { IHhHybridService } from '../hh-hybrid/index.ts';
import {
  VacancyFitResultSchema,
  type ILlmService,
  type VacancyFitResult,
} from '../llm/index.ts';
import type { IAccountActionGovernor } from './account-action-governor.ts';
import {
  chanceScore,
  computeDescriptionHash,
  computeProfileFingerprint,
  finalScore,
  prefilter,
} from './chance-scorer.ts';
import type {
  ICandidateRepository,
  IScraperBridgeService,
  ISniperService,
  RejectReason,
  SniperBucketStats,
  SniperDiscoverySummary,
  SniperDispatchSummary,
  SniperScoringSummary,
  SniperStatusSummary,
} from './sniper.types.ts';

const logger = createLogger('Sniper');

const DEFAULT_MAX_PENDING_APPROVALS = 10;
const DEFAULT_SHORTLIST_BATCH_SIZE = 12;
const DEFAULT_MIN_CHANCE_THRESHOLD = 30;
const BLOCKLIST_ACTIVE_STATUSES: CandidateStatus[] = [
  'new',
  'shortlisted',
  'scored',
  'approval_pending',
  'queued',
];

export interface SniperCaptchaPort {
  isAwaitingCaptcha(): boolean;
  handleCaptchaDetected(snapshot: {
    readonly detected: boolean;
    readonly pageUrl: string;
  }): Promise<unknown>;
}

export interface SniperApplicationSentPayload {
  readonly vacancyId: string;
  readonly companyName: string;
  readonly positionTitle: string;
  readonly salaryText: string;
  readonly vacancyUrl: string;
  readonly matchScore: number;
  readonly todayCount: number;
  readonly dailyLimit: number;
}

export interface SniperServiceDeps {
  readonly configStore: IConfigStore;
  readonly db: AppDatabase;
  readonly repo: ICandidateRepository;
  readonly scraperBridge: IScraperBridgeService;
  readonly governor: IAccountActionGovernor;
  readonly llm: ILlmService;
  readonly hhHybrid: IHhHybridService;
  readonly captchaService?: SniperCaptchaPort;
  readonly onSendApprovalCard?: (
    candidate: VacancyCandidate
  ) => Promise<SafeResult<boolean>>;
  readonly onApplicationSent?: (
    payload: SniperApplicationSentPayload
  ) => Promise<void>;
  readonly onNotifyAdmin?: (htmlText: string) => Promise<void>;
  readonly maxPendingApprovals?: number;
  readonly shortlistBatchSize?: number;
  readonly minChanceThreshold?: number;
  readonly nowFn?: () => number;
}

function escapeHtmlBasic(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatQuestionsEscalationHtml(
  vacancyName: string,
  vacancyUrl: string,
  companyName: string,
  coverLetter?: string
): string {
  const letterBlock = coverLetter
    ? `\n\n📝 <b>Сопроводительное письмо:</b>\n<pre>${escapeHtmlBasic(coverLetter)}</pre>`
    : '';
  return `⚠️ <b>Вакансия требует ручного отклика:</b>\n<a href="${vacancyUrl}">${escapeHtmlBasic(
    vacancyName
  )}</a> (${escapeHtmlBasic(companyName)})\n<i>Требуется ручное прохождение теста.</i>${letterBlock}`;
}

function formatCandidateSalaryText(candidate: VacancyCandidate): string {
  const { salaryFrom, salaryTo, currency, gross } = candidate;
  if (salaryFrom == null && salaryTo == null) {
    return 'Не указана';
  }
  const cur = currency ?? 'RUR';
  let base: string;
  if (salaryFrom != null && salaryTo != null) {
    base = `${salaryFrom} - ${salaryTo} ${cur}`;
  } else if (salaryFrom != null) {
    base = `от ${salaryFrom} ${cur}`;
  } else {
    base = `до ${salaryTo} ${cur}`;
  }
  if (gross === false) {
    return `${base} (на руки)`;
  }
  if (gross === true) {
    return `${base} (до вычета налогов)`;
  }
  return base;
}

function parseFitResultSafe(
  fitJson: string | null | undefined,
  fallbackScore: number | null | undefined
): VacancyFitResult | null {
  if (!fitJson || !fitJson.trim()) {
    return null;
  }
  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(fitJson);
  } catch {
    return null;
  }

  const strict = VacancyFitResultSchema.safeParse(parsedRaw);
  if (strict.success) {
    return strict.data;
  }

  if (typeof parsedRaw === 'object' && parsedRaw !== null) {
    const obj = parsedRaw as Record<string, unknown>;
    const score =
      typeof obj.fitScore === 'number' && Number.isFinite(obj.fitScore)
        ? Math.max(0, Math.min(100, Math.round(obj.fitScore)))
        : Math.max(0, Math.min(100, Math.round(fallbackScore ?? 0)));
    const seniority =
      obj.seniorityFit === 'under' ||
      obj.seniorityFit === 'match' ||
      obj.seniorityFit === 'over'
        ? obj.seniorityFit
        : 'match';
    const toStringArray = (val: unknown): string[] =>
      Array.isArray(val)
        ? val
            .filter((item): item is string => typeof item === 'string')
            .map((s) => s.trim())
            .filter((s) => s.length > 0)
        : [];
    const reasoning =
      typeof obj.reasoning === 'string' && obj.reasoning.trim().length >= 3
        ? obj.reasoning.trim()
        : 'Cached fit evaluation';

    return {
      fitScore: score,
      mustHaveMissing: toStringArray(obj.mustHaveMissing),
      matchedMustHaves: toStringArray(obj.matchedMustHaves),
      seniorityFit: seniority,
      redFlags: toStringArray(obj.redFlags),
      reasoning,
    };
  }

  return null;
}

function parseIntSetting(
  raw: string | null | undefined,
  min: number,
  max: number,
  fallback: number
): number {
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

function buildSearchKey(filter: Pick<SearchFilter, 'id' | 'queryText'>): string {
  return `filter_${filter.id}:${filter.queryText}`;
}

function isTransientOrAuthApplyError(errMsg: string): boolean {
  const lower = errMsg.toLowerCase();
  return (
    errMsg === 'ABORTED_BROWSER_CLOSED' ||
    errMsg === 'HH_SESSION_NOT_LOGGED_IN' ||
    lower.includes('/account/login') ||
    lower.includes('не авторизован') ||
    lower.includes('not logged in') ||
    lower.includes('браузер занят') ||
    lower.includes('ожидает решения капчи') ||
    lower.includes('browser is busy')
  );
}

export class SniperService implements ISniperService {
  private readonly configStore: IConfigStore;
  private readonly db: AppDatabase;
  private readonly repo: ICandidateRepository;
  private readonly scraperBridge: IScraperBridgeService;
  private readonly governor: IAccountActionGovernor;
  private readonly llm: ILlmService;
  private readonly hhHybrid: IHhHybridService;
  private readonly captchaService?: SniperCaptchaPort;
  private readonly onSendApprovalCard?: (
    candidate: VacancyCandidate
  ) => Promise<SafeResult<boolean>>;
  private readonly onApplicationSent?: (
    payload: SniperApplicationSentPayload
  ) => Promise<void>;
  private readonly onNotifyAdmin?: (htmlText: string) => Promise<void>;
  private readonly maxPendingApprovals: number;
  private readonly shortlistBatchSize: number;
  private readonly minChanceThreshold: number;
  private readonly nowFn: () => number;

  constructor(deps: SniperServiceDeps) {
    this.configStore = deps.configStore;
    this.db = deps.db;
    this.repo = deps.repo;
    this.scraperBridge = deps.scraperBridge;
    this.governor = deps.governor;
    this.llm = deps.llm;
    this.hhHybrid = deps.hhHybrid;
    this.captchaService = deps.captchaService;
    this.onSendApprovalCard = deps.onSendApprovalCard;
    this.onApplicationSent = deps.onApplicationSent;
    this.onNotifyAdmin = deps.onNotifyAdmin;
    this.maxPendingApprovals = Math.max(
      1,
      deps.maxPendingApprovals ?? DEFAULT_MAX_PENDING_APPROVALS
    );
    this.shortlistBatchSize = Math.max(
      1,
      deps.shortlistBatchSize ?? DEFAULT_SHORTLIST_BATCH_SIZE
    );
    this.minChanceThreshold = Math.max(
      0,
      Math.min(100, deps.minChanceThreshold ?? DEFAULT_MIN_CHANCE_THRESHOLD)
    );
    this.nowFn = deps.nowFn ?? (() => Date.now());
  }

  public async runDiscoveryCycle(): Promise<SafeResult<SniperDiscoverySummary>> {
    const cfg = this.readSniperConfig();
    const nowMs = this.nowFn();
    const nowIso = new Date(nowMs).toISOString();

    const expiredCount = this.repo.expireStaleCandidates(cfg.maxAgeHours, nowMs);
    const filters = this.repo.getActiveFilters();

    if (filters.length === 0) {
      return {
        data: {
          filtersChecked: 0,
          fetchedCount: 0,
          insertedCount: 0,
          updatedCount: 0,
          expiredCount,
          prefilteredRejectedCount: 0,
          shortlistedCount: 0,
          blocked: false,
          error: null,
        },
        error: null,
      };
    }

    let filtersChecked = 0;
    let fetchedCount = 0;
    let insertedCount = 0;
    let updatedCount = 0;
    let blocked = false;
    let lastError: string | null = null;

    const closedIds = new Set<string>();
    const excludedBySearchKey = new Map<string, string>();

    for (const filter of filters) {
      const searchKey = buildSearchKey(filter);
      if (filter.excludedWords && filter.excludedWords.trim().length > 0) {
        excludedBySearchKey.set(searchKey, filter.excludedWords.trim());
        excludedBySearchKey.set(filter.queryText, filter.excludedWords.trim());
      }

      filtersChecked += 1;
      const searchRes = await this.scraperBridge.runSearch(filter);
      if (
        searchRes.error === 'SCRAPER_BLOCKED' ||
        searchRes.error === 'SCRAPER_CIRCUIT_OPEN'
      ) {
        blocked = true;
        lastError = searchRes.error;
        logger.warn(`Sniper discovery paused (${searchRes.error}) on filter "${filter.queryText}".`);
        break;
      }

      if (searchRes.error || !searchRes.data) {
        lastError = searchRes.error ?? 'Search failed';
        logger.warn(`Sniper search error for "${filter.queryText}": ${lastError}`);
        continue;
      }

      fetchedCount += searchRes.data.length;
      for (const item of searchRes.data) {
        if (item.closed) {
          closedIds.add(item.vacancyId);
        }
      }

      const upsertRes = this.repo.upsertFromSerp(searchRes.data, searchKey, nowIso);
      insertedCount += upsertRes.inserted;
      updatedCount += upsertRes.updated;
    }

    const newCandidates = this.repo.getNewCandidates(500);
    const appliedIds = this.findAppliedVacancyIds(
      newCandidates.map((candidate) => candidate.vacancyId)
    );

    const isCompanyBlacklisted = (companyName: string): boolean =>
      this.configStore.isCompanyBlacklisted(companyName).data === true;

    let prefilteredRejectedCount = 0;
    let shortlistedCount = 0;

    for (const candidate of newCandidates) {
      if (appliedIds.has(candidate.vacancyId)) {
        this.repo.markStatus(
          candidate.vacancyId,
          'applied',
          'already_applied',
          undefined,
          nowIso
        );
        continue;
      }

      const filterExcluded = excludedBySearchKey.get(candidate.searchKey) ?? null;
      const rejectReason = prefilter(
        {
          ...candidate,
          closed: closedIds.has(candidate.vacancyId),
        },
        {
          experience: cfg.experience,
          minSalary: cfg.minSalary,
          maxResponses: cfg.maxResponses,
          maxAgeHours: cfg.maxAgeHours,
          excludedWords: filterExcluded,
          isCompanyBlacklisted,
        },
        nowMs
      );

      if (rejectReason !== null) {
        this.repo.updateChanceOutcome(
          candidate.vacancyId,
          {
            chanceScore: 0,
            status: 'rejected',
            statusReason: rejectReason,
          },
          nowIso
        );
        prefilteredRejectedCount += 1;
        continue;
      }

      const score = chanceScore(
        candidate,
        {
          experience: cfg.experience,
          minSalary: cfg.minSalary,
        },
        nowMs
      );

      if (score >= this.minChanceThreshold) {
        this.repo.updateChanceOutcome(
          candidate.vacancyId,
          {
            chanceScore: score,
            status: 'shortlisted',
            statusReason: null,
          },
          nowIso
        );
        shortlistedCount += 1;
      } else {
        this.repo.updateChanceOutcome(
          candidate.vacancyId,
          {
            chanceScore: score,
            status: 'rejected',
            statusReason: 'low_score',
          },
          nowIso
        );
        prefilteredRejectedCount += 1;
      }
    }

    return {
      data: {
        filtersChecked,
        fetchedCount,
        insertedCount,
        updatedCount,
        expiredCount,
        prefilteredRejectedCount,
        shortlistedCount,
        blocked,
        error: lastError,
      },
      error: null,
    };
  }

  public async runScoringCycle(): Promise<SafeResult<SniperScoringSummary>> {
    const profile = this.getActiveProfile();
    if (!profile) {
      return {
        data: {
          processedCount: 0,
          cacheHitsCount: 0,
          detailsFetchedCount: 0,
          llmEvaluatedCount: 0,
          queuedCount: 0,
          approvalPendingCount: 0,
          rejectedCount: 0,
          expiredCount: 0,
          blocked: false,
          error: 'NO_USER_PROFILE',
        },
        error: null,
      };
    }

    const shortlist = this.repo.getShortlistCandidates(this.shortlistBatchSize);
    if (shortlist.length === 0) {
      return {
        data: {
          processedCount: 0,
          cacheHitsCount: 0,
          detailsFetchedCount: 0,
          llmEvaluatedCount: 0,
          queuedCount: 0,
          approvalPendingCount: 0,
          rejectedCount: 0,
          expiredCount: 0,
          blocked: false,
          error: null,
        },
        error: null,
      };
    }

    const nowMs = this.nowFn();
    const nowIso = new Date(nowMs).toISOString();
    const appliedIds = this.findAppliedVacancyIds(
      shortlist.map((candidate) => candidate.vacancyId)
    );

    const remaining: VacancyCandidate[] = [];
    for (const candidate of shortlist) {
      if (appliedIds.has(candidate.vacancyId)) {
        this.repo.markStatus(
          candidate.vacancyId,
          'applied',
          'already_applied',
          undefined,
          nowIso
        );
      } else {
        remaining.push(candidate);
      }
    }

    if (remaining.length === 0) {
      return {
        data: {
          processedCount: 0,
          cacheHitsCount: 0,
          detailsFetchedCount: 0,
          llmEvaluatedCount: 0,
          queuedCount: 0,
          approvalPendingCount: 0,
          rejectedCount: 0,
          expiredCount: 0,
          blocked: false,
          error: null,
        },
        error: null,
      };
    }

    const detailsRes = await this.scraperBridge.fetchDetails(
      remaining.map((candidate) => candidate.vacancyId)
    );
    if (
      detailsRes.error === 'SCRAPER_BLOCKED' ||
      detailsRes.error === 'SCRAPER_CIRCUIT_OPEN'
    ) {
      return {
        data: {
          processedCount: 0,
          cacheHitsCount: 0,
          detailsFetchedCount: 0,
          llmEvaluatedCount: 0,
          queuedCount: 0,
          approvalPendingCount: 0,
          rejectedCount: 0,
          expiredCount: 0,
          blocked: true,
          error: detailsRes.error,
        },
        error: null,
      };
    }

    if (detailsRes.error || !detailsRes.data) {
      return {
        data: {
          processedCount: 0,
          cacheHitsCount: 0,
          detailsFetchedCount: 0,
          llmEvaluatedCount: 0,
          queuedCount: 0,
          approvalPendingCount: 0,
          rejectedCount: 0,
          expiredCount: 0,
          blocked: false,
          error: detailsRes.error ?? 'Failed to fetch vacancy details',
        },
        error: null,
      };
    }

    const candidateById = new Map(
      remaining.map((candidate) => [candidate.vacancyId, candidate])
    );

    const cfg = this.readSniperConfig();
    const profileFingerprint = computeProfileFingerprint(
      profile.resumeRawText,
      profile.customPromptRules,
      cfg.minMatchScore,
      cfg.autoThreshold
    );

    let processedCount = 0;
    let cacheHitsCount = 0;
    const detailsFetchedCount = detailsRes.data.length;
    let llmEvaluatedCount = 0;
    let queuedCount = 0;
    let approvalPendingCount = 0;
    let rejectedCount = 0;
    let expiredCount = 0;
    let lastError: string | null = null;
    let llmHealthChecked = false;
    let llmHealthy = true;
    let pendingApprovalsCount = this.repo.countByStatus().approval_pending;

    const fetchedDetailIds = new Set(
      detailsRes.data.map((detail) => detail.vacancyId)
    );
    for (const candidate of remaining) {
      if (!fetchedDetailIds.has(candidate.vacancyId)) {
        this.repo.markStatus(
          candidate.vacancyId,
          'expired',
          'not_found',
          undefined,
          nowIso
        );
        expiredCount += 1;
      }
    }

    for (const detail of detailsRes.data) {
      const candidate = candidateById.get(detail.vacancyId);
      if (!candidate) {
        continue;
      }

      processedCount += 1;

      if (detail.archived) {
        this.repo.markStatus(
          detail.vacancyId,
          'rejected',
          'archived',
          undefined,
          nowIso
        );
        rejectedCount += 1;
        continue;
      }

      const rawDesc = (detail.descriptionText || detail.descriptionHtml).trim();
      const cleanDesc =
        rawDesc.length >= 10
          ? rawDesc
          : `${detail.name} — ${detail.companyName}`;
      const descriptionHash = computeDescriptionHash(cleanDesc);

      let fit: VacancyFitResult | null = null;
      const cached = this.repo.findCachedFit(descriptionHash, profileFingerprint);
      if (cached !== null) {
        fit = parseFitResultSafe(cached.fitJson, cached.fitScore);
        if (fit !== null) {
          cacheHitsCount += 1;
        }
      }

      if (fit === null) {
        if (!llmHealthChecked) {
          const healthRes = await this.llm.checkHealth();
          llmHealthChecked = true;
          if (healthRes.error || !healthRes.data) {
            llmHealthy = false;
            lastError = healthRes.error ?? 'LLM is unavailable';
            logger.warn(`Sniper scoring aborted: LLM unavailable (${lastError})`);
            break;
          }
        }
        if (!llmHealthy) {
          break;
        }

        if (!this.llm.evaluateFit) {
          lastError = 'LlmService.evaluateFit is not implemented';
          logger.warn(lastError);
          break;
        }

        const fitRes = await this.llm.evaluateFit({
          resumeRawText: profile.resumeRawText,
          vacancyTitle: detail.name,
          companyName: detail.companyName,
          vacancyDescription: cleanDesc,
          keySkills: detail.keySkills,
          customPromptRules: profile.customPromptRules,
        });

        if (fitRes.error || !fitRes.data) {
          lastError = fitRes.error ?? 'Fit evaluation failed';
          logger.warn(
            `LLM evaluateFit failed for vacancy ${detail.vacancyId}; keeping shortlisted (${lastError})`
          );
          continue;
        }

        fit = fitRes.data;
        llmEvaluatedCount += 1;
      }

      const final = finalScore(fit.fitScore, candidate.chanceScore ?? 50);

      let nextStatus: CandidateStatus;
      let nextReason: string | null = null;

      if (fit.fitScore < cfg.minMatchScore || fit.mustHaveMissing.length >= 2) {
        nextStatus = 'rejected';
        nextReason =
          fit.fitScore < cfg.minMatchScore ? 'low_fit' : 'missing_must_have';
      } else if (fit.fitScore >= cfg.autoThreshold) {
        nextStatus = 'queued';
      } else if (pendingApprovalsCount < this.maxPendingApprovals) {
        nextStatus = 'approval_pending';
        nextReason = 'waiting_approval';
      } else {
        nextStatus = 'scored';
        nextReason = 'approval_queue_full';
      }

      this.repo.saveScoredResult(
        detail.vacancyId,
        {
          description: cleanDesc,
          descriptionHash,
          keySkillsJson: JSON.stringify(detail.keySkills ?? []),
          fitScore: fit.fitScore,
          finalScore: final,
          fitJson: JSON.stringify(fit),
          profileFingerprint,
          status: nextStatus,
          statusReason: nextReason,
        },
        nowIso
      );

      if (nextStatus === 'rejected') {
        rejectedCount += 1;
      } else if (nextStatus === 'queued') {
        queuedCount += 1;
      } else if (nextStatus === 'approval_pending') {
        pendingApprovalsCount += 1;
        approvalPendingCount += 1;

        if (this.onSendApprovalCard) {
          const updatedCandidate = this.repo.getByVacancyId(detail.vacancyId);
          if (updatedCandidate) {
            try {
              await this.onSendApprovalCard(updatedCandidate);
            } catch (err) {
              logger.error(
                `Failed sending Telegram approval card for ${detail.vacancyId}`,
                err
              );
            }
          }
        }
      }
    }

    return {
      data: {
        processedCount,
        cacheHitsCount,
        detailsFetchedCount,
        llmEvaluatedCount,
        queuedCount,
        approvalPendingCount,
        rejectedCount,
        expiredCount,
        blocked: false,
        error: lastError,
      },
      error: null,
    };
  }

  public async runDispatchCycle(): Promise<SafeResult<SniperDispatchSummary>> {
    if (
      this.configStore.get('AUTO_APPLY_ENABLED').data !== 'true' ||
      this.configStore.get('HH_IS_LOGGED_IN').data !== 'true'
    ) {
      return {
        data: {
          attempted: false,
          applied: false,
          dryRun: false,
          deferredReason: 'disabled_or_logged_out',
        },
        error: null,
      };
    }

    const cfg = this.readSniperConfig();
    const nowMs = this.nowFn();
    const nowIso = new Date(nowMs).toISOString();

    this.repo.expireStaleCandidates(cfg.maxAgeHours, nowMs);

    const candidate = this.repo.nextQueuedCandidate(cfg.maxAgeHours, nowMs);
    if (!candidate) {
      return {
        data: {
          attempted: false,
          applied: false,
          dryRun: false,
          deferredReason: 'queue_empty',
        },
        error: null,
      };
    }

    if (this.findAppliedVacancyIds([candidate.vacancyId]).has(candidate.vacancyId)) {
      this.repo.markStatus(
        candidate.vacancyId,
        'applied',
        'already_applied',
        undefined,
        nowIso
      );
      return {
        data: {
          attempted: false,
          applied: false,
          dryRun: false,
          vacancyId: candidate.vacancyId,
          deferredReason: 'already_applied',
        },
        error: null,
      };
    }

    if (this.configStore.isCompanyBlacklisted(candidate.companyName).data === true) {
      this.repo.markStatus(
        candidate.vacancyId,
        'rejected',
        'blacklisted',
        undefined,
        nowIso
      );
      return {
        data: {
          attempted: false,
          applied: false,
          dryRun: false,
          vacancyId: candidate.vacancyId,
          deferredReason: 'blacklisted',
        },
        error: null,
      };
    }

    if (cfg.dryRun) {
      logger.info(
        `(DRY-RUN) Would apply to "${candidate.name}" (final=${candidate.finalScore ?? 0})`
      );
      return {
        data: {
          attempted: false,
          applied: false,
          dryRun: true,
          vacancyId: candidate.vacancyId,
        },
        error: null,
      };
    }

    const decision = this.governor.canRun('apply');
    if (!decision.allowed) {
      return {
        data: {
          attempted: false,
          applied: false,
          dryRun: false,
          vacancyId: candidate.vacancyId,
          deferredReason: decision.reason,
          retryAfterMs: decision.retryAfterMs,
        },
        error: null,
      };
    }

    return this.dispatchCandidate(candidate);
  }

  public async applyCandidateNow(
    vacancyId: string
  ): Promise<SafeResult<SniperDispatchSummary>> {
    if (this.configStore.get('HH_IS_LOGGED_IN').data !== 'true') {
      return {
        data: {
          attempted: false,
          applied: false,
          dryRun: false,
          vacancyId,
          deferredReason: 'disabled_or_logged_out',
        },
        error: 'HH_SESSION_NOT_LOGGED_IN',
      };
    }

    const candidate = this.repo.getByVacancyId(vacancyId);
    if (!candidate) {
      return { data: null, error: 'Candidate not found' };
    }
    if (candidate.status === 'applied' || candidate.status === 'expired') {
      return {
        data: null,
        error: `Candidate ${vacancyId} is already ${candidate.status}`,
      };
    }

    const nowIso = new Date(this.nowFn()).toISOString();
    if (this.findAppliedVacancyIds([vacancyId]).has(vacancyId)) {
      this.repo.markStatus(vacancyId, 'applied', 'already_applied', undefined, nowIso);
      return {
        data: {
          attempted: false,
          applied: false,
          dryRun: false,
          vacancyId,
          deferredReason: 'already_applied',
        },
        error: null,
      };
    }

    const decision = this.governor.canRun('apply');
    if (!decision.allowed) {
      return {
        data: {
          attempted: false,
          applied: false,
          dryRun: false,
          vacancyId,
          deferredReason: decision.reason,
          retryAfterMs: decision.retryAfterMs,
        },
        error: null,
      };
    }

    return this.dispatchCandidate(candidate);
  }

  public async approveCandidate(vacancyId: string): Promise<SafeResult<boolean>> {
    const candidate = this.repo.getByVacancyId(vacancyId);
    if (!candidate) {
      return { data: null, error: 'Candidate not found' };
    }
    if (candidate.status !== 'approval_pending' && candidate.status !== 'scored') {
      return {
        data: null,
        error: `Cannot approve candidate in status "${candidate.status}"`,
      };
    }

    this.repo.markStatus(
      vacancyId,
      'queued',
      'user_approved',
      undefined,
      new Date(this.nowFn()).toISOString()
    );
    return { data: true, error: null };
  }

  public async rejectCandidate(
    vacancyId: string,
    reason: RejectReason | string = 'user_skipped'
  ): Promise<SafeResult<boolean>> {
    const candidate = this.repo.getByVacancyId(vacancyId);
    if (!candidate) {
      return { data: null, error: 'Candidate not found' };
    }

    this.repo.markStatus(
      vacancyId,
      'rejected',
      reason,
      undefined,
      new Date(this.nowFn()).toISOString()
    );
    return { data: true, error: null };
  }

  public async blacklistAndRejectCompany(
    vacancyId: string
  ): Promise<SafeResult<number>> {
    const candidate = this.repo.getByVacancyId(vacancyId);
    if (!candidate) {
      return { data: null, error: 'Candidate not found' };
    }

    const blacklistRes = this.configStore.addBlacklistedCompany(
      candidate.companyName
    );
    if (blacklistRes.error) {
      return { data: null, error: blacklistRes.error };
    }

    const rejectedCount = this.repo.markCompanyRejected(
      candidate.companyName,
      BLOCKLIST_ACTIVE_STATUSES,
      'blacklisted',
      new Date(this.nowFn()).toISOString()
    );

    return { data: rejectedCount, error: null };
  }

  public getStatusSummary(): SniperStatusSummary {
    const cfg = this.readSniperConfig();
    return {
      enabled: cfg.sniperMode,
      dryRun: cfg.dryRun,
      searchSource: cfg.searchSource,
      scraperCircuitState: this.scraperBridge.getCircuitState(),
      counts: this.repo.countByStatus(),
      topQueue: this.repo.getTopQueue(5),
      weeklyBuckets: this.repo.getWeeklyFeedbackByBucket(7, this.nowFn()),
      governor: this.governor.getStatus(),
    };
  }

  public getWeeklyReport(days = 7): SniperBucketStats[] {
    return this.repo.getWeeklyFeedbackByBucket(days, this.nowFn());
  }

  private async dispatchCandidate(
    candidate: VacancyCandidate
  ): Promise<SafeResult<SniperDispatchSummary>> {
    const profile = this.getActiveProfile();
    if (!profile) {
      return {
        data: {
          attempted: false,
          applied: false,
          dryRun: false,
          vacancyId: candidate.vacancyId,
          error: 'NO_USER_PROFILE',
        },
        error: 'NO_USER_PROFILE',
      };
    }

    const parsedFit = parseFitResultSafe(candidate.fitJson, candidate.fitScore);
    const matchedMustHaves = parsedFit?.matchedMustHaves;
    const fitReasoning = parsedFit?.reasoning ?? null;
    const vacancyDescription =
      candidate.description && candidate.description.trim().length >= 10
        ? candidate.description.trim()
        : `${candidate.name} — ${candidate.companyName}`;

    const coverRes = await this.llm.generateCoverLetter({
      resumeRawText: profile.resumeRawText,
      vacancyTitle: candidate.name,
      companyName: candidate.companyName,
      vacancyDescription,
      customPromptRules: profile.customPromptRules,
      matchedMustHaves,
    });

    if (coverRes.error || !coverRes.data) {
      const errMsg = coverRes.error ?? 'Failed to generate cover letter';
      logger.warn(
        `Cover letter generation failed for ${candidate.vacancyId}; keeping queued (${errMsg})`
      );
      return {
        data: {
          attempted: false,
          applied: false,
          dryRun: false,
          vacancyId: candidate.vacancyId,
          error: errMsg,
        },
        error: errMsg,
      };
    }

    const coverLetter = coverRes.data;
    const skipForeignVacancies =
      this.configStore.isSkipForeignVacanciesEnabled().data ?? true;

    const runRes = await this.governor.run('apply', () =>
      this.hhHybrid.applyToVacancy({
        vacancyId: candidate.vacancyId,
        vacancyUrl: candidate.url,
        resumeTitle: profile.hhResumeTitle,
        coverLetter,
        skipForeignVacancies,
        vacancyTitle: candidate.name,
        companyName: candidate.companyName,
      })
    );

    if (!runRes.executed) {
      return {
        data: {
          attempted: false,
          applied: false,
          dryRun: false,
          vacancyId: candidate.vacancyId,
          deferredReason: runRes.reason,
          retryAfterMs: runRes.retryAfterMs,
        },
        error: null,
      };
    }

    const applyRes = runRes.result;
    const nowIso = new Date(this.nowFn()).toISOString();
    const salaryText = formatCandidateSalaryText(candidate);
    const matchScore = candidate.finalScore ?? candidate.fitScore ?? null;

    if (applyRes.error === 'CAPTCHA_REQUIRED') {
      logger.warn(`CAPTCHA_REQUIRED during sniper apply for ${candidate.vacancyId}`);
      this.governor.recordCaptchaTriggered();
      try {
        await this.captchaService?.handleCaptchaDetected({
          detected: true,
          pageUrl: candidate.url,
        });
      } catch (err) {
        logger.error('Failed handling captcha detection callback', err);
      }
      return {
        data: {
          attempted: true,
          applied: false,
          dryRun: false,
          vacancyId: candidate.vacancyId,
          error: 'CAPTCHA_REQUIRED',
        },
        error: 'CAPTCHA_REQUIRED',
      };
    }

    if (applyRes.error === 'ALREADY_APPLIED') {
      this.repo.markStatus(
        candidate.vacancyId,
        'applied',
        'already_applied',
        undefined,
        nowIso
      );
      this.insertApplicationRecord({
        vacancyId: candidate.vacancyId,
        companyName: candidate.companyName,
        positionTitle: candidate.name,
        salaryText,
        vacancyUrl: candidate.url,
        coverLetter,
        status: 'response',
        matchScore,
        aiReasoning: fitReasoning,
        lastEmployerMessage: null,
        isNotified: true,
        appliedAt: nowIso,
        updatedAt: nowIso,
      });
      return {
        data: {
          attempted: true,
          applied: false,
          dryRun: false,
          vacancyId: candidate.vacancyId,
          deferredReason: 'already_applied',
        },
        error: null,
      };
    }

    if (applyRes.error === 'FOREIGN_VACANCY') {
      this.repo.markStatus(
        candidate.vacancyId,
        'rejected',
        'foreign_vacancy',
        undefined,
        nowIso
      );
      this.insertApplicationRecord({
        vacancyId: candidate.vacancyId,
        companyName: candidate.companyName,
        positionTitle: candidate.name,
        salaryText,
        vacancyUrl: candidate.url,
        coverLetter,
        status: 'skipped_user',
        matchScore,
        aiReasoning: fitReasoning,
        lastEmployerMessage: 'Вакансия/работодатель находится в другой стране',
        isNotified: true,
        appliedAt: nowIso,
        updatedAt: nowIso,
      });
      return {
        data: {
          attempted: true,
          applied: false,
          dryRun: false,
          vacancyId: candidate.vacancyId,
          deferredReason: 'foreign_vacancy',
        },
        error: null,
      };
    }

    if (applyRes.error === 'QUESTIONS_REQUIRED') {
      this.repo.markStatus(
        candidate.vacancyId,
        'approval_pending',
        'questions_required',
        undefined,
        nowIso
      );
      this.insertApplicationRecord({
        vacancyId: candidate.vacancyId,
        companyName: candidate.companyName,
        positionTitle: candidate.name,
        salaryText,
        vacancyUrl: candidate.url,
        coverLetter,
        status: 'pending_approval',
        matchScore,
        aiReasoning: fitReasoning,
        lastEmployerMessage: 'Требуется ручное прохождение теста',
        isNotified: true,
        appliedAt: nowIso,
        updatedAt: nowIso,
      });

      if (this.onNotifyAdmin) {
        try {
          await this.onNotifyAdmin(
            formatQuestionsEscalationHtml(
              candidate.name,
              candidate.url,
              candidate.companyName,
              coverLetter
            )
          );
        } catch (err) {
          logger.error('Failed notifying admin about QUESTIONS_REQUIRED', err);
        }
      }

      return {
        data: {
          attempted: true,
          applied: false,
          dryRun: false,
          vacancyId: candidate.vacancyId,
          deferredReason: 'questions_required',
        },
        error: null,
      };
    }

    if (applyRes.error || !applyRes.data) {
      const errMsg = applyRes.error ?? 'Failed to apply to vacancy';
      if (isTransientOrAuthApplyError(errMsg)) {
        logger.warn(
          `Transient/auth apply error for ${candidate.vacancyId}; keeping queued (${errMsg})`
        );
        if (candidate.status !== 'queued') {
          this.repo.markStatus(
            candidate.vacancyId,
            'queued',
            errMsg,
            undefined,
            nowIso
          );
        }
        return {
          data: {
            attempted: true,
            applied: false,
            dryRun: false,
            vacancyId: candidate.vacancyId,
            deferredReason: errMsg,
            error: errMsg,
          },
          error: errMsg,
        };
      }
      this.repo.markStatus(candidate.vacancyId, 'failed', errMsg, undefined, nowIso);
      return {
        data: {
          attempted: true,
          applied: false,
          dryRun: false,
          vacancyId: candidate.vacancyId,
          error: errMsg,
        },
        error: errMsg,
      };
    }

    this.repo.markStatus(candidate.vacancyId, 'applied', null, undefined, nowIso);
    this.insertApplicationRecord({
      vacancyId: candidate.vacancyId,
      companyName: candidate.companyName,
      positionTitle: candidate.name,
      salaryText,
      vacancyUrl: candidate.url,
      coverLetter,
      status: 'response',
      matchScore,
      aiReasoning: fitReasoning,
      lastEmployerMessage: null,
      isNotified: true,
      appliedAt: nowIso,
      updatedAt: nowIso,
    });

    if (this.onApplicationSent) {
      const govStatus = this.governor.getStatus();
      try {
        await this.onApplicationSent({
          vacancyId: candidate.vacancyId,
          companyName: candidate.companyName,
          positionTitle: candidate.name,
          salaryText,
          vacancyUrl: candidate.url,
          matchScore: matchScore ?? 0,
          todayCount: govStatus.todayApplied,
          dailyLimit: govStatus.effectiveDailyLimit,
        });
      } catch (err) {
        logger.error('onApplicationSent callback failed', err);
      }
    }

    return {
      data: {
        attempted: true,
        applied: true,
        dryRun: false,
        vacancyId: candidate.vacancyId,
      },
      error: null,
    };
  }

  private insertApplicationRecord(
    values: typeof applicationRecords.$inferInsert
  ): void {
    this.db
      .insert(applicationRecords)
      .values(values)
      .onConflictDoNothing({ target: applicationRecords.vacancyId })
      .run();
  }

  private getActiveProfile(): UserProfile | null {
    return this.db.select().from(userProfiles).limit(1).get() ?? null;
  }

  private findAppliedVacancyIds(vacancyIds: ReadonlyArray<string>): Set<string> {
    if (this.repo.findAppliedVacancyIds) {
      return this.repo.findAppliedVacancyIds(vacancyIds);
    }

    const result = new Set<string>();
    for (const id of vacancyIds) {
      const trimmed = id.trim();
      if (!trimmed) {
        continue;
      }
      const row = this.db
        .select({ vacancyId: applicationRecords.vacancyId })
        .from(applicationRecords)
        .where(eq(applicationRecords.vacancyId, trimmed))
        .limit(1)
        .get();
      if (row) {
        result.add(row.vacancyId);
      }
    }
    return result;
  }

  private readSniperConfig(): SniperSettingsSnapshot {
    const snapshot = this.configStore.getSniperConfig?.();
    if (snapshot && snapshot.error === null && snapshot.data) {
      return snapshot.data;
    }

    const sniperMode =
      this.configStore.isSniperModeEnabled?.().data ??
      (this.configStore.get('SNIPER_MODE').data !== 'false');
    const dryRun =
      this.configStore.isSniperDryRunEnabled?.().data ??
      (this.configStore.get('SNIPER_DRY_RUN').data === 'true');
    const searchSourceRaw =
      this.configStore.getSearchSource?.().data ??
      this.configStore.get('SEARCH_SOURCE').data;
    const searchSource: SearchSource =
      searchSourceRaw === 'browser' ? 'browser' : 'scrapling';

    const dailyLimit = this.configStore.getDailyLimit().data ?? 20;
    const minMatchScore = this.configStore.getMinMatchScore().data ?? 70;
    const hourlyLimit = parseIntSetting(
      this.configStore.get('SNIPER_HOURLY_LIMIT').data,
      1,
      20,
      3
    );
    const autoThreshold = parseIntSetting(
      this.configStore.get('SNIPER_AUTO_THRESHOLD').data,
      0,
      100,
      85
    );
    const maxResponses = parseIntSetting(
      this.configStore.get('SNIPER_MAX_RESPONSES').data,
      10,
      10_000,
      800
    );
    const maxAgeHours = parseIntSetting(
      this.configStore.get('SNIPER_MAX_AGE_HOURS').data,
      1,
      720,
      120
    );
    const expRaw = (this.configStore.get('SNIPER_EXPERIENCE').data ?? '').trim();
    const experience: SniperExperience =
      expRaw === 'noExperience' ||
      expRaw === 'between1And3' ||
      expRaw === 'between3And6' ||
      expRaw === 'moreThan6'
        ? expRaw
        : '';
    const minSalRaw = (this.configStore.get('SNIPER_MIN_SALARY').data ?? '').trim();
    const minSalary =
      minSalRaw.length > 0
        ? parseIntSetting(minSalRaw, 1, Number.MAX_SAFE_INTEGER, 0) || null
        : null;

    return {
      sniperMode,
      dryRun,
      searchSource,
      dailyLimit,
      hourlyLimit,
      workHours: (this.configStore.get('SNIPER_WORK_HOURS').data ?? '10-19').trim() || '10-19',
      workDays: (this.configStore.get('SNIPER_WORK_DAYS').data ?? '1-5').trim() || '1-5',
      timezone: (this.configStore.get('SNIPER_TZ').data ?? 'Europe/Moscow').trim() || 'Europe/Moscow',
      autoThreshold,
      minMatchScore,
      maxResponses,
      maxAgeHours,
      experience,
      minSalary,
      scraperPython: (this.configStore.get('SCRAPER_PYTHON').data ?? '').trim(),
    };
  }
}
