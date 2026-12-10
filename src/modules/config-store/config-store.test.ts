import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { drizzle } from 'drizzle-orm/node-sqlite';
import { eq } from 'drizzle-orm';
import {
  cleanupLegacyResumeFilter,
  createDatabaseContext,
  ensureSearchFiltersColumns,
} from '../../db/index.ts';
import {
  CANDIDATE_STATUSES,
  searchFilters,
  vacancyCandidates,
} from '../../db/schema.ts';
import { ConfigStoreService } from './config-store.service.ts';

describe('ConfigStoreService gaming mode and NPU settings', () => {
  it('initializes default gaming mode and NPU settings via ensureDefaults', () => {
    const ctx = createDatabaseContext(':memory:');
    try {
      const store = new ConfigStoreService(ctx.db);
      const initRes = store.ensureDefaults();
      assert.equal(initRes.error, null);
      assert.equal(initRes.data, true);

      assert.equal(store.get('GAMING_MODE').data, 'auto');
      assert.equal(store.get('NPU_BASE_URL').data, 'http://127.0.0.1:11435');
      assert.equal(store.get('NPU_MODEL_NAME').data, 'qwen2.5-3b-npu');
      assert.equal(store.get('GPU_LOAD_THRESHOLD').data, '25');
      assert.equal(store.getGamingMode().data, 'auto');
    } finally {
      ctx.close();
    }
  });

  it('persists valid gaming modes and rejects invalid ones', () => {
    const ctx = createDatabaseContext(':memory:');
    try {
      const store = new ConfigStoreService(ctx.db);
      store.ensureDefaults();

      const setOn = store.setGamingMode('on');
      assert.equal(setOn.error, null);
      assert.equal(setOn.data, 'on');
      assert.equal(store.getGamingMode().data, 'on');

      const setOff = store.setGamingMode('off');
      assert.equal(setOff.error, null);
      assert.equal(setOff.data, 'off');
      assert.equal(store.getGamingMode().data, 'off');

      const invalidRes = store.set('GAMING_MODE', 'invalid_mode');
      assert.notEqual(invalidRes.error, null);
      assert.equal(invalidRes.data, null);
      assert.equal(store.getGamingMode().data, 'off');
    } finally {
      ctx.close();
    }
  });

  it('validates NPU_BASE_URL and GPU_LOAD_THRESHOLD', () => {
    const ctx = createDatabaseContext(':memory:');
    try {
      const store = new ConfigStoreService(ctx.db);
      store.ensureDefaults();

      const badUrl = store.set('NPU_BASE_URL', 'not-a-url');
      assert.notEqual(badUrl.error, null);

      const goodUrl = store.set('NPU_BASE_URL', 'http://127.0.0.1:11436');
      assert.equal(goodUrl.error, null);
      assert.equal(store.get('NPU_BASE_URL').data, 'http://127.0.0.1:11436');

      const badThreshold = store.set('GPU_LOAD_THRESHOLD', '150');
      assert.notEqual(badThreshold.error, null);

      const goodThreshold = store.set('GPU_LOAD_THRESHOLD', '35');
      assert.equal(goodThreshold.error, null);
      assert.equal(store.getGpuLoadThreshold().data, 35);
    } finally {
      ctx.close();
    }
  });
});

