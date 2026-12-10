import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { describe, it } from 'node:test';
import { createDatabaseContext } from '../src/db/index.ts';
import { ConfigStoreService } from '../src/modules/config-store/index.ts';
import type { IHhHybridService } from '../src/modules/hh-hybrid/index.ts';
import {
  ScraperBridgeService,
  type ScraperBlockedEvent,
  type SpawnFunction,
} from '../src/modules/sniper/scraper-bridge.service.ts';

class MockChildProcess extends EventEmitter {
  public readonly stdout = new EventEmitter();
  public readonly stderr = new EventEmitter();
  public killedWith: string[] = [];

  public kill(signal?: NodeJS.Signals | number): boolean {
    this.killedWith.push(String(signal ?? 'SIGTERM'));
    return true;
  }
}

function createTestConfigStore() {
  const ctx = createDatabaseContext(':memory:');
  const configStore = new ConfigStoreService(ctx.db);
  configStore.ensureDefaults();
  return { configStore, close: () => ctx.close() };
}

describe('ScraperBridgeService', () => {
  it('resolves python executable from SCRAPER_PYTHON, then .venv, then python3 fallback', () => {
    const { configStore, close } = createTestConfigStore();
    try {
      const bridgeMissingVenv = new ScraperBridgeService(configStore, {
        existsSyncFn: () => false,
      });
      assert.equal(bridgeMissingVenv.resolvePythonExecutable(), 'python3');

      const bridgeWithVenv = new ScraperBridgeService(configStore, {
        existsSyncFn: (p) => p.endsWith('.venv/bin/python'),
      });
      assert.ok(
        bridgeWithVenv.resolvePythonExecutable().endsWith('scripts/hh-scraper/.venv/bin/python')
      );

      configStore.set('SCRAPER_PYTHON', '/custom/bin/python3.12');
      assert.equal(
        bridgeWithVenv.resolvePythonExecutable(),
        '/custom/bin/python3.12'
      );
    } finally {
      close();
    }
  });

  it('runSearch parses valid JSONL lines, tolerates extra fields, skips malformed lines, and passes clamped CLI args', async () => {
    const { configStore, close } = createTestConfigStore();
    try {
      let capturedCmd = '';
      let capturedArgs: ReadonlyArray<string> = [];

      const spawnFn: SpawnFunction = (cmd, args) => {
        capturedCmd = cmd;
        capturedArgs = args;
        const child = new MockChildProcess();
        queueMicrotask(() => {
          const validLine = JSON.stringify({
            vacancyId: '140232072',
            name: 'Senior Backend Developer',
            companyId: '9393023',
            companyName: 'Playerok',
            employerRating: '4.7',
            accredited: false,
            trusted: true,
            salaryFrom: 350000,
            salaryTo: null,
            currency: 'RUR',
            gross: false,
            experience: 'between3And6',
            workFormats: ['REMOTE'],
            areaId: '1',
            areaName: 'Москва',
            publishedAt: '2026-12-10T16:44:47.268+03:00',
            responsesCount: 15,
            recruiterOnline: true,
            hasTest: false,
            letterRequired: false,
            closed: false,
            url: 'https://hh.ru/vacancy/140232072',
            extraUnparsedField: 'ignored-gracefully',
          });
          const invalidSchemaLine = JSON.stringify({
            vacancyId: '999',
            name: '',
            url: 'not-a-url',
          });
          child.stdout.emit(
            'data',
            Buffer.from(`${validLine}\n{broken json\n${invalidSchemaLine}\n`, 'utf8')
          );
          child.emit('close', 0);
        });
        return child as unknown as ChildProcess;
      };

      const bridge = new ScraperBridgeService(configStore, {
        spawnFn,
        existsSyncFn: () => false,
        scriptPath: '/opt/app/scripts/hh-scraper/hh_scraper.py',
      });

      const res = await bridge.runSearch(
        {
          queryText: 'Node.js TypeScript',
          excludedWords: 'Junior, Intern',
          areaId: '1',
          schedule: 'remote',
          salaryFrom: 250_000,
        },
        { pages: 10, periodDays: 5 }
      );

      assert.equal(res.error, null);
      assert.equal(res.data?.length, 1);
      assert.equal(res.data?.[0]?.vacancyId, '140232072');
      assert.equal(res.data?.[0]?.recruiterOnline, true);
      assert.equal(capturedCmd, 'python3');
      assert.deepEqual(capturedArgs, [
        '/opt/app/scripts/hh-scraper/hh_scraper.py',
        'search',
        '--text',
        'Node.js TypeScript',
        '--pages',
        '3', // clamped max 3
        '--period',
        '5',
        '--excluded',
        'Junior, Intern',
        '--area',
        '1',
        '--schedule',
        'remote',
        '--salary',
        '250000',
      ]);
    } finally {
      close();
    }
  });

  it('opens 2-hour CircuitBreaker on exit code 2, invokes onBlocked once, and recovers after cooldown', async () => {
    const { configStore, close } = createTestConfigStore();
    try {
      let nowMs = 1_700_000_000_000;
      let spawnCount = 0;
      const blockedEvents: ScraperBlockedEvent[] = [];

      const spawnFn: SpawnFunction = () => {
        spawnCount += 1;
        const child = new MockChildProcess();
        queueMicrotask(() => {
          if (spawnCount === 1) {
            child.stderr.emit(
              'data',
              '[hh_scraper] BLOCKED: Blocked (HTTP 403): HTTP 403\n'
            );
            child.emit('close', 2);
          } else {
            child.stdout.emit(
              'data',
              JSON.stringify({
                vacancyId: '555',
                name: 'TS Dev',
                url: 'https://hh.ru/vacancy/555',
                publishedAt: '2026-12-10T10:00:00.000Z',
              }) + '\n'
            );
            child.emit('close', 0);
          }
        });
        return child as unknown as ChildProcess;
      };

      const bridge = new ScraperBridgeService(configStore, {
        spawnFn,
        existsSyncFn: () => false,
        nowFn: () => nowMs,
        onBlocked: (ev) => {
          blockedEvents.push(ev);
        },
      });

      assert.equal(bridge.canExecute(), true);
      assert.equal(bridge.getCircuitState(), 'CLOSED');

      const blockedRes = await bridge.runSearch({
        queryText: 'Node.js',
        excludedWords: null,
        areaId: null,
        schedule: null,
        salaryFrom: null,
      });

      assert.equal(blockedRes.data, null);
      assert.equal(blockedRes.error, 'SCRAPER_BLOCKED');
      assert.equal(blockedEvents.length, 1);
      assert.equal(blockedEvents[0]?.statusCodeOrExit, 2);
      assert.ok(blockedEvents[0]?.reason.includes('HTTP 403'));
      assert.equal(bridge.canExecute(), false);
      assert.equal(bridge.getCircuitState(), 'OPEN');

      // Before 2 hours: short-circuits without spawning
      nowMs += 60 * 60 * 1000; // +1h
      const openRes = await bridge.runSearch({
        queryText: 'Node.js',
        excludedWords: null,
        areaId: null,
        schedule: null,
        salaryFrom: null,
      });
      assert.equal(openRes.data, null);
      assert.equal(openRes.error, 'SCRAPER_CIRCUIT_OPEN');
      assert.equal(spawnCount, 1);

      // After 2 hours: HALF_OPEN -> succeeds -> CLOSED
      nowMs += 60 * 60 * 1000; // total +2h
      assert.equal(bridge.getCircuitState(), 'HALF_OPEN');
      assert.equal(bridge.canExecute(), true);

      const recoveredRes = await bridge.runSearch({
        queryText: 'Node.js',
        excludedWords: null,
        areaId: null,
        schedule: null,
        salaryFrom: null,
      });
      assert.equal(recoveredRes.error, null);
      assert.equal(recoveredRes.data?.length, 1);
      assert.equal(bridge.getCircuitState(), 'CLOSED');
      assert.equal(spawnCount, 2);
    } finally {
      close();
    }
  });

  it('kills hung subprocess on timeout and returns SCRAPER_TIMEOUT without opening block circuit', async () => {
    const { configStore, close } = createTestConfigStore();
    try {
      const children: MockChildProcess[] = [];
      let blockedCalls = 0;

      const spawnFn: SpawnFunction = () => {
        const child = new MockChildProcess();
        children.push(child);
        // never emits close
        return child as unknown as ChildProcess;
      };

      const bridge = new ScraperBridgeService(configStore, {
        spawnFn,
        existsSyncFn: () => false,
        timeoutMs: 30,
        onBlocked: () => {
          blockedCalls += 1;
        },
      });

      const res = await bridge.runSearch({
        queryText: 'Backend',
        excludedWords: null,
        areaId: null,
        schedule: null,
        salaryFrom: null,
      });

      assert.equal(res.data, null);
      assert.ok(res.error?.startsWith('SCRAPER_TIMEOUT:'));
      assert.deepEqual(children[0]?.killedWith, ['SIGKILL']);
      assert.equal(blockedCalls, 0);
      assert.equal(bridge.getCircuitState(), 'CLOSED');
    } finally {
      close();
    }
  });

  it('fetchDetails chunks IDs in batches of <= 15 and stops immediately on exit code 2', async () => {
    const { configStore, close } = createTestConfigStore();
    try {
      const batches: string[][] = [];
      let blockedCount = 0;

      const spawnFn: SpawnFunction = (_cmd, args) => {
        const idsIdx = args.indexOf('--ids');
        const ids = idsIdx !== -1 ? args[idsIdx + 1]!.split(',') : [];
        batches.push(ids);
        const child = new MockChildProcess();
        queueMicrotask(() => {
          if (batches.length === 1) {
            for (const id of ids) {
              child.stdout.emit(
                'data',
                JSON.stringify({
                  vacancyId: id,
                  name: `Role ${id}`,
                  companyName: 'Corp',
                  salaryText: '200000',
                  descriptionHtml: '<p>Desc</p>',
                  descriptionText: 'Desc',
                  keySkills: ['TypeScript'],
                  archived: false,
                  hasTest: false,
                  letterRequired: false,
                  responsesCount: 5,
                  url: `https://hh.ru/vacancy/${id}`,
                }) + '\n'
              );
            }
            child.emit('close', 0);
          } else {
            child.stderr.emit('data', '[hh_scraper] BLOCKED: captcha marker (hhcaptcha)\n');
            child.emit('close', 2);
          }
        });
        return child as unknown as ChildProcess;
      };

      const bridge = new ScraperBridgeService(configStore, {
        spawnFn,
        existsSyncFn: () => false,
        onBlocked: () => {
          blockedCount += 1;
        },
      });

      const ids = Array.from({ length: 17 }, (_, i) => String(1000 + i));
      ids.push('1000'); // duplicate should be deduplicated
      const res = await bridge.fetchDetails(ids);

      assert.equal(batches.length, 2);
      assert.equal(batches[0]?.length, 15);
      assert.equal(batches[1]?.length, 2);
      assert.equal(res.data, null);
      assert.equal(res.error, 'SCRAPER_BLOCKED');
      assert.equal(blockedCount, 1);
      assert.equal(bridge.getCircuitState(), 'OPEN');
    } finally {
      close();
    }
  });

  it('delegates to hhHybrid in browser search fallback mode without spawning python', async () => {
    const { configStore, close } = createTestConfigStore();
    try {
      configStore.set('SEARCH_SOURCE', 'browser');
      let spawnCount = 0;

      const mockHhHybrid = {
        searchVacancies: async () => ({
          data: {
            items: [
              {
                id: '777',
                name: 'Browser Found Engineer',
                alternate_url: 'https://hh.ru/vacancy/777',
                archived: false,
                has_test: true,
                response_letter_required: true,
                salary: {
                  from: 200_000,
                  to: 300_000,
                  currency: 'RUR',
                  gross: false,
                },
                employer: { id: '99', name: 'BrowserCo' },
              },
            ],
            found: 1,
            page: 0,
            pages: 1,
            per_page: 50,
          },
          error: null,
        }),
        getVacancyDetails: async (vacancyId: string) => ({
          data: {
            vacancy: {
              id: vacancyId,
              name: 'Browser Found Engineer',
              description: '<p>Full desc</p>',
              alternate_url: `https://hh.ru/vacancy/${vacancyId}`,
              archived: false,
              has_test: true,
              response_letter_required: true,
              salary: null,
              employer: { id: '99', name: 'BrowserCo' },
              key_skills: [{ name: 'Node.js' }, { name: 'SQLite' }],
            },
            cleanDescription: 'Full desc',
            salaryText: '200 000 - 300 000 RUR',
          },
          error: null,
        }),
      } as unknown as IHhHybridService;

      const bridge = new ScraperBridgeService(configStore, {
        spawnFn: () => {
          spawnCount += 1;
          throw new Error('Should not spawn Python in browser mode');
        },
        hhHybrid: mockHhHybrid,
        nowFn: () => Date.parse('2026-12-10T12:00:00.000Z'),
      });

      const searchRes = await bridge.runSearch({
        queryText: 'Node.js',
        excludedWords: null,
        areaId: null,
        schedule: null,
        salaryFrom: null,
      });
      assert.equal(searchRes.error, null);
      assert.equal(searchRes.data?.length, 1);
      assert.equal(searchRes.data?.[0]?.vacancyId, '777');
      assert.equal(searchRes.data?.[0]?.companyName, 'BrowserCo');
      assert.equal(searchRes.data?.[0]?.salaryFrom, 200_000);
      assert.equal(searchRes.data?.[0]?.hasTest, true);
      assert.equal(searchRes.data?.[0]?.publishedAt, '2026-12-10T12:00:00.000Z');

      const detailsRes = await bridge.fetchDetails(['777']);
      assert.equal(detailsRes.error, null);
      assert.equal(detailsRes.data?.length, 1);
      assert.deepEqual(detailsRes.data?.[0]?.keySkills, ['Node.js', 'SQLite']);
      assert.equal(detailsRes.data?.[0]?.descriptionText, 'Full desc');
      assert.equal(spawnCount, 0);
    } finally {
      close();
    }
  });
});
