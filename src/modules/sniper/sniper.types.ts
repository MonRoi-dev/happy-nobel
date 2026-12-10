import { z } from 'zod';
import type { CandidateStatus, SearchFilter, VacancyCandidate } from '../../db/schema.ts';
import type { CircuitBreakerState } from '../../utils/circuit-breaker.util.ts';
import type { SafeResult, SearchSource, SniperExperience } from '../config-store/config-store.service.ts';

export const ScrapedSerpItemSchema = z.object({
  vacancyId: z.string().trim().min(1),
  name: z.string().trim().min(1),
  companyId: z.string().nullable().optional().default(null),
  companyName: z.string().default('Работодатель не указан'),
  employerRating: z.string().nullable().optional().default(null),
  accredited: z.boolean().default(false),
  trusted: z.boolean().default(false),
  salaryFrom: z.number().nullable().optional().default(null),
  salaryTo: z.number().nullable().optional().default(null),
  currency: z.string().nullable().optional().default(null),
  gross: z.boolean().nullable().optional().default(null),
  experience: z.string().nullable().optional().default(null),
  workFormats: z.array(z.string()).default([]),
  areaId: z.string().nullable().optional().default(null),
  areaName: z.string().nullable().optional().default(null),
  publishedAt: z
    .string()
    .trim()
    .min(1)
    .default(() => new Date().toISOString()),
  responsesCount: z.number().int().nonnegative().nullable().optional().default(null),
  recruiterOnline: z.boolean().nullable().optional().default(null),
  hasTest: z.boolean().default(false),
  letterRequired: z.boolean().default(false),
  closed: z.boolean().default(false),
  url: z.string().url(),
});

export type ScrapedSerpItem = z.infer<typeof ScrapedSerpItemSchema>;

export const ScrapedVacancyDetailsSchema = z.object({
  vacancyId: z.string().trim().min(1),
  name: z.string().trim().min(1),
  companyName: z.string().default('Работодатель не указан'),
  salaryText: z.string().default('Не указана'),
  descriptionHtml: z.string().default(''),
  descriptionText: z.string().default(''),
  keySkills: z.array(z.string()).default([]),
  archived: z.boolean().default(false),
  hasTest: z.boolean().default(false),
  letterRequired: z.boolean().default(false),
  responsesCount: z.number().int().nonnegative().nullable().optional().default(null),
  url: z.string().url(),
});

export type ScrapedVacancyDetails = z.infer<typeof ScrapedVacancyDetailsSchema>;

export const PREFILTER_REJECT_REASONS = [
  'closed',
  'stale',
  'overcrowded',
  'grade_mismatch',
  'salary_low',
  'excluded_word',
  'blacklisted',
] as const;

export type PrefilterRejectReason = (typeof PREFILTER_REJECT_REASONS)[number];

export type RejectReason =
  | PrefilterRejectReason
  | 'archived'
  | 'already_applied'
  | 'low_fit'
  | 'low_score'
  | 'test_required'
  | 'user_skipped';

export interface SniperProfileConfig {
  readonly experience?: SniperExperience | string | null;
  readonly minSalary?: number | null;
  readonly maxResponses: number;
  readonly maxAgeHours: number;
  readonly minMatchScore: number;
  readonly autoThreshold: number;
  readonly excludedWords?: string | null;
  readonly isCompanyBlacklisted?: (companyName: string) => boolean;
}

export interface SniperDiscoverySummary {
  readonly filtersChecked: number;
  readonly fetchedCount: number;
  readonly insertedCount: number;
  readonly updatedCount: number;
  readonly expiredCount: number;
  readonly prefilteredRejectedCount: number;
  readonly shortlistedCount: number;
  readonly blocked: boolean;
  readonly error?: string | null;
}

export interface SniperScoringSummary {
  readonly processedCount: number;
  readonly cacheHitsCount: number;
  readonly detailsFetchedCount: number;
  readonly llmEvaluatedCount: number;
  readonly queuedCount: number;
  readonly approvalPendingCount: number;
  readonly rejectedCount: number;
  readonly expiredCount: number;
  readonly blocked: boolean;
  readonly error?: string | null;
}

export interface SniperDispatchSummary {
  readonly attempted: boolean;
  readonly applied: boolean;
  readonly dryRun: boolean;
  readonly vacancyId?: string | null;
  readonly deferredReason?: string | null;
  readonly retryAfterMs?: number;
  readonly error?: string | null;
}

