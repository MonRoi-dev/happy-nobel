import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { eq } from 'drizzle-orm';
import { createDatabaseContext } from '../src/db/index.ts';
import {
  applicationRecords,
  searchFilters,
  userProfiles,
  type VacancyCandidate,
} from '../src/db/schema.ts';
import { ConfigStoreService } from '../src/modules/config-store/index.ts';
import type { IHhHybridService } from '../src/modules/hh-hybrid/index.ts';
import type {
  CoverLetterInput,
  ILlmService,
  VacancyFitInput,
} from '../src/modules/llm/index.ts';
import {
  AccountActionGovernor,
  CandidateRepository,
  SniperService,
  type IScraperBridgeService,
  type ScrapedSerpItem,
  type ScrapedVacancyDetails,
  type SniperApplicationSentPayload,
  type SniperCaptchaPort,
} from '../src/modules/sniper/index.ts';

function makeSerpItem(overrides: Partial<ScrapedSerpItem> = {}): ScrapedSerpItem {
  return {
    vacancyId: '1001',
    name: 'Senior Node.js Backend Engineer',
    companyId: 'c-1',
    companyName: 'TechAlpha',
    employerRating: '4.6',
    accredited: true,
    trusted: true,
    salaryFrom: 280_000,
    salaryTo: 350_000,
    currency: 'RUR',
    gross: false,
    experience: 'between3And6',
    workFormats: ['REMOTE'],
    areaId: '1',
    areaName: 'Москва',
    publishedAt: '2026-12-10T07:00:00.000Z', // 10:00 MSK (Thursday)
    responsesCount: 12,
    recruiterOnline: true,
    hasTest: false,
    letterRequired: false,
    closed: false,
    url: 'https://hh.ru/vacancy/1001',
    ...overrides,
  };
}

function makeDetails(
  overrides: Partial<ScrapedVacancyDetails> = {}
): ScrapedVacancyDetails {
  const id = overrides.vacancyId ?? '1001';
  return {
    vacancyId: id,
    name: overrides.name ?? 'Senior Node.js Backend Engineer',
    companyName: overrides.companyName ?? 'TechAlpha',
    salaryText: '280 000 - 350 000 RUR (на руки)',
    descriptionHtml: '<p>Node.js 22, TypeScript, PostgreSQL, Redis.</p>',
    descriptionText: 'Node.js 22, TypeScript, PostgreSQL, Redis.',
    keySkills: ['Node.js', 'TypeScript', 'PostgreSQL'],
    archived: false,
    hasTest: false,
    letterRequired: false,
    responsesCount: 12,
    url: `https://hh.ru/vacancy/${id}`,
    ...overrides,
  };
}

