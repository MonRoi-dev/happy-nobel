import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createDatabaseContext } from '../src/db/index.ts';
import {
  CANDIDATE_STATUSES,
  applicationRecords,
  searchFilters,
} from '../src/db/schema.ts';
import { CandidateRepository } from '../src/modules/sniper/candidate.repository.ts';
import {
  EXPERIENCE_ORDER,
  ageHours,
  chanceScore,
  computeDescriptionHash,
  computeProfileFingerprint,
  effectiveNetSalary,
  experienceDistance,
  finalScore,
  prefilter,
} from '../src/modules/sniper/chance-scorer.ts';
import type { ScrapedSerpItem } from '../src/modules/sniper/sniper.types.ts';

function makeSerpItem(overrides: Partial<ScrapedSerpItem> = {}): ScrapedSerpItem {
  return {
    vacancyId: '100001',
    name: 'Senior Node.js Backend Developer',
    companyId: '42',
    companyName: 'Acme Tech',
    employerRating: '4.5',
    accredited: true,
    trusted: true,
    salaryFrom: 250_000,
    salaryTo: 320_000,
    currency: 'RUR',
    gross: false,
    experience: 'between3And6',
    workFormats: ['REMOTE'],
    areaId: '1',
    areaName: 'Москва',
    publishedAt: '2026-12-10T10:00:00.000Z',
    responsesCount: 15,
    recruiterOnline: true,
    hasTest: false,
    letterRequired: false,
    closed: false,
    url: 'https://hh.ru/vacancy/100001',
    ...overrides,
  };
}