describe('ConfigStoreService sniper settings, LLM_PROVIDER, and DAILY_LIMIT', () => {
  it('defaults DAILY_LIMIT to 20 and initializes sniper settings and LLM_PROVIDER', () => {
    const ctx = createDatabaseContext(':memory:');
    try {
      const store = new ConfigStoreService(ctx.db);
      assert.equal(store.getDailyLimit().data, 20);

      store.ensureDefaults();
      assert.equal(store.get('DAILY_LIMIT').data, '20');
      assert.equal(store.getDailyLimit().data, 20);
      assert.equal(store.get('LLM_PROVIDER').data, 'auto');
      assert.equal(store.isSniperModeEnabled().data, true);
      assert.equal(store.isSniperDryRunEnabled().data, false);
      assert.equal(store.getSearchSource().data, 'scrapling');

      const snapshot = store.getSniperConfig();
      assert.equal(snapshot.error, null);
      assert.deepEqual(snapshot.data, {
        sniperMode: true,
        dryRun: false,
        searchSource: 'scrapling',
        dailyLimit: 20,
        hourlyLimit: 3,
        workHours: '10-19',
        workDays: '1-5',
        timezone: 'Europe/Moscow',
        autoThreshold: 85,
        minMatchScore: 70,
        maxResponses: 800,
        maxAgeHours: 120,
        experience: '',
        minSalary: null,
        scraperPython: '',
      });
    } finally {
      ctx.close();
    }
  });

  it('validates LLM_PROVIDER, SEARCH_SOURCE, and sniper numeric/time/enum settings', () => {
    const ctx = createDatabaseContext(':memory:');
    try {
      const store = new ConfigStoreService(ctx.db);
      store.ensureDefaults();

      assert.equal(store.set('LLM_PROVIDER', 'ollama').data, 'ollama');
      assert.equal(store.set('LLM_PROVIDER', 'openai_compat').data, 'openai_compat');
      assert.notEqual(store.set('LLM_PROVIDER', 'anthropic').error, null);

      assert.equal(store.set('SEARCH_SOURCE', 'browser').data, 'browser');
      assert.equal(store.set('SEARCH_SOURCE', 'scrapling').data, 'scrapling');
      assert.notEqual(store.set('SEARCH_SOURCE', 'api').error, null);

      assert.equal(store.setSniperModeEnabled(false).data, false);
      assert.equal(store.isSniperModeEnabled().data, false);
      assert.notEqual(store.set('SNIPER_MODE', 'yes').error, null);

      assert.equal(store.setSniperDryRunEnabled(true).data, true);
      assert.equal(store.isSniperDryRunEnabled().data, true);
      assert.notEqual(store.set('SNIPER_DRY_RUN', 'no').error, null);

      assert.equal(store.set('SNIPER_HOURLY_LIMIT', '1').data, '1');
      assert.equal(store.set('SNIPER_HOURLY_LIMIT', '20').data, '20');
      assert.notEqual(store.set('SNIPER_HOURLY_LIMIT', '0').error, null);
      assert.notEqual(store.set('SNIPER_HOURLY_LIMIT', '21').error, null);
      assert.notEqual(store.set('SNIPER_HOURLY_LIMIT', '3.5').error, null);

      assert.equal(store.set('SNIPER_WORK_HOURS', '0-24').data, '0-24');
      assert.equal(store.set('SNIPER_WORK_HOURS', '9-18').data, '9-18');
      assert.notEqual(store.set('SNIPER_WORK_HOURS', '19-10').error, null);
      assert.notEqual(store.set('SNIPER_WORK_HOURS', '10-10').error, null);
      assert.notEqual(store.set('SNIPER_WORK_HOURS', '0-25').error, null);
      assert.notEqual(store.set('SNIPER_WORK_HOURS', 'invalid').error, null);

      assert.equal(store.set('SNIPER_WORK_DAYS', '1-5').data, '1-5');
      assert.equal(store.set('SNIPER_WORK_DAYS', '1, 3, 5').data, '1,3,5');
      assert.notEqual(store.set('SNIPER_WORK_DAYS', '0-5').error, null);
      assert.notEqual(store.set('SNIPER_WORK_DAYS', '1-8').error, null);
      assert.notEqual(store.set('SNIPER_WORK_DAYS', '5-2').error, null);
      assert.notEqual(store.set('SNIPER_WORK_DAYS', '1,8').error, null);

      assert.equal(store.set('SNIPER_TZ', 'UTC').data, 'UTC');
      assert.equal(store.set('SNIPER_TZ', 'America/New_York').data, 'America/New_York');
      assert.notEqual(store.set('SNIPER_TZ', 'Mars/Olympus').error, null);

      assert.equal(store.set('SNIPER_AUTO_THRESHOLD', '0').data, '0');
      assert.equal(store.set('SNIPER_AUTO_THRESHOLD', '100').data, '100');
      assert.notEqual(store.set('SNIPER_AUTO_THRESHOLD', '101').error, null);

      assert.equal(store.set('SNIPER_MAX_RESPONSES', '10').data, '10');
      assert.equal(store.set('SNIPER_MAX_RESPONSES', '10000').data, '10000');
      assert.notEqual(store.set('SNIPER_MAX_RESPONSES', '9').error, null);
      assert.notEqual(store.set('SNIPER_MAX_RESPONSES', '10001').error, null);

      assert.equal(store.set('SNIPER_MAX_AGE_HOURS', '1').data, '1');
      assert.equal(store.set('SNIPER_MAX_AGE_HOURS', '720').data, '720');
      assert.notEqual(store.set('SNIPER_MAX_AGE_HOURS', '0').error, null);
      assert.notEqual(store.set('SNIPER_MAX_AGE_HOURS', '721').error, null);

      assert.equal(store.set('SNIPER_EXPERIENCE', '').data, '');
      assert.equal(store.set('SNIPER_EXPERIENCE', 'between3And6').data, 'between3And6');
      assert.notEqual(store.set('SNIPER_EXPERIENCE', 'senior').error, null);

      assert.equal(store.set('SNIPER_MIN_SALARY', '').data, '');
      assert.equal(store.set('SNIPER_MIN_SALARY', '250000').data, '250000');
      assert.notEqual(store.set('SNIPER_MIN_SALARY', '0').error, null);
      assert.notEqual(store.set('SNIPER_MIN_SALARY', '-500').error, null);
      assert.notEqual(store.set('SNIPER_MIN_SALARY', 'abc').error, null);

      assert.equal(store.set('SCRAPER_PYTHON', '').data, '');
      assert.equal(store.set('SCRAPER_PYTHON', '  /usr/bin/python3  ').data, '/usr/bin/python3');

      assert.equal(store.set('GOVERNOR_STATE_JSON', '{"sent":2}').data, '{"sent":2}');
      assert.notEqual(store.set('GOVERNOR_STATE_JSON', '{bad json').error, null);
      assert.notEqual(store.set('GOVERNOR_STATE_JSON', '').error, null);

      const updatedSnapshot = store.getSniperConfig();
      assert.equal(updatedSnapshot.data?.sniperMode, false);
      assert.equal(updatedSnapshot.data?.dryRun, true);
      assert.equal(updatedSnapshot.data?.experience, 'between3And6');
      assert.equal(updatedSnapshot.data?.minSalary, 250000);
      assert.equal(updatedSnapshot.data?.scraperPython, '/usr/bin/python3');
    } finally {
      ctx.close();
    }
  });
});

