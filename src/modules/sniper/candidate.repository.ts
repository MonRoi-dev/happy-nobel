import { and, asc, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import type { AppDatabase } from '../../db/index.ts';
import {
  CANDIDATE_STATUSES,
  applicationRecords,
  searchFilters,
  vacancyCandidates,
  type CandidateStatus,
  type SearchFilter,
  type VacancyCandidate,
} from '../../db/schema.ts';
import { ageHours } from './chance-scorer.ts';
import type {
  ICandidateRepository,
  ScoreBucketLabel,
  ScrapedSerpItem,
  SniperBucketStats,
} from './sniper.types.ts';

const EXPIRABLE_ON_CLOSE_STATUSES = new Set<string>([
  'new',
  'shortlisted',
  'scored',
  'queued',
  'approval_pending',
]);

const STALE_EXPIRABLE_STATUSES: CandidateStatus[] = [
  'new',
  'shortlisted',
  'scored',
  'approval_pending',
  'queued',
];

const FEEDBACK_APPLICATION_STATUSES = [
  'response',
  'invitation',
  'discard',
  'viewed',
] as const;

const BUCKET_ORDER: ReadonlyArray<ScoreBucketLabel> = [
  '90-100',
  '80-89',
  '70-79',
  '<70',
];

function scoreToBucket(score: number): ScoreBucketLabel {
  if (score >= 90) {
    return '90-100';
  }
  if (score >= 80) {
    return '80-89';
  }
  if (score >= 70) {
    return '70-79';
  }
  return '<70';
}

function parseTimestampSafe(iso: string): number {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? 0 : ms;
}

export class CandidateRepository implements ICandidateRepository {
  private readonly db: AppDatabase;

  constructor(db: AppDatabase) {
    this.db = db;
  }

  public getActiveFilters(): SearchFilter[] {
    return this.db
      .select()
      .from(searchFilters)
      .where(eq(searchFilters.isActive, true))
      .orderBy(asc(searchFilters.id))
      .all();
  }

  public upsertFromSerp(
    items: ReadonlyArray<ScrapedSerpItem>,
    searchKey: string,
    nowIso = new Date().toISOString()
  ): { inserted: number; updated: number } {
    if (items.length === 0) {
      return { inserted: 0, updated: 0 };
    }

    return this.db.transaction((tx) => {
      const uniqueIds = Array.from(new Set(items.map((item) => item.vacancyId)));
      const existingById = new Map<
        string,
        {
          status: string;
          responsesCount: number | null;
          recruiterOnline: boolean | null;
          salaryFrom: number | null;
          salaryTo: number | null;
          currency: string | null;
          gross: boolean | null;
          employerRating: string | null;
          accredited: boolean;
          areaId: string | null;
          workFormatsJson: string | null;
        }
      >();

      for (let i = 0; i < uniqueIds.length; i += 500) {
        const chunk = uniqueIds.slice(i, i + 500);
        const rows = tx
          .select({
            vacancyId: vacancyCandidates.vacancyId,
            status: vacancyCandidates.status,
            responsesCount: vacancyCandidates.responsesCount,
            recruiterOnline: vacancyCandidates.recruiterOnline,
            salaryFrom: vacancyCandidates.salaryFrom,
            salaryTo: vacancyCandidates.salaryTo,
            currency: vacancyCandidates.currency,
            gross: vacancyCandidates.gross,
            employerRating: vacancyCandidates.employerRating,
            accredited: vacancyCandidates.accredited,
            areaId: vacancyCandidates.areaId,
            workFormatsJson: vacancyCandidates.workFormatsJson,
          })
          .from(vacancyCandidates)
          .where(inArray(vacancyCandidates.vacancyId, chunk))
          .all();

        for (const row of rows) {
          existingById.set(row.vacancyId, row);
        }
      }

      let inserted = 0;
      let updated = 0;

      for (const item of items) {
        const existing = existingById.get(item.vacancyId);
        const workFormatsJson = JSON.stringify(item.workFormats ?? []);
        const salaryFrom =
          item.salaryFrom != null ? Math.trunc(item.salaryFrom) : null;
        const salaryTo =
          item.salaryTo != null ? Math.trunc(item.salaryTo) : null;

        if (existing === undefined) {
          tx.insert(vacancyCandidates)
            .values({
              vacancyId: item.vacancyId,
              searchKey,
              name: item.name,
              companyName: item.companyName,
              companyId: item.companyId ?? null,
              url: item.url,
              salaryFrom,
              salaryTo,
              currency: item.currency ?? null,
              gross: item.gross ?? null,
              experience: item.experience ?? null,
              workFormatsJson,
              areaId: item.areaId ?? null,
              publishedAt: item.publishedAt,
              responsesCount: item.responsesCount ?? null,
              recruiterOnline: item.recruiterOnline ?? null,
              hasTest: Boolean(item.hasTest),
              letterRequired: Boolean(item.letterRequired),
              employerRating: item.employerRating ?? null,
              accredited: Boolean(item.accredited),
              status: 'new',
              statusReason: null,
              firstSeenAt: nowIso,
              updatedAt: nowIso,
            })
            .run();

          existingById.set(item.vacancyId, {
            status: 'new',
            responsesCount: item.responsesCount ?? null,
            recruiterOnline: item.recruiterOnline ?? null,
            salaryFrom,
            salaryTo,
            currency: item.currency ?? null,
            gross: item.gross ?? null,
            employerRating: item.employerRating ?? null,
            accredited: Boolean(item.accredited),
            areaId: item.areaId ?? null,
            workFormatsJson,
          });
          inserted += 1;
          continue;
        }

        const shouldExpireClosed =
          item.closed && EXPIRABLE_ON_CLOSE_STATUSES.has(existing.status);

        const nextResponsesCount =
          item.responsesCount ?? existing.responsesCount;
        const nextRecruiterOnline =
          item.recruiterOnline ?? existing.recruiterOnline;
        const nextSalaryFrom = salaryFrom ?? existing.salaryFrom;
        const nextSalaryTo = salaryTo ?? existing.salaryTo;
        const nextCurrency = item.currency ?? existing.currency;
        const nextGross = item.gross ?? existing.gross;
        const nextEmployerRating =
          item.employerRating ?? existing.employerRating;
        const nextAreaId = item.areaId ?? existing.areaId;
        const nextAccredited = Boolean(item.accredited) || existing.accredited;
        const hasIncomingWorkFormats =
          Array.isArray(item.workFormats) && item.workFormats.length > 0;
        const nextWorkFormatsJson = hasIncomingWorkFormats
          ? workFormatsJson
          : existing.workFormatsJson && existing.workFormatsJson !== '[]'
            ? existing.workFormatsJson
            : workFormatsJson;

        const updatePayload: Partial<typeof vacancyCandidates.$inferInsert> = {
          responsesCount: nextResponsesCount,
          recruiterOnline: nextRecruiterOnline,
          salaryFrom: nextSalaryFrom,
          salaryTo: nextSalaryTo,
          currency: nextCurrency,
          gross: nextGross,
          employerRating: nextEmployerRating,
          accredited: nextAccredited,
          areaId: nextAreaId,
          workFormatsJson: nextWorkFormatsJson,
          updatedAt: nowIso,
        };

        let nextStatus = existing.status;
        if (shouldExpireClosed) {
          updatePayload.status = 'expired';
          updatePayload.statusReason = 'closed';
          nextStatus = 'expired';
        }

        tx.update(vacancyCandidates)
          .set(updatePayload)
          .where(eq(vacancyCandidates.vacancyId, item.vacancyId))
          .run();

        existingById.set(item.vacancyId, {
          status: nextStatus,
          responsesCount: nextResponsesCount,
          recruiterOnline: nextRecruiterOnline,
          salaryFrom: nextSalaryFrom,
          salaryTo: nextSalaryTo,
          currency: nextCurrency,
          gross: nextGross,
          employerRating: nextEmployerRating,
          accredited: nextAccredited,
          areaId: nextAreaId,
          workFormatsJson: nextWorkFormatsJson,
        });

        updated += 1;
      }

      return { inserted, updated };
    });
  }

  public getNewCandidates(limit = 200): VacancyCandidate[] {
    const safeLimit = Math.max(1, Math.trunc(limit));
    return this.db
      .select()
      .from(vacancyCandidates)
      .where(eq(vacancyCandidates.status, 'new'))
      .orderBy(desc(vacancyCandidates.publishedAt))
      .limit(safeLimit)
      .all();
  }

  public getShortlistCandidates(limit = 12): VacancyCandidate[] {
    const safeLimit = Math.max(1, Math.trunc(limit));
    return this.db
      .select()
      .from(vacancyCandidates)
      .where(eq(vacancyCandidates.status, 'shortlisted'))
      .orderBy(
        desc(vacancyCandidates.chanceScore),
        desc(vacancyCandidates.publishedAt)
      )
      .limit(safeLimit)
      .all();
  }

  public findCachedFit(
    descriptionHash: string,
    profileFingerprint: string
  ): { fitScore: number; fitJson: string } | null {
    const row = this.db
      .select({
        fitScore: vacancyCandidates.fitScore,
        fitJson: vacancyCandidates.fitJson,
      })
      .from(vacancyCandidates)
      .where(
        and(
          eq(vacancyCandidates.descriptionHash, descriptionHash),
          eq(vacancyCandidates.profileFingerprint, profileFingerprint),
          isNotNull(vacancyCandidates.fitScore),
          isNotNull(vacancyCandidates.fitJson)
        )
      )
      .limit(1)
      .get();

    if (!row || row.fitScore === null || row.fitJson === null || row.fitJson.trim().length === 0) {
      return null;
    }

    return {
      fitScore: row.fitScore,
      fitJson: row.fitJson,
    };
  }

  public updateChanceOutcome(
    vacancyId: string,
    outcome: {
      chanceScore: number;
      status: CandidateStatus;
      statusReason?: string | null;
    },
    nowIso = new Date().toISOString()
  ): void {
    this.db
      .update(vacancyCandidates)
      .set({
        chanceScore: Math.round(outcome.chanceScore),
        status: outcome.status,
        statusReason: outcome.statusReason ?? null,
        updatedAt: nowIso,
      })
      .where(eq(vacancyCandidates.vacancyId, vacancyId))
      .run();
  }

  public saveScoredResult(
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
    nowIso = new Date().toISOString()
  ): void {
    this.db
      .update(vacancyCandidates)
      .set({
        description: data.description,
        descriptionHash: data.descriptionHash,
        keySkillsJson: data.keySkillsJson,
        fitScore: Math.round(data.fitScore),
        finalScore: Math.round(data.finalScore),
        fitJson: data.fitJson,
        profileFingerprint: data.profileFingerprint,
        status: data.status,
        statusReason: data.statusReason ?? null,
        updatedAt: nowIso,
      })
      .where(eq(vacancyCandidates.vacancyId, vacancyId))
      .run();
  }

  public markStatus(
    vacancyId: string,
    status: CandidateStatus,
    statusReason?: string | null,
    telegramMessageId?: number | null,
    nowIso = new Date().toISOString()
  ): void {
    const updatePayload: Partial<typeof vacancyCandidates.$inferInsert> = {
      status,
      statusReason: statusReason ?? null,
      updatedAt: nowIso,
    };

    if (telegramMessageId !== undefined) {
      updatePayload.telegramMessageId = telegramMessageId;
    }

    this.db
      .update(vacancyCandidates)
      .set(updatePayload)
      .where(eq(vacancyCandidates.vacancyId, vacancyId))
      .run();
  }

  public markCompanyRejected(
    companyName: string,
    statuses: ReadonlyArray<CandidateStatus>,
    reason: string,
    nowIso = new Date().toISOString()
  ): number {
    const normalizedTarget = companyName.trim().toLowerCase();
    if (!normalizedTarget || statuses.length === 0) {
      return 0;
    }

    const candidates = this.db
      .select({
        vacancyId: vacancyCandidates.vacancyId,
        companyName: vacancyCandidates.companyName,
      })
      .from(vacancyCandidates)
      .where(inArray(vacancyCandidates.status, [...statuses]))
      .all();

    const matchingIds = candidates
      .filter((row) => row.companyName.trim().toLowerCase() === normalizedTarget)
      .map((row) => row.vacancyId);

    if (matchingIds.length === 0) {
      return 0;
    }

    for (let i = 0; i < matchingIds.length; i += 500) {
      const chunk = matchingIds.slice(i, i + 500);
      this.db
        .update(vacancyCandidates)
        .set({
          status: 'rejected',
          statusReason: reason,
          updatedAt: nowIso,
        })
        .where(inArray(vacancyCandidates.vacancyId, chunk))
        .run();
    }

    return matchingIds.length;
  }

  public getByVacancyId(vacancyId: string): VacancyCandidate | null {
    return (
      this.db
        .select()
        .from(vacancyCandidates)
        .where(eq(vacancyCandidates.vacancyId, vacancyId))
        .limit(1)
        .get() ?? null
    );
  }

  public nextQueuedCandidate(
    maxAgeHours: number,
    nowMs = Date.now()
  ): VacancyCandidate | null {
    const queued = this.db
      .select()
      .from(vacancyCandidates)
      .where(eq(vacancyCandidates.status, 'queued'))
      .orderBy(
        desc(vacancyCandidates.finalScore),
        desc(vacancyCandidates.publishedAt)
      )
      .all();

    const fresh = queued.filter(
      (row) => ageHours(row.publishedAt, nowMs) <= maxAgeHours
    );

    if (fresh.length === 0) {
      return null;
    }

    fresh.sort((a, b) => {
      const scoreDiff = (b.finalScore ?? -1) - (a.finalScore ?? -1);
      if (scoreDiff !== 0) {
        return scoreDiff;
      }
      return parseTimestampSafe(b.publishedAt) - parseTimestampSafe(a.publishedAt);
    });

    return fresh[0] ?? null;
  }

  public expireStaleCandidates(
    maxAgeHours: number,
    nowMs = Date.now()
  ): number {
    const rows = this.db
      .select({
        vacancyId: vacancyCandidates.vacancyId,
        publishedAt: vacancyCandidates.publishedAt,
      })
      .from(vacancyCandidates)
      .where(inArray(vacancyCandidates.status, STALE_EXPIRABLE_STATUSES))
      .all();

    const staleIds = rows
      .filter((row) => ageHours(row.publishedAt, nowMs) > maxAgeHours)
      .map((row) => row.vacancyId);

    if (staleIds.length === 0) {
      return 0;
    }

    const nowIso = new Date(nowMs).toISOString();
    for (let i = 0; i < staleIds.length; i += 500) {
      const chunk = staleIds.slice(i, i + 500);
      this.db
        .update(vacancyCandidates)
        .set({
          status: 'expired',
          statusReason: 'stale',
          updatedAt: nowIso,
        })
        .where(inArray(vacancyCandidates.vacancyId, chunk))
        .run();
    }

    return staleIds.length;
  }

  public countByStatus(): Record<CandidateStatus, number> {
    const counts = Object.fromEntries(
      CANDIDATE_STATUSES.map((status) => [status, 0])
    ) as Record<CandidateStatus, number>;

    const rows = this.db
      .select({
        status: vacancyCandidates.status,
        cnt: sql<number>`count(*)`,
      })
      .from(vacancyCandidates)
      .groupBy(vacancyCandidates.status)
      .all();

    for (const row of rows) {
      if (row.status in counts) {
        counts[row.status as CandidateStatus] = Number(row.cnt);
      }
    }

    return counts;
  }

  public getTopQueue(limit = 5): VacancyCandidate[] {
    const safeLimit = Math.max(1, Math.trunc(limit));
    return this.db
      .select()
      .from(vacancyCandidates)
      .where(eq(vacancyCandidates.status, 'queued'))
      .orderBy(
        desc(vacancyCandidates.finalScore),
        desc(vacancyCandidates.publishedAt)
      )
      .limit(safeLimit)
      .all();
  }

  public getWeeklyFeedbackByBucket(
    days = 7,
    nowMs = Date.now()
  ): SniperBucketStats[] {
    const safeDays = Math.max(1, days);
    const cutoffMs = nowMs - safeDays * 24 * 60 * 60 * 1000;

    const buckets = new Map<
      ScoreBucketLabel,
      {
        appliedCount: number;
        viewedCount: number;
        invitationCount: number;
        discardCount: number;
      }
    >();

    for (const label of BUCKET_ORDER) {
      buckets.set(label, {
        appliedCount: 0,
        viewedCount: 0,
        invitationCount: 0,
        discardCount: 0,
      });
    }

    const joinedRows = this.db
      .select({
        appStatus: applicationRecords.status,
        appliedAt: applicationRecords.appliedAt,
        matchScore: applicationRecords.matchScore,
        finalScore: vacancyCandidates.finalScore,
        fitScore: vacancyCandidates.fitScore,
      })
      .from(applicationRecords)
      .innerJoin(
        vacancyCandidates,
        eq(applicationRecords.vacancyId, vacancyCandidates.vacancyId)
      )
      .where(inArray(applicationRecords.status, [...FEEDBACK_APPLICATION_STATUSES]))
      .all();

    for (const row of joinedRows) {
      const appliedMs = Date.parse(row.appliedAt);
      if (Number.isNaN(appliedMs) || appliedMs < cutoffMs) {
        continue;
      }

      const effectiveScore = row.finalScore ?? row.fitScore ?? row.matchScore ?? 0;
      const bucketLabel = scoreToBucket(effectiveScore);
      const stats = buckets.get(bucketLabel)!;

      stats.appliedCount += 1;
      if (row.appStatus === 'viewed') {
        stats.viewedCount += 1;
      } else if (row.appStatus === 'invitation') {
        stats.invitationCount += 1;
      } else if (row.appStatus === 'discard') {
        stats.discardCount += 1;
      }
    }

    return BUCKET_ORDER.map((bucket) => {
      const stats = buckets.get(bucket)!;
      return {
        bucket,
        appliedCount: stats.appliedCount,
        viewedCount: stats.viewedCount,
        invitationCount: stats.invitationCount,
        discardCount: stats.discardCount,
      };
    });
  }

  public findAppliedVacancyIds(vacancyIds: ReadonlyArray<string>): Set<string> {
    const result = new Set<string>();
    const uniqueIds = Array.from(
      new Set(vacancyIds.map((id) => id.trim()).filter((id) => id.length > 0))
    );
    if (uniqueIds.length === 0) {
      return result;
    }

    for (let i = 0; i < uniqueIds.length; i += 500) {
      const chunk = uniqueIds.slice(i, i + 500);
      const rows = this.db
        .select({ vacancyId: applicationRecords.vacancyId })
        .from(applicationRecords)
        .where(inArray(applicationRecords.vacancyId, chunk))
        .all();

      for (const row of rows) {
        result.add(row.vacancyId);
      }
    }

    return result;
  }
}