function createHarness(options?: {
  nowMs?: number;
  searchResultByQuery?: (queryText: string) => {
    data: ScrapedSerpItem[] | null;
    error: string | null;
  };
  detailsResult?: (ids: ReadonlyArray<string>) => {
    data: ScrapedVacancyDetails[] | null;
    error: string | null;
  };
  evaluateFitImpl?: (input: VacancyFitInput) => Promise<{
    data: {
      fitScore: number;
      mustHaveMissing: string[];
      matchedMustHaves: string[];
      seniorityFit: 'under' | 'match' | 'over';
      redFlags: string[];
      reasoning: string;
    } | null;
    error: string | null;
  }>;
  generateCoverLetterImpl?: (
    input: CoverLetterInput
  ) => Promise<{ data: string | null; error: string | null }>;
  applyToVacancyImpl?: (input: {
    vacancyId: string;
    coverLetter: string;
  }) => Promise<{ data: boolean | null; error: string | null }>;
  maxPendingApprovals?: number;
}) {
  // 2026-12-10 is Thursday; 08:30Z = 11:30 MSK (inside 10-19 workHours)
  let currentNowMs = options?.nowMs ?? Date.parse('2026-12-10T08:30:00.000Z');
  const ctx = createDatabaseContext(':memory:');
  const configStore = new ConfigStoreService(ctx.db);
  configStore.ensureDefaults();
  configStore.set('AUTO_APPLY_ENABLED', 'true');
  configStore.set('HH_IS_LOGGED_IN', 'true');
  configStore.set('SNIPER_EXPERIENCE', 'between3And6');
  configStore.set('SNIPER_MIN_SALARY', '200000');

  ctx.db
    .insert(userProfiles)
    .values({
      hhResumeTitle: 'Senior Backend Developer',
      resumeRawText:
        'Senior Node.js and TypeScript developer with 6 years of PostgreSQL and Redis experience.',
      customPromptRules: 'Предпочитаю удаленный формат.',
    })
    .run();

  const repo = new CandidateRepository(ctx.db);

  const searchCalls: string[] = [];
  const detailsCalls: Array<ReadonlyArray<string>> = [];
  const fitCalls: VacancyFitInput[] = [];
  const coverLetterCalls: CoverLetterInput[] = [];
  const applyCalls: Array<{ vacancyId: string; coverLetter: string }> = [];
  const approvalCards: VacancyCandidate[] = [];
  const sentPayloads: SniperApplicationSentPayload[] = [];
  const adminNotices: string[] = [];
  const captchaDetectedCalls: Array<{ detected: boolean; pageUrl: string }> = [];

  const scraperBridge: IScraperBridgeService = {
    canExecute: () => true,
    getCircuitState: () => 'CLOSED',
    runSearch: async (filter) => {
      searchCalls.push(filter.queryText);
      if (options?.searchResultByQuery) {
        return options.searchResultByQuery(filter.queryText);
      }
      return { data: [], error: null };
    },
    fetchDetails: async (ids) => {
      detailsCalls.push([...ids]);
      if (options?.detailsResult) {
        return options.detailsResult(ids);
      }
      return {
        data: ids.map((id) => makeDetails({ vacancyId: id })),
        error: null,
      };
    },
  };

  let awaitingCaptcha = false;
  const captchaService: SniperCaptchaPort = {
    isAwaitingCaptcha: () => awaitingCaptcha,
    handleCaptchaDetected: async (snap) => {
      awaitingCaptcha = true;
      captchaDetectedCalls.push(snap);
      return { data: true, error: null };
    },
  };

  const governor = new AccountActionGovernor({
    configStore,
    db: ctx.db,
    isAwaitingCaptcha: () => awaitingCaptcha,
    nowFn: () => currentNowMs,
    randomFn: () => 0,
    minGlobalGapMs: [0, 0],
    minApplyGapMs: [0, 0],
  });

  const llm = {
    checkHealth: async () => ({
      data: { model: 'gemma4:64k', baseUrl: 'http://127.0.0.1:11434' },
      error: null,
    }),
    evaluateFit: async (input: VacancyFitInput) => {
      fitCalls.push(input);
      if (options?.evaluateFitImpl) {
        return options.evaluateFitImpl(input);
      }
      return {
        data: {
          fitScore: 90,
          mustHaveMissing: [],
          matchedMustHaves: ['Node.js', 'TypeScript'],
          seniorityFit: 'match' as const,
          redFlags: [],
          reasoning: 'Strong backend match.',
        },
        error: null,
      };
    },
    generateCoverLetter: async (input: CoverLetterInput) => {
      coverLetterCalls.push(input);
      if (options?.generateCoverLetterImpl) {
        return options.generateCoverLetterImpl(input);
      }
      return {
        data: `Здравствуйте, команда ${input.companyName}! Откликаюсь на ${input.vacancyTitle}.`,
        error: null,
      };
    },
  } as unknown as ILlmService;

  const hhHybrid = {
    applyToVacancy: async (input: {
      vacancyId: string;
      coverLetter: string;
    }) => {
      applyCalls.push({
        vacancyId: input.vacancyId,
        coverLetter: input.coverLetter,
      });
      if (options?.applyToVacancyImpl) {
        return options.applyToVacancyImpl(input);
      }
      return { data: true, error: null };
    },
  } as unknown as IHhHybridService;

  const service = new SniperService({
    configStore,
    db: ctx.db,
    repo,
    scraperBridge,
    governor,
    llm,
    hhHybrid,
    captchaService,
    onSendApprovalCard: async (candidate) => {
      approvalCards.push(candidate);
      return { data: true, error: null };
    },
    onApplicationSent: async (payload) => {
      sentPayloads.push(payload);
    },
    onNotifyAdmin: async (html) => {
      adminNotices.push(html);
    },
    maxPendingApprovals: options?.maxPendingApprovals,
    nowFn: () => currentNowMs,
  });

  return {
    ctx,
    configStore,
    repo,
    governor,
    service,
    searchCalls,
    detailsCalls,
    fitCalls,
    coverLetterCalls,
    applyCalls,
    approvalCards,
    sentPayloads,
    adminNotices,
    captchaDetectedCalls,
    advanceMs: (ms: number) => {
      currentNowMs += ms;
    },
    setAwaitingCaptcha: (val: boolean) => {
      awaitingCaptcha = val;
    },
    close: () => ctx.close(),
  };
}