export type ScoreBucketLabel = '90-100' | '80-89' | '70-79' | '<70';

export interface SniperBucketStats {
  readonly bucket: ScoreBucketLabel;
  readonly appliedCount: number;
  readonly viewedCount: number;
  readonly invitationCount: number;
  readonly discardCount: number;
}

export interface SniperGovernorSnapshot {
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
  readonly activeAction: string | null;
}

export interface SniperStatusSummary {
  readonly enabled: boolean;
  readonly dryRun: boolean;
  readonly searchSource: SearchSource;
  readonly scraperCircuitState: CircuitBreakerState;
  readonly counts: Record<CandidateStatus, number>;
  readonly topQueue: ReadonlyArray<VacancyCandidate>;
  readonly weeklyBuckets: ReadonlyArray<SniperBucketStats>;
  readonly governor: SniperGovernorSnapshot | null;
}

export interface ScraperSearchOptions {
  readonly pages?: number;
  readonly periodDays?: number;
}

export type ScraperSearchFilter = Pick<
  SearchFilter,
  'queryText' | 'excludedWords' | 'areaId' | 'schedule' | 'salaryFrom'
>;

export interface IScraperBridgeService {
  canExecute(): boolean;
  getCircuitState(): CircuitBreakerState;
  runSearch(
    filter: ScraperSearchFilter,
    opts?: ScraperSearchOptions
  ): Promise<SafeResult<ScrapedSerpItem[]>>;
  fetchDetails(
    vacancyIds: ReadonlyArray<string>
  ): Promise<SafeResult<ScrapedVacancyDetails[]>>;
}

export interface ICandidateRepository {
  getActiveFilters(): SearchFilter[];
  upsertFromSerp(
    items: ReadonlyArray<ScrapedSerpItem>,
    searchKey: string,
    nowIso?: string
  ): { inserted: number; updated: number };
  getNewCandidates(limit?: number): VacancyCandidate[];
  getShortlistCandidates(limit?: number): VacancyCandidate[];
  findCachedFit(
    descriptionHash: string,
    profileFingerprint: string
  ): { fitScore: number; fitJson: string } | null;
  updateChanceOutcome(
    vacancyId: string,
    outcome: { chanceScore: number; status: CandidateStatus; statusReason?: string | null },
    nowIso?: string
  ): void;
  saveScoredResult(
    vacancyId: string,
    data: {
      description: string;
      descriptionHash: string;
      keySkillsJson: string;
      fitScore: number;
      finalScore: number;
      fitJson: string;
      profileFingerprint: string;
      status: CandidateStatus;
      statusReason?: string | null;
    },
    nowIso?: string
  ): void;
  markStatus(
    vacancyId: string,
    status: CandidateStatus,
    statusReason?: string | null,
    telegramMessageId?: number | null,
    nowIso?: string
  ): void;
  markCompanyRejected(
    companyName: string,
    statuses: ReadonlyArray<CandidateStatus>,
    reason: string,
    nowIso?: string
  ): number;
  getByVacancyId(vacancyId: string): VacancyCandidate | null;
  nextQueuedCandidate(maxAgeHours: number, nowMs?: number): VacancyCandidate | null;
  expireStaleCandidates(maxAgeHours: number, nowMs?: number): number;
  countByStatus(): Record<CandidateStatus, number>;
  getTopQueue(limit?: number): VacancyCandidate[];
  getWeeklyFeedbackByBucket(days?: number, nowMs?: number): SniperBucketStats[];
  findAppliedVacancyIds?(vacancyIds: ReadonlyArray<string>): Set<string>;
}

export interface ISniperService {
  start?(): Promise<void>;
  stop?(): void;
  runDiscoveryCycle(): Promise<SafeResult<SniperDiscoverySummary>>;
  runScoringCycle(): Promise<SafeResult<SniperScoringSummary>>;
  runDispatchCycle(): Promise<SafeResult<SniperDispatchSummary>>;
  applyCandidateNow?(vacancyId: string): Promise<SafeResult<SniperDispatchSummary>>;
  approveCandidate(vacancyId: string): Promise<SafeResult<boolean>>;
  rejectCandidate(vacancyId: string, reason?: RejectReason | string): Promise<SafeResult<boolean>>;
  blacklistAndRejectCompany(vacancyId: string): Promise<SafeResult<number>>;
  getStatusSummary(): SniperStatusSummary;
  getWeeklyReport?(days?: number): SniperBucketStats[];
}