describe('chance-scorer pure functions', () => {
  const nowMs = Date.parse('2026-12-10T12:00:00.000Z');

  it('EXPERIENCE_ORDER and experienceDistance compute distances accurately', () => {
    assert.deepEqual(EXPERIENCE_ORDER, [
      'noExperience',
      'between1And3',
      'between3And6',
      'moreThan6',
    ]);
    assert.equal(experienceDistance('between3And6', 'between3And6'), 0);
    assert.equal(experienceDistance('noExperience', 'between1And3'), 1);
    assert.equal(experienceDistance('noExperience', 'between3And6'), 2);
    assert.equal(experienceDistance('moreThan6', 'noExperience'), 3);
    assert.equal(experienceDistance(null, 'between3And6'), 0);
    assert.equal(experienceDistance('between3And6', ''), 0);
    assert.equal(experienceDistance('unknownLevel', 'noExperience'), 0);
  });

  it('ageHours parses ISO timestamps with offsets, clamps future dates to 0, and handles invalid dates', () => {
    assert.equal(ageHours('2026-12-10T10:00:00.000Z', nowMs), 2);
    // +03:00 is 10:00 UTC -> 2 hours old
    assert.equal(ageHours('2026-12-10T13:00:00+03:00', nowMs), 2);
    // future date clamped to 0
    assert.equal(ageHours('2026-12-10T15:00:00.000Z', nowMs), 0);
    // invalid / empty date returns 0 safely
    assert.equal(ageHours('not-a-date', nowMs), 0);
    assert.equal(ageHours('', nowMs), 0);
  });

  it('effectiveNetSalary applies 13% tax deduction only when gross is true', () => {
    assert.equal(effectiveNetSalary(100_000, true), 87_000);
    assert.equal(effectiveNetSalary(200_000, false), 200_000);
    assert.equal(effectiveNetSalary(200_000, null), 200_000);
    assert.equal(effectiveNetSalary(180_000, true), 156_600);
  });

  it('prefilter checks every reject reason in strict priority order', () => {
    const baseProfile = {
      experience: 'between3And6',
      minSalary: 200_000,
      maxResponses: 800,
      maxAgeHours: 120,
      excludedWords: 'Junior Developer, PHP, 1C',
      isCompanyBlacklisted: (name: string) => name.toLowerCase().includes('badcorp'),
    };

    // 1. closed
    assert.equal(
      prefilter(makeSerpItem({ closed: true }), baseProfile, nowMs),
      'closed'
    );

    // 2. stale
    assert.equal(
      prefilter(
        makeSerpItem({ publishedAt: '2026-12-05T11:59:00.000Z' }),
        baseProfile,
        nowMs
      ),
      'stale'
    );
    // exactly maxAgeHours passes
    assert.equal(
      prefilter(
        makeSerpItem({ publishedAt: '2026-12-05T12:00:00.000Z' }),
        baseProfile,
        nowMs
      ),
      null
    );

    // 3. overcrowded
    assert.equal(
      prefilter(makeSerpItem({ responsesCount: 801 }), baseProfile, nowMs),
      'overcrowded'
    );
    assert.equal(
      prefilter(makeSerpItem({ responsesCount: 800 }), baseProfile, nowMs),
      null
    );

    // 4. grade_mismatch (distance >= 2)
    assert.equal(
      prefilter(
        makeSerpItem({ experience: 'noExperience' }),
        baseProfile,
        nowMs
      ),
      'grade_mismatch'
    );
    // distance 1 allowed
    assert.equal(
      prefilter(
        makeSerpItem({ experience: 'between1And3' }),
        baseProfile,
        nowMs
      ),
      null
    );

    // 5. salary_low (gross vs net)
    // minSalary = 200_000 -> 80% threshold = 160_000
    // 180_000 gross => 156_600 net < 160_000 => rejected
    assert.equal(
      prefilter(
        makeSerpItem({
          salaryFrom: 120_000,
          salaryTo: 180_000,
          gross: true,
          currency: 'RUR',
        }),
        baseProfile,
        nowMs
      ),
      'salary_low'
    );
    // 180_000 net >= 160_000 => passes
    assert.equal(
      prefilter(
        makeSerpItem({
          salaryFrom: 120_000,
          salaryTo: 180_000,
          gross: false,
          currency: 'RUB',
        }),
        baseProfile,
        nowMs
      ),
      null
    );
    // non-RUR/RUB currency is not compared against RUR minSalary
    assert.equal(
      prefilter(
        makeSerpItem({
          salaryFrom: 2500,
          salaryTo: 4000,
          gross: false,
          currency: 'USD',
        }),
        baseProfile,
        nowMs
      ),
      null
    );
    // open upper bound (salaryTo === null) passes
    assert.equal(
      prefilter(
        makeSerpItem({ salaryFrom: 100_000, salaryTo: null }),
        baseProfile,
        nowMs
      ),
      null
    );

    // 6. excluded_word (multi-word comma-separated case-insensitive)
    assert.equal(
      prefilter(
        makeSerpItem({ name: 'Backend Junior developer (Node.js)' }),
        baseProfile,
        nowMs
      ),
      'excluded_word'
    );
    // Does not falsely reject when only partial word differs
    assert.equal(
      prefilter(
        makeSerpItem({ name: 'Senior Developer (Node.js)' }),
        baseProfile,
        nowMs
      ),
      null
    );

    // 7. blacklisted
    assert.equal(
      prefilter(
        makeSerpItem({ companyName: 'BadCorp LLC' }),
        baseProfile,
        nowMs
      ),
      'blacklisted'
    );

    // clean pass
    assert.equal(prefilter(makeSerpItem(), baseProfile, nowMs), null);
  });

  it('chanceScore is monotonic in competition, freshness, recruiterOnline, grade, and salary', () => {
    const profile = { experience: 'between3And6', minSalary: 200_000 };

    const lowComp = chanceScore(
      makeSerpItem({ responsesCount: 5 }),
      profile,
      nowMs
    );
    const midComp = chanceScore(
      makeSerpItem({ responsesCount: 100 }),
      profile,
      nowMs
    );
    const highComp = chanceScore(
      makeSerpItem({ responsesCount: 800 }),
      profile,
      nowMs
    );
    assert.ok(lowComp > midComp);
    assert.ok(midComp > highComp);

    const fresh2h = chanceScore(
      makeSerpItem({ publishedAt: '2026-12-10T10:00:00.000Z' }),
      profile,
      nowMs
    );
    const fresh12h = chanceScore(
      makeSerpItem({ publishedAt: '2026-12-10T00:00:00.000Z' }),
      profile,
      nowMs
    );
    const fresh48h = chanceScore(
      makeSerpItem({ publishedAt: '2026-12-08T12:00:00.000Z' }),
      profile,
      nowMs
    );
    const old96h = chanceScore(
      makeSerpItem({ publishedAt: '2026-12-06T12:00:00.000Z' }),
      profile,
      nowMs
    );
    assert.ok(fresh2h > fresh12h);
    assert.ok(fresh12h > fresh48h);
    assert.ok(fresh48h > old96h);

    const onlineRecruiter = chanceScore(
      makeSerpItem({ recruiterOnline: true }),
      profile,
      nowMs
    );
    const offlineRecruiter = chanceScore(
      makeSerpItem({ recruiterOnline: false }),
      profile,
      nowMs
    );
    assert.equal(onlineRecruiter - offlineRecruiter, 10);

    const exactGrade = chanceScore(
      makeSerpItem({ experience: 'between3And6' }),
      profile,
      nowMs
    );
    const unknownGrade = chanceScore(
      makeSerpItem({ experience: null }),
      profile,
      nowMs
    );
    const diffGrade = chanceScore(
      makeSerpItem({ experience: 'between1And3' }),
      profile,
      nowMs
    );
    assert.ok(exactGrade > unknownGrade);
    assert.ok(unknownGrade > diffGrade);

    // Bounds 0..100
    const best = chanceScore(
      makeSerpItem({
        responsesCount: 0,
        publishedAt: '2026-12-10T11:55:00.000Z',
        experience: 'between3And6',
        recruiterOnline: true,
        salaryFrom: 300_000,
        employerRating: '4.9',
        accredited: true,
      }),
      profile,
      nowMs
    );
    assert.equal(best, 100);

    const worst = chanceScore(
      makeSerpItem({
        responsesCount: 1500,
        publishedAt: '2026-12-01T00:00:00.000Z',
        experience: 'noExperience',
        recruiterOnline: false,
        salaryFrom: null,
        salaryTo: null,
        employerRating: '2.1',
        accredited: false,
      }),
      profile,
      nowMs
    );
    assert.ok(worst >= 0 && worst <= 100);
  });

  it('finalScore blends 0.65 * fit + 0.35 * chance and clamps 0..100', () => {
    assert.equal(finalScore(100, 100), 100);
    assert.equal(finalScore(0, 0), 0);
    assert.equal(finalScore(80, 60), Math.round(0.65 * 80 + 0.35 * 60));
    assert.equal(finalScore(150, 150), 100);
    assert.equal(finalScore(-20, -10), 0);
  });

  it('computeDescriptionHash and computeProfileFingerprint normalize text deterministically', () => {
    const h1 = computeDescriptionHash('  Senior  Node.js\n\tDeveloper  ');
    const h2 = computeDescriptionHash('senior node.js developer');
    const h3 = computeDescriptionHash('senior python developer');
    assert.equal(h1, h2);
    assert.equal(h1.length, 40);
    assert.notEqual(h1, h3);

    const fp1 = computeProfileFingerprint('Resume\nText', 'Rule A', 70, 85);
    const fp2 = computeProfileFingerprint('Resume  Text', 'Rule  A', 70, 85);
    const fp3 = computeProfileFingerprint('Resume Text', 'Rule A', 75, 85);
    const fp4 = computeProfileFingerprint('Resume Text', 'Rule B', 70, 85);
    assert.equal(fp1.length, 16);
    assert.equal(fp1, fp2);
    assert.notEqual(fp1, fp3);
    assert.notEqual(fp1, fp4);
  });
});