describe('SniperService end-to-end pipeline', () => {
  it('runs discovery -> scoring -> dispatch prioritized by finalScore DESC and preserves statuses on re-discovery', async () => {
    const h = createHarness({
      searchResultByQuery: () => ({
        data: [
          makeSerpItem({
            vacancyId: 'v-high',
            name: 'Lead Node.js Architect',
            companyName: 'Alpha Corp',
            responsesCount: 3,
            recruiterOnline: true,
          }),
          makeSerpItem({
            vacancyId: 'v-mid-queue',
            name: 'Backend TypeScript Developer',
            companyName: 'Beta Corp',
            responsesCount: 150,
            recruiterOnline: false,
          }),
          makeSerpItem({
            vacancyId: 'v-excluded',
            name: 'Junior Developer Node.js',
            companyName: 'Gamma Corp',
          }),
        ],
        error: null,
      }),
      detailsResult: (ids) => ({
        data: ids.map((id) =>
          makeDetails({
            vacancyId: id,
            name: id === 'v-high' ? 'Lead Node.js Architect' : 'Backend TypeScript Developer',
            companyName: id === 'v-high' ? 'Alpha Corp' : 'Beta Corp',
            descriptionText: `Unique role description for ${id} with Node.js and PostgreSQL`,
          })
        ),
        error: null,
      }),
      evaluateFitImpl: async (input) => ({
        data: {
          fitScore: input.companyName === 'Alpha Corp' ? 94 : 86,
          mustHaveMissing: [],
          matchedMustHaves: ['Node.js', 'PostgreSQL'],
          seniorityFit: 'match',
          redFlags: [],
          reasoning: 'Отличный опыт под требования.',
        },
        error: null,
      }),
    });

    try {
      h.ctx.db
        .insert(searchFilters)
        .values({
          queryText: 'Node.js',
          excludedWords: 'Junior Developer',
          isActive: true,
        })
        .run();

      const disc = await h.service.runDiscoveryCycle();
      assert.equal(disc.error, null);
      assert.equal(disc.data?.filtersChecked, 1);
      assert.equal(disc.data?.fetchedCount, 3);
      assert.equal(disc.data?.insertedCount, 3);
      assert.equal(disc.data?.prefilteredRejectedCount, 1);
      assert.equal(disc.data?.shortlistedCount, 2);
      assert.equal(h.repo.getByVacancyId('v-excluded')?.statusReason, 'excluded_word');

      const score = await h.service.runScoringCycle();
      assert.equal(score.error, null);
      assert.equal(score.data?.processedCount, 2);
      assert.equal(score.data?.llmEvaluatedCount, 2);
      assert.equal(score.data?.queuedCount, 2);

      // v-high has higher finalScore than v-mid-queue, so dispatched first!
      const dispatch1 = await h.service.runDispatchCycle();
      assert.equal(dispatch1.error, null);
      assert.equal(dispatch1.data?.applied, true);
      assert.equal(dispatch1.data?.vacancyId, 'v-high');
      assert.deepEqual(h.coverLetterCalls[0]?.matchedMustHaves, ['Node.js', 'PostgreSQL']);
      assert.equal(h.sentPayloads.length, 1);
      assert.equal(h.sentPayloads[0]?.vacancyId, 'v-high');

      // Re-discovery with same SERP items must NOT overwrite applied/rejected/queued statuses!
      const disc2 = await h.service.runDiscoveryCycle();
      assert.equal(disc2.error, null);
      assert.equal(disc2.data?.insertedCount, 0);
      assert.equal(disc2.data?.updatedCount, 3);
      assert.equal(h.repo.getByVacancyId('v-high')?.status, 'applied');
      assert.equal(h.repo.getByVacancyId('v-mid-queue')?.status, 'queued');
      assert.equal(h.repo.getByVacancyId('v-excluded')?.status, 'rejected');

      // Status summary & weekly report reflect applied record
      const summary = h.service.getStatusSummary();
      assert.equal(summary.counts.applied, 1);
      assert.equal(summary.counts.queued, 1);
      assert.equal(summary.counts.rejected, 1);
      const report = h.service.getWeeklyReport(7);
      assert.equal(report[0]?.bucket, '90-100');
      assert.equal(report[0]?.appliedCount, 1);
    } finally {
      h.close();
    }
  });

  it('reuses persistent DB fit cache for identical descriptionHash + profileFingerprint across reposted vacancyIds', async () => {
    let round = 1;
    const sharedDesc =
      'Senior Backend Node.js + TypeScript + PostgreSQL + Redis microservice platform.';
    const h = createHarness({
      searchResultByQuery: () => ({
        data: [
          makeSerpItem({
            vacancyId: round === 1 ? 'orig-1' : 'repost-2',
            responsesCount: 10,
          }),
        ],
        error: null,
      }),
      detailsResult: (ids) => ({
        data: ids.map((id) =>
          makeDetails({
            vacancyId: id,
            descriptionText:
              round === 1
                ? sharedDesc
                : '  senior backend node.js + typescript + postgresql + redis microservice platform. \n',
          })
        ),
        error: null,
      }),
    });

    try {
      h.ctx.db
        .insert(searchFilters)
        .values({ queryText: 'Node.js', isActive: true })
        .run();

      await h.service.runDiscoveryCycle();
      const s1 = await h.service.runScoringCycle();
      assert.equal(s1.data?.llmEvaluatedCount, 1);
      assert.equal(s1.data?.cacheHitsCount, 0);
      assert.equal(h.fitCalls.length, 1);

      round = 2;
      await h.service.runDiscoveryCycle();
      const s2 = await h.service.runScoringCycle();
      assert.equal(s2.data?.processedCount, 1);
      assert.equal(s2.data?.cacheHitsCount, 1);
      assert.equal(s2.data?.llmEvaluatedCount, 0);
      // Zero extra LLM evaluateFit calls!
      assert.equal(h.fitCalls.length, 1);
      assert.equal(h.repo.getByVacancyId('repost-2')?.status, 'queued');
    } finally {
      h.close();
    }
  });

  it('implements hybrid score routing, missing_must_have rejection, and approval_pending cap', async () => {
    const fitMap: Record<string, { fitScore: number; mustHaveMissing: string[] }> = {
      'v-auto': { fitScore: 88, mustHaveMissing: [] },
      'v-approve-1': { fitScore: 78, mustHaveMissing: ['GraphQL'] },
      'v-approve-2': { fitScore: 74, mustHaveMissing: [] },
      'v-overflow': { fitScore: 75, mustHaveMissing: [] },
      'v-missing-2': { fitScore: 82, mustHaveMissing: ['Go', 'Kubernetes'] },
    };

    const h = createHarness({
      maxPendingApprovals: 2,
      searchResultByQuery: () => ({
        data: [
          makeSerpItem({ vacancyId: 'v-auto', responsesCount: 1 }),
          makeSerpItem({ vacancyId: 'v-approve-1', responsesCount: 2 }),
          makeSerpItem({ vacancyId: 'v-approve-2', responsesCount: 3 }),
          makeSerpItem({ vacancyId: 'v-overflow', responsesCount: 4 }),
          makeSerpItem({ vacancyId: 'v-missing-2', responsesCount: 5 }),
        ],
        error: null,
      }),
      detailsResult: (ids) => ({
        data: ids.map((id) =>
          makeDetails({
            vacancyId: id,
            descriptionText: `Distinct vacancy body for ${id} (Node.js/TS)`,
          })
        ),
        error: null,
      }),
      evaluateFitImpl: async (input) => {
        const match = /for (v-[a-z0-9-]+) /.exec(input.vacancyDescription);
        const id = match?.[1] ?? 'v-auto';
        const cfg = fitMap[id]!;
        return {
          data: {
            fitScore: cfg.fitScore,
            mustHaveMissing: cfg.mustHaveMissing,
            matchedMustHaves: ['Node.js'],
            seniorityFit: 'match',
            redFlags: [],
            reasoning: `Evaluated ${id}`,
          },
          error: null,
        };
      },
    });

    try {
      h.ctx.db
        .insert(searchFilters)
        .values({ queryText: 'Node.js', isActive: true })
        .run();

      await h.service.runDiscoveryCycle();
      const score = await h.service.runScoringCycle();
      assert.equal(score.data?.queuedCount, 1);
      assert.equal(score.data?.approvalPendingCount, 2);
      assert.equal(score.data?.rejectedCount, 1);
      assert.equal(h.approvalCards.length, 2);

      assert.equal(h.repo.getByVacancyId('v-auto')?.status, 'queued');
      assert.equal(h.repo.getByVacancyId('v-approve-1')?.status, 'approval_pending');
      assert.equal(h.repo.getByVacancyId('v-approve-2')?.status, 'approval_pending');
      assert.equal(h.repo.getByVacancyId('v-overflow')?.status, 'scored');
      assert.equal(h.repo.getByVacancyId('v-missing-2')?.status, 'rejected');
      assert.equal(
        h.repo.getByVacancyId('v-missing-2')?.statusReason,
        'missing_must_have'
      );
    } finally {
      h.close();
    }
  });

  it('respects SNIPER_DRY_RUN=true in runDispatchCycle without calling LLM or browser, while applyCandidateNow sends', async () => {
    const h = createHarness({
      searchResultByQuery: () => ({
        data: [makeSerpItem({ vacancyId: 'v-dry' })],
        error: null,
      }),
      detailsResult: () => ({
        data: [makeDetails({ vacancyId: 'v-dry' })],
        error: null,
      }),
    });

    try {
      h.configStore.set('SNIPER_DRY_RUN', 'true');
      h.ctx.db
        .insert(searchFilters)
        .values({ queryText: 'Node.js', isActive: true })
        .run();

      await h.service.runDiscoveryCycle();
      await h.service.runScoringCycle();

      const dryDispatch = await h.service.runDispatchCycle();
      assert.equal(dryDispatch.error, null);
      assert.equal(dryDispatch.data?.dryRun, true);
      assert.equal(dryDispatch.data?.attempted, false);
      assert.equal(dryDispatch.data?.applied, false);
      assert.equal(dryDispatch.data?.vacancyId, 'v-dry');
      assert.equal(h.coverLetterCalls.length, 0);
      assert.equal(h.applyCalls.length, 0);
      assert.equal(h.repo.getByVacancyId('v-dry')?.status, 'queued');

      // Explicit user action "Send now" ignores DRY_RUN
      const manualSend = await h.service.applyCandidateNow('v-dry');
      assert.equal(manualSend.error, null);
      assert.equal(manualSend.data?.applied, true);
      assert.equal(h.coverLetterCalls.length, 1);
      assert.equal(h.applyCalls.length, 1);
      assert.equal(h.repo.getByVacancyId('v-dry')?.status, 'applied');
    } finally {
      h.close();
    }
  });

  it('handles CAPTCHA_REQUIRED by triggering governor cooldown, keeping candidate queued, and not calling LLM while on cooldown', async () => {
    const h = createHarness({
      searchResultByQuery: () => ({
        data: [makeSerpItem({ vacancyId: 'v-cap' })],
        error: null,
      }),
      detailsResult: () => ({
        data: [makeDetails({ vacancyId: 'v-cap' })],
        error: null,
      }),
      applyToVacancyImpl: async () => ({
        data: null,
        error: 'CAPTCHA_REQUIRED',
      }),
    });

    try {
      h.ctx.db
        .insert(searchFilters)
        .values({ queryText: 'Node.js', isActive: true })
        .run();

      await h.service.runDiscoveryCycle();
      await h.service.runScoringCycle();

      const res1 = await h.service.runDispatchCycle();
      assert.equal(res1.error, 'CAPTCHA_REQUIRED');
      assert.equal(res1.data?.applied, false);
      assert.equal(h.captchaDetectedCalls.length, 1);
      assert.equal(h.repo.getByVacancyId('v-cap')?.status, 'queued');

      // Clear active captcha flag; governor 6h cooldown still blocks next run BEFORE LLM!
      h.setAwaitingCaptcha(false);
      const res2 = await h.service.runDispatchCycle();
      assert.equal(res2.error, null);
      assert.equal(res2.data?.deferredReason, 'captcha_cooldown');
      assert.equal(h.coverLetterCalls.length, 1); // no second cover letter generated!
    } finally {
      h.close();
    }
  });

  it('handles QUESTIONS_REQUIRED, approveCandidate, rejectCandidate, and blacklistAndRejectCompany', async () => {
    const h = createHarness({
      searchResultByQuery: () => ({
        data: [
          makeSerpItem({ vacancyId: 'q-1', companyName: 'TestCorp', responsesCount: 2 }),
          makeSerpItem({ vacancyId: 'q-2', companyName: 'TestCorp', responsesCount: 3 }),
          makeSerpItem({ vacancyId: 'q-3', companyName: 'OtherCorp', responsesCount: 4 }),
        ],
        error: null,
      }),
      detailsResult: (ids) => ({
        data: ids.map((id) =>
          makeDetails({
            vacancyId: id,
            companyName: id === 'q-3' ? 'OtherCorp' : 'TestCorp',
            descriptionText: `Unique text for ${id} Node.js backend`,
          })
        ),
        error: null,
      }),
      evaluateFitImpl: async (input) => ({
        data: {
          fitScore:
            input.vacancyDescription.includes('q-1') ||
            input.companyName === 'OtherCorp'
              ? 78
              : 88,
          mustHaveMissing: [],
          matchedMustHaves: ['Node.js'],
          seniorityFit: 'match',
          redFlags: [],
          reasoning: 'Good fit',
        },
        error: null,
      }),
      applyToVacancyImpl: async () => ({
        data: null,
        error: 'QUESTIONS_REQUIRED',
      }),
    });

    try {
      h.ctx.db
        .insert(searchFilters)
        .values({ queryText: 'Node.js', isActive: true })
        .run();

      await h.service.runDiscoveryCycle();
      await h.service.runScoringCycle();

      // Approve q-3 -> queued, then reject q-3 -> rejected
      const approved = await h.service.approveCandidate('q-3');
      assert.equal(approved.data, true);
      assert.equal(h.repo.getByVacancyId('q-3')?.status, 'queued');

      const rejected = await h.service.rejectCandidate('q-3', 'user_skipped');
      assert.equal(rejected.data, true);
      assert.equal(h.repo.getByVacancyId('q-3')?.status, 'rejected');

      // Dispatch q-2 -> QUESTIONS_REQUIRED escalates to approval_pending + notifies admin
      const qRes = await h.service.runDispatchCycle();
      assert.equal(qRes.error, null);
      assert.equal(qRes.data?.deferredReason, 'questions_required');
      assert.equal(h.repo.getByVacancyId('q-2')?.status, 'approval_pending');
      assert.equal(h.adminNotices.length, 1);
      const appRec = h.ctx.db
        .select()
        .from(applicationRecords)
        .where(eq(applicationRecords.vacancyId, 'q-2'))
        .get();
      assert.equal(appRec?.status, 'pending_approval');

      // Blacklist TestCorp via q-1 -> rejects q-1 AND q-2
      const blRes = await h.service.blacklistAndRejectCompany('q-1');
      assert.equal(blRes.error, null);
      assert.equal(blRes.data, 2);
      assert.equal(h.configStore.isCompanyBlacklisted('TestCorp').data, true);
      assert.equal(h.repo.getByVacancyId('q-1')?.status, 'rejected');
      assert.equal(h.repo.getByVacancyId('q-2')?.status, 'rejected');
    } finally {
      h.close();
    }
  });

  it('reconciles ALREADY_APPLIED and FOREIGN_VACANCY errors cleanly', async () => {
    let applyMode: 'ALREADY_APPLIED' | 'FOREIGN_VACANCY' = 'ALREADY_APPLIED';
    const h = createHarness({
      searchResultByQuery: () => ({
        data: [
          makeSerpItem({ vacancyId: 'ext-1', responsesCount: 1 }),
          makeSerpItem({ vacancyId: 'ext-2', responsesCount: 2 }),
        ],
        error: null,
      }),
      detailsResult: (ids) => ({
        data: ids.map((id) =>
          makeDetails({
            vacancyId: id,
            descriptionText: `Distinct body for ${id} Node.js backend`,
          })
        ),
        error: null,
      }),
      applyToVacancyImpl: async () => ({
        data: null,
        error: applyMode,
      }),
    });

    try {
      h.ctx.db
        .insert(searchFilters)
        .values({ queryText: 'Node.js', isActive: true })
        .run();

      await h.service.runDiscoveryCycle();
      await h.service.runScoringCycle();

      const r1 = await h.service.runDispatchCycle();
      assert.equal(r1.error, null);
      assert.equal(r1.data?.deferredReason, 'already_applied');
      assert.equal(h.repo.getByVacancyId('ext-1')?.status, 'applied');

      applyMode = 'FOREIGN_VACANCY';
      const r2 = await h.service.runDispatchCycle();
      assert.equal(r2.error, null);
      assert.equal(r2.data?.deferredReason, 'foreign_vacancy');
      assert.equal(h.repo.getByVacancyId('ext-2')?.status, 'rejected');
      assert.equal(h.repo.getByVacancyId('ext-2')?.statusReason, 'foreign_vacancy');
    } finally {
      h.close();
    }
  });

  it('halts discovery and scoring gracefully when scraperBridge reports SCRAPER_BLOCKED', async () => {
    const h = createHarness({
      searchResultByQuery: () => ({
        data: null,
        error: 'SCRAPER_BLOCKED',
      }),
    });

    try {
      h.ctx.db
        .insert(searchFilters)
        .values([
          { queryText: 'Node.js', isActive: true },
          { queryText: 'TypeScript', isActive: true },
        ])
        .run();

      const disc = await h.service.runDiscoveryCycle();
      assert.equal(disc.error, null);
      assert.equal(disc.data?.blocked, true);
      assert.equal(disc.data?.filtersChecked, 1); // stopped immediately without hitting 2nd filter
      assert.deepEqual(h.searchCalls, ['Node.js']);
    } finally {
      h.close();
    }
  });

  it('expires shortlisted vacancies omitted from successful fetchDetails as not_found', async () => {
    const h = createHarness({
      searchResultByQuery: () => ({
        data: [
          makeSerpItem({ vacancyId: 'present-1', responsesCount: 2 }),
          makeSerpItem({ vacancyId: 'missing-404', responsesCount: 3 }),
        ],
        error: null,
      }),
      detailsResult: () => ({
        // missing-404 omitted (e.g. 404 or unparseable)
        data: [makeDetails({ vacancyId: 'present-1' })],
        error: null,
      }),
    });

    try {
      h.ctx.db
        .insert(searchFilters)
        .values({ queryText: 'Node.js', isActive: true })
        .run();

      await h.service.runDiscoveryCycle();
      const score = await h.service.runScoringCycle();
      assert.equal(score.error, null);
      assert.equal(score.data?.processedCount, 1);
      assert.equal(score.data?.expiredCount, 1);
      assert.equal(score.data?.queuedCount, 1);
      assert.equal(h.repo.getByVacancyId('missing-404')?.status, 'expired');
      assert.equal(h.repo.getByVacancyId('missing-404')?.statusReason, 'not_found');
    } finally {
      h.close();
    }
  });

  it('guards applyCandidateNow when logged out and keeps candidate queued on transient/auth apply errors', async () => {
    let applyErr = 'ABORTED_BROWSER_CLOSED';
    const h = createHarness({
      searchResultByQuery: () => ({
        data: [makeSerpItem({ vacancyId: 'tr-1' })],
        error: null,
      }),
      detailsResult: () => ({
        data: [makeDetails({ vacancyId: 'tr-1' })],
        error: null,
      }),
      applyToVacancyImpl: async () => ({
        data: null,
        error: applyErr,
      }),
    });

    try {
      h.ctx.db
        .insert(searchFilters)
        .values({ queryText: 'Node.js', isActive: true })
        .run();

      await h.service.runDiscoveryCycle();
      await h.service.runScoringCycle();

      // Logged out guard in applyCandidateNow must block BEFORE LLM
      h.configStore.set('HH_IS_LOGGED_IN', 'false');
      const loggedOutRes = await h.service.applyCandidateNow('tr-1');
      assert.equal(loggedOutRes.error, 'HH_SESSION_NOT_LOGGED_IN');
      assert.equal(loggedOutRes.data?.deferredReason, 'disabled_or_logged_out');
      assert.equal(h.coverLetterCalls.length, 0);

      // Logged back in -> ABORTED_BROWSER_CLOSED leaves candidate queued
      h.configStore.set('HH_IS_LOGGED_IN', 'true');
      const abortedRes = await h.service.runDispatchCycle();
      assert.equal(abortedRes.error, 'ABORTED_BROWSER_CLOSED');
      assert.equal(h.repo.getByVacancyId('tr-1')?.status, 'queued');

      // OTP busy lock leaves candidate queued
      applyErr = 'Браузер занят входом по коду HH.ru.';
      const otpRes = await h.service.applyCandidateNow('tr-1');
      assert.equal(otpRes.error, applyErr);
      assert.equal(h.repo.getByVacancyId('tr-1')?.status, 'queued');

      // Session expired error leaves candidate queued
      applyErr = 'Сессия HH.ru не авторизована. Сначала выполните вход через браузер.';
      const authRes = await h.service.applyCandidateNow('tr-1');
      assert.equal(authRes.error, applyErr);
      assert.equal(h.repo.getByVacancyId('tr-1')?.status, 'queued');
    } finally {
      h.close();
    }
  });
});