describe('Database schema & migrations (search_filters, vacancy_candidates)', () => {
  it('migrates legacy search_filters with isActive idempotently and cleans up legacy resume-filter', () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      sqlite.exec(`
        CREATE TABLE "search_filters" (
          "id" INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
          "queryText" TEXT NOT NULL,
          "excludedWords" TEXT,
          "areaId" TEXT,
          "schedule" TEXT,
          "salaryFrom" INTEGER
        );
      `);
      sqlite.prepare('INSERT INTO "search_filters" ("queryText") VALUES (?)').run('  Resume-Filter  ');
      sqlite.prepare('INSERT INTO "search_filters" ("queryText") VALUES (?)').run('Node.js Backend');

      ensureSearchFiltersColumns(sqlite);
      ensureSearchFiltersColumns(sqlite);

      const cols = sqlite.prepare('PRAGMA table_info("search_filters")').all() as Array<{ name: string }>;
      assert.equal(cols.some((c) => c.name === 'isActive'), true);

      const removed = cleanupLegacyResumeFilter(sqlite);
      assert.equal(removed, 1);

      const db = drizzle({ client: sqlite });
      const remaining = db.select().from(searchFilters).all();
      assert.equal(remaining.length, 1);
      assert.equal(remaining[0]?.queryText, 'Node.js Backend');
      assert.equal(remaining[0]?.isActive, true);
    } finally {
      sqlite.close();
    }
  });

  it('creates vacancy_candidates table and indexes and persists candidate records', () => {
    const ctx = createDatabaseContext(':memory:');
    try {
      const indexes = ctx.sqlite
        .prepare('PRAGMA index_list("vacancy_candidates")')
        .all() as Array<{ name: string }>;
      const indexNames = new Set(indexes.map((idx) => idx.name));
      assert.equal(indexNames.has('idx_vacancy_candidates_status_score'), true);
      assert.equal(indexNames.has('idx_vacancy_candidates_published_at'), true);
      assert.equal(indexNames.has('idx_vacancy_candidates_desc_hash'), true);
      assert.equal(CANDIDATE_STATUSES.includes('approval_pending'), true);

      const now = new Date().toISOString();
      ctx.db
        .insert(vacancyCandidates)
        .values({
          vacancyId: '123456',
          searchKey: 'nodejs-1',
          name: 'Senior Node.js Developer',
          companyName: 'Acme Corp',
          url: 'https://hh.ru/vacancy/123456',
          publishedAt: now,
          firstSeenAt: now,
          updatedAt: now,
          fitScore: 91,
          finalScore: 90,
          status: 'scored',
        })
        .run();

      const saved = ctx.db
        .select()
        .from(vacancyCandidates)
        .where(eq(vacancyCandidates.vacancyId, '123456'))
        .get();

      assert.ok(saved);
      assert.equal(saved.status, 'scored');
      assert.equal(saved.hasTest, false);
      assert.equal(saved.letterRequired, false);
      assert.equal(saved.accredited, false);
      assert.equal(saved.finalScore, 90);
    } finally {
      ctx.close();
    }
  });
});