describe('CandidateRepository', () => {
  it('upserts SERP items without overwriting terminal/scored statuses, except closing active vacancies', () => {
    const ctx = createDatabaseContext(':memory:');
    try {
      const repo = new CandidateRepository(ctx.db);
      const t1 = '2026-12-10T10:00:00.000Z';
      const t2 = '2026-12-10T11:00:00.000Z';

      const first = repo.upsertFromSerp(
        [
          makeSerpItem({ vacancyId: 'v-applied', responsesCount: 10 }),
          makeSerpItem({ vacancyId: 'v-queued', responsesCount: 20 }),
          makeSerpItem({ vacancyId: 'v-rejected', responsesCount: 30 }),
        ],
        'node.js',
        t1
      );
      assert.deepEqual(first, { inserted: 3, updated: 0 });

      repo.markStatus('v-applied', 'applied', null, null, t1);
      repo.saveScoredResult(
        'v-queued',
        {
          description: 'Node.js role',
          descriptionHash: 'abc',
          keySkillsJson: '["Node.js"]',
          fitScore: 90,
          finalScore: 88,
          fitJson: '{"fitScore":90}',
          profileFingerprint: 'fp1',
          status: 'queued',
        },
        t1
      );
      repo.markStatus('v-rejected', 'rejected', 'low_score', null, t1);

      const second = repo.upsertFromSerp(
        [
          makeSerpItem({
            vacancyId: 'v-applied',
            responsesCount: 99,
            closed: true,
          }),
          makeSerpItem({
            vacancyId: 'v-queued',
            responsesCount: 55,
            recruiterOnline: false,
            closed: false,
          }),
          makeSerpItem({
            vacancyId: 'v-rejected',
            responsesCount: 88,
            closed: true,
          }),
          makeSerpItem({
            vacancyId: 'v-brand-new',
            responsesCount: 4,
          }),
        ],
        'node.js',
        t2
      );
      assert.deepEqual(second, { inserted: 1, updated: 3 });

      // Applied & rejected stay protected even if closed: true
      const applied = repo.getByVacancyId('v-applied')!;
      assert.equal(applied.status, 'applied');
      assert.equal(applied.responsesCount, 99);

      const rejected = repo.getByVacancyId('v-rejected')!;
      assert.equal(rejected.status, 'rejected');
      assert.equal(rejected.statusReason, 'low_score');

      // Queued keeps scores/status when closed: false, updates volatile fields
      const queued = repo.getByVacancyId('v-queued')!;
      assert.equal(queued.status, 'queued');
      assert.equal(queued.fitScore, 90);
      assert.equal(queued.finalScore, 88);
      assert.equal(queued.responsesCount, 55);
      assert.equal(queued.recruiterOnline, false);

      // Closing a queued vacancy expires it
      repo.upsertFromSerp(
        [makeSerpItem({ vacancyId: 'v-queued', closed: true })],
        'node.js',
        t2
      );
      const closedQueued = repo.getByVacancyId('v-queued')!;
      assert.equal(closedQueued.status, 'expired');
      assert.equal(closedQueued.statusReason, 'closed');
    } finally {
      ctx.close();
    }
  });

  it('supports filters, shortlist ordering, cached fit lookup, expiry, company reject, counts, and weekly feedback buckets', () => {
    const ctx = createDatabaseContext(':memory:');
    try {
      const repo = new CandidateRepository(ctx.db);
      const nowMs = Date.parse('2026-12-10T12:00:00.000Z');
      const nowIso = new Date(nowMs).toISOString();

      ctx.db
        .insert(searchFilters)
        .values([
          { queryText: 'Node.js', isActive: true },
          { queryText: 'Go', isActive: false },
        ])
        .run();
      const filters = repo.getActiveFilters();
      assert.equal(filters.length, 1);
      assert.equal(filters[0]?.queryText, 'Node.js');

      repo.upsertFromSerp(
        [
          makeSerpItem({
            vacancyId: 'c1',
            publishedAt: '2026-12-10T10:00:00.000Z',
            companyName: 'ООО Рога',
          }),
          makeSerpItem({
            vacancyId: 'c2',
            publishedAt: '2026-12-10T11:00:00.000Z',
            companyName: 'ООО Рога',
          }),
          makeSerpItem({
            vacancyId: 'c3',
            publishedAt: '2026-12-01T00:00:00.000Z',
            companyName: 'BetaCorp',
          }),
          makeSerpItem({
            vacancyId: 'c4',
            publishedAt: '2026-12-10T09:00:00.000Z',
            companyName: 'GammaCorp',
          }),
          makeSerpItem({
            vacancyId: 'c5',
            publishedAt: '2026-12-10T08:00:00.000Z',
            companyName: 'DeltaCorp',
          }),
        ],
        'node.js',
        nowIso
      );

      repo.updateChanceOutcome('c1', { chanceScore: 72, status: 'shortlisted' }, nowIso);
      repo.updateChanceOutcome('c2', { chanceScore: 85, status: 'shortlisted' }, nowIso);
      const shortlist = repo.getShortlistCandidates(10);
      assert.deepEqual(
        shortlist.map((c) => c.vacancyId),
        ['c2', 'c1']
      );

      // Score c1 -> queued, c3 -> queued (stale!), c4 -> queued (higher score than c1), c5 -> approval_pending
      const descHash = computeDescriptionHash('TypeScript backend');
      repo.saveScoredResult(
        'c1',
        {
          description: 'TypeScript backend',
          descriptionHash: descHash,
          keySkillsJson: '["TypeScript"]',
          fitScore: 86,
          finalScore: 81,
          fitJson: JSON.stringify({ fitScore: 86 }),
          profileFingerprint: 'fp-main',
          status: 'queued',
        },
        nowIso
      );
      repo.saveScoredResult(
        'c3',
        {
          description: 'Stale role',
          descriptionHash: 'h3',
          keySkillsJson: '[]',
          fitScore: 99,
          finalScore: 97,
          fitJson: JSON.stringify({ fitScore: 99 }),
          profileFingerprint: 'fp-main',
          status: 'queued',
        },
        nowIso
      );
      repo.saveScoredResult(
        'c4',
        {
          description: 'Top role',
          descriptionHash: 'h4',
          keySkillsJson: '[]',
          fitScore: 95,
          finalScore: 93,
          fitJson: JSON.stringify({ fitScore: 95 }),
          profileFingerprint: 'fp-main',
          status: 'queued',
        },
        nowIso
      );
      repo.saveScoredResult(
        'c5',
        {
          description: 'Mid role',
          descriptionHash: 'h5',
          keySkillsJson: '[]',
          fitScore: 76,
          finalScore: 74,
          fitJson: JSON.stringify({ fitScore: 76 }),
          profileFingerprint: 'fp-main',
          status: 'approval_pending',
        },
        nowIso
      );

      assert.deepEqual(repo.findCachedFit(descHash, 'fp-main'), {
        fitScore: 86,
        fitJson: JSON.stringify({ fitScore: 86 }),
      });
      assert.equal(repo.findCachedFit(descHash, 'fp-other'), null);

      // nextQueuedCandidate ignores stale c3 (score 97) and picks fresh c4 (score 93)
      const next = repo.nextQueuedCandidate(120, nowMs);
      assert.equal(next?.vacancyId, 'c4');

      // expireStaleCandidates marks c3 expired
      const expiredCount = repo.expireStaleCandidates(120, nowMs);
      assert.equal(expiredCount, 1);
      assert.equal(repo.getByVacancyId('c3')?.status, 'expired');
      assert.equal(repo.getByVacancyId('c3')?.statusReason, 'stale');

      // markCompanyRejected matches Cyrillic case-insensitively
      const rejectedCompanyCount = repo.markCompanyRejected(
        'ооо рога',
        ['shortlisted', 'queued', 'approval_pending'],
        'blacklisted',
        nowIso
      );
      assert.equal(rejectedCompanyCount, 2);
      assert.equal(repo.getByVacancyId('c1')?.status, 'rejected');
      assert.equal(repo.getByVacancyId('c2')?.status, 'rejected');

      // countByStatus contains every status
      const counts = repo.countByStatus();
      for (const s of CANDIDATE_STATUSES) {
        assert.equal(typeof counts[s], 'number');
      }
      assert.equal(counts.queued, 1);
      assert.equal(counts.approval_pending, 1);
      assert.equal(counts.rejected, 2);
      assert.equal(counts.expired, 1);

      // Weekly feedback buckets
      ctx.db
        .insert(applicationRecords)
        .values([
          {
            vacancyId: 'c4', // finalScore 93 -> 90-100
            companyName: 'GammaCorp',
            positionTitle: 'Top role',
            salaryText: '300000',
            vacancyUrl: 'https://hh.ru/vacancy/c4',
            coverLetter: 'Hello',
            status: 'invitation',
            appliedAt: '2026-12-09T10:00:00.000Z',
            updatedAt: nowIso,
          },
          {
            vacancyId: 'c1', // finalScore 81 -> 80-89
            companyName: 'ООО Рога',
            positionTitle: 'TS',
            salaryText: '200000',
            vacancyUrl: 'https://hh.ru/vacancy/c1',
            coverLetter: 'Hello',
            status: 'viewed',
            appliedAt: '2026-12-08T10:00:00.000Z',
            updatedAt: nowIso,
          },
          {
            vacancyId: 'c5', // finalScore 74 -> 70-79
            companyName: 'DeltaCorp',
            positionTitle: 'Mid',
            salaryText: '150000',
            vacancyUrl: 'https://hh.ru/vacancy/c5',
            coverLetter: 'Hello',
            status: 'discard',
            appliedAt: '2026-12-07T10:00:00.000Z',
            updatedAt: nowIso,
          },
          {
            vacancyId: 'c3', // older than 7 days -> excluded
            companyName: 'BetaCorp',
            positionTitle: 'Old',
            salaryText: '150000',
            vacancyUrl: 'https://hh.ru/vacancy/c3',
            coverLetter: 'Hello',
            status: 'response',
            appliedAt: '2026-11-30T10:00:00.000Z',
            updatedAt: nowIso,
          },
        ])
        .run();

      const buckets = repo.getWeeklyFeedbackByBucket(7, nowMs);
      assert.deepEqual(buckets, [
        {
          bucket: '90-100',
          appliedCount: 1,
          viewedCount: 0,
          invitationCount: 1,
          discardCount: 0,
        },
        {
          bucket: '80-89',
          appliedCount: 1,
          viewedCount: 1,
          invitationCount: 0,
          discardCount: 0,
        },
        {
          bucket: '70-79',
          appliedCount: 1,
          viewedCount: 0,
          invitationCount: 0,
          discardCount: 1,
        },
        {
          bucket: '<70',
          appliedCount: 0,
          viewedCount: 0,
          invitationCount: 0,
          discardCount: 0,
        },
      ]);
    } finally {
      ctx.close();
    }
  });

  it('preserves existing non-null metadata and non-empty workFormatsJson when sparse browser fallback re-upserts', () => {
    const ctx = createDatabaseContext(':memory:');
    try {
      const repo = new CandidateRepository(ctx.db);
      const t1 = '2026-12-10T10:00:00.000Z';
      const t2 = '2026-12-10T11:00:00.000Z';

      repo.upsertFromSerp(
        [
          makeSerpItem({
            vacancyId: 'rich-1',
            responsesCount: 25,
            recruiterOnline: true,
            salaryFrom: 250_000,
            salaryTo: 350_000,
            currency: 'RUR',
            gross: false,
            employerRating: '4.8',
            accredited: true,
            areaId: '1',
            workFormats: ['REMOTE', 'HYBRID'],
          }),
        ],
        'filter_1:Node.js',
        t1
      );

      // Browser fallback item lacks responsesCount, recruiterOnline, salary, rating, areaId, workFormats
      repo.upsertFromSerp(
        [
          makeSerpItem({
            vacancyId: 'rich-1',
            responsesCount: null,
            recruiterOnline: null,
            salaryFrom: null,
            salaryTo: null,
            currency: null,
            gross: null,
            employerRating: null,
            accredited: false,
            areaId: null,
            workFormats: [],
          }),
        ],
        'filter_1:Node.js',
        t2
      );

      const saved = repo.getByVacancyId('rich-1')!;
      assert.equal(saved.responsesCount, 25);
      assert.equal(saved.recruiterOnline, true);
      assert.equal(saved.salaryFrom, 250_000);
      assert.equal(saved.salaryTo, 350_000);
      assert.equal(saved.currency, 'RUR');
      assert.equal(saved.gross, false);
      assert.equal(saved.employerRating, '4.8');
      assert.equal(saved.accredited, true);
      assert.equal(saved.areaId, '1');
      assert.equal(saved.workFormatsJson, JSON.stringify(['REMOTE', 'HYBRID']));
    } finally {
      ctx.close();
    }
  });
});
