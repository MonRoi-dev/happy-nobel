import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createDatabaseContext } from '../src/db/index.ts';
import { applicationRecords } from '../src/db/schema.ts';
import {
  ConfigStoreService,
  type AppSettingKey,
  type IConfigStore,
  type SafeResult,
} from '../src/modules/config-store/config-store.service.ts';
import {
  AccountActionGovernor,
  type AccountActionGovernorDeps,
} from '../src/modules/sniper/account-action-governor.ts';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

function createHarness(
  initialNowIso = '2026-12-10T07:05:00Z',
  overrides: Partial<Omit<AccountActionGovernorDeps, 'configStore' | 'db' | 'nowFn'>> = {}
) {
  const dbCtx = createDatabaseContext(':memory:');
  const configStore = new ConfigStoreService(dbCtx.db);
  configStore.ensureDefaults();

  let nowMs = Date.parse(initialNowIso);
  const nowFn = () => nowMs;

  const governor = new AccountActionGovernor({
    configStore,
    db: dbCtx.db,
    nowFn,
    randomFn: () => 0,
    ...overrides,
  });

  return {
    db: dbCtx.db,
    configStore,
    governor,
    getNow: () => nowMs,
    setNow: (isoOrMs: string | number) => {
      nowMs = typeof isoOrMs === 'string' ? Date.parse(isoOrMs) : isoOrMs;
    },
    advanceMs: (deltaMs: number) => {
      nowMs += deltaMs;
    },
    createAnotherGovernor: (
      extra: Partial<Omit<AccountActionGovernorDeps, 'configStore' | 'db' | 'nowFn'>> = {}
    ) =>
      new AccountActionGovernor({
        configStore,
        db: dbCtx.db,
        nowFn,
        randomFn: () => 0,
        ...overrides,
        ...extra,
      }),
    cleanup: () => dbCtx.close(),
  };
}

function insertApplicationRecord(
  db: ReturnType<typeof createDatabaseContext>['db'],
  vacancyId: string,
  status: string,
  appliedAtIso: string
) {
  db.insert(applicationRecords)
    .values({
      vacancyId,
      companyName: 'Acme Corp',
      positionTitle: 'Backend Engineer',
      salaryText: '200 000 RUB',
      vacancyUrl: `https://hh.ru/vacancy/${vacancyId}`,
      coverLetter: 'Hello',
      status,
      isNotified: false,
      appliedAt: appliedAtIso,
      updatedAt: appliedAtIso,
    })
    .run();
}

describe('AccountActionGovernor', () => {
  it('enforces single-action mutex and clears activeAction even when fn throws', async () => {
    const h = createHarness();
    try {
      let releaseFirst: () => void = () => {};
      const firstBarrier = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });

      const firstPromise = h.governor.run('apply', async () => {
        assert.equal(h.governor.getStatus().activeAction, 'apply');
        await firstBarrier;
        return 'applied-1';
      });

      // Synchronously after starting firstPromise, activeAction must block concurrent actions
      assert.equal(h.governor.getStatus().activeAction, 'apply');
      assert.deepEqual(h.governor.canRun('apply'), { allowed: false, reason: 'busy' });

      const concurrentRes = await h.governor.run('apply', async () => 'should-not-run');
      assert.deepEqual(concurrentRes, {
        executed: false,
        deferred: true,
        reason: 'busy',
      });

      const concurrentSync = await h.governor.run('sync_unread', async () => 'should-not-run');
      assert.deepEqual(concurrentSync, {
        executed: false,
        deferred: true,
        reason: 'busy',
      });

      releaseFirst();
      const firstRes = await firstPromise;
      assert.deepEqual(firstRes, { executed: true, result: 'applied-1' });
      assert.equal(h.governor.getStatus().activeAction, null);

      // Failure path clears activeAction in finally
      h.advanceMs(30 * MINUTE_MS);
      await assert.rejects(
        () =>
          h.governor.run('sync_unread', async () => {
            assert.equal(h.governor.getStatus().activeAction, 'sync_unread');
            throw new Error('network boom');
          }),
        /network boom/
      );
      assert.equal(h.governor.getStatus().activeAction, null);
    } finally {
      h.cleanup();
    }
  });

  it('enforces global 20-60s gap and 20 actions/hour global cap', async () => {
    // randomFn = () => 0.5 -> minGlobalGap [20s, 60s] yields 40_000 ms
    const h = createHarness('2026-12-10T07:05:00Z', {
      randomFn: () => 0.5,
    });
    try {
      const r1 = await h.governor.run('login_check', async () => 1);
      assert.deepEqual(r1, { executed: true, result: 1 });

      // 10s later -> still inside 40s global gap
      h.advanceMs(10_000);
      const blockedGap = h.governor.canRun('sync_unread');
      assert.deepEqual(blockedGap, {
        allowed: false,
        reason: 'global_gap',
        retryAfterMs: 30_000,
      });

      const deferredRun = await h.governor.run('sync_unread', async () => 'nope');
      assert.deepEqual(deferredRun, {
        executed: false,
        deferred: true,
        reason: 'global_gap',
        retryAfterMs: 30_000,
      });

      // Advance remaining 30s -> allowed again; run 19 more actions spaced by 40s (total 20 in <15m)
      h.advanceMs(30_000);
      for (let i = 2; i <= 20; i += 1) {
        const res = await h.governor.run('login_check', async () => i);
        assert.equal(res.executed, true);
        h.advanceMs(40_000);
      }

      assert.equal(h.governor.getStatus().actionsLastHour, 20);
      assert.equal(h.governor.getStatus().maxActionsPerHour, 20);

      // 21st action after global gap passes must hit global_hourly_limit
      const capDecision = h.governor.canRun('login_check');
      assert.equal(capDecision.allowed, false);
      if (!capDecision.allowed) {
        assert.equal(capDecision.reason, 'global_hourly_limit');
        assert.ok((capDecision.retryAfterMs ?? 0) > 0);
      }

      // Advance so 1 full hour has elapsed since the very first action
      const firstActionTime = Date.parse('2026-12-10T07:05:00Z');
      h.setNow(firstActionTime + HOUR_MS);
      assert.equal(h.governor.canRun('login_check').allowed, true);
    } finally {
      h.cleanup();
    }
  });

  it('enforces Europe/Moscow timezone work hours (10-19) and work days (1-5)', async () => {
    const h = createHarness('2026-12-10T06:59:00Z'); // 09:59 MSK Thu
    try {
      assert.equal(h.governor.getStatus().inWorkHours, false);
      assert.deepEqual(h.governor.canRun('apply'), {
        allowed: false,
        reason: 'outside_work_hours',
      });

      // 10:05 MSK Thu -> allowed
      h.setNow('2026-12-10T07:05:00Z');
      assert.equal(h.governor.getStatus().inWorkHours, true);
      assert.deepEqual(h.governor.canRun('apply'), { allowed: true });

      // 18:59 MSK Thu -> allowed
      h.setNow('2026-12-10T15:59:00Z');
      assert.equal(h.governor.getStatus().inWorkHours, true);
      assert.deepEqual(h.governor.canRun('apply'), { allowed: true });

      // 19:00 MSK Thu -> rejected (end bound is exclusive)
      h.setNow('2026-12-10T16:00:00Z');
      assert.equal(h.governor.getStatus().inWorkHours, false);
      assert.deepEqual(h.governor.canRun('apply'), {
        allowed: false,
        reason: 'outside_work_hours',
      });

      // Saturday 12:00 MSK -> rejected
      h.setNow('2026-12-12T09:00:00Z');
      assert.equal(h.governor.getStatus().inWorkHours, false);
      assert.deepEqual(h.governor.canRun('apply'), {
        allowed: false,
        reason: 'outside_work_hours',
      });

      // Sunday 12:00 MSK -> rejected
      h.setNow('2026-12-13T09:00:00Z');
      assert.equal(h.governor.getStatus().inWorkHours, false);
      assert.deepEqual(h.governor.canRun('apply'), {
        allowed: false,
        reason: 'outside_work_hours',
      });

      // Comma-separated work days: Monday, Wednesday, Friday only
      h.configStore.set('SNIPER_WORK_DAYS', '1,3,5');
      h.setNow('2026-12-10T09:00:00Z'); // Thu (4) 12:00 MSK -> rejected
      assert.deepEqual(h.governor.canRun('apply'), {
        allowed: false,
        reason: 'outside_work_hours',
      });
      h.setNow('2026-12-11T09:00:00Z'); // Fri (5) 12:00 MSK -> allowed
      assert.deepEqual(h.governor.canRun('apply'), { allowed: true });
    } finally {
      h.cleanup();
    }
  });

  it('enforces apply spacing (12-25m), hourly apply cap (3/hr), and daily apply cap (20/day)', async () => {
    const h = createHarness('2026-12-10T07:05:00Z', {
      randomFn: () => 0, // minApplyGapMs = 12m, minGlobalGapMs = 20s
    });
    try {
      // Apply #1 at 10:05 MSK
      const a1 = await h.governor.run('apply', async () => 'ok-1');
      assert.deepEqual(a1, { executed: true, result: 'ok-1' });

      // 5m later -> global gap passed, but apply_gap remains (7m)
      h.advanceMs(5 * MINUTE_MS);
      assert.deepEqual(h.governor.canRun('apply'), {
        allowed: false,
        reason: 'apply_gap',
        retryAfterMs: 7 * MINUTE_MS,
      });

      // 7m more -> 12m elapsed -> Apply #2 at 10:17 MSK
      h.advanceMs(7 * MINUTE_MS);
      const a2 = await h.governor.run('apply', async () => 'ok-2');
      assert.deepEqual(a2, { executed: true, result: 'ok-2' });

      // 12m later -> Apply #3 at 10:29 MSK
      h.advanceMs(12 * MINUTE_MS);
      const a3 = await h.governor.run('apply', async () => 'ok-3');
      assert.deepEqual(a3, { executed: true, result: 'ok-3' });
      assert.equal(h.governor.getStatus().hourlyApplied, 3);

      // 12m later (10:41 MSK) -> gap passed, but 3 applies in last hour -> apply_hourly_limit
      h.advanceMs(12 * MINUTE_MS);
      const hourlyDecision = h.governor.canRun('apply');
      assert.equal(hourlyDecision.allowed, false);
      if (!hourlyDecision.allowed) {
        assert.equal(hourlyDecision.reason, 'apply_hourly_limit');
        assert.equal(hourlyDecision.retryAfterMs, 24 * MINUTE_MS);
      }

      // Advance to 11:05 MSK (1 hour after Apply #1) -> Apply #4 allowed
      h.setNow('2026-12-10T08:05:00Z');
      const a4 = await h.governor.run('apply', async () => 'ok-4');
      assert.deepEqual(a4, { executed: true, result: 'ok-4' });
    } finally {
      h.cleanup();
    }

    // Daily limit test combining DB records + timezone boundary + status filtering
    const hDaily = createHarness('2026-12-10T07:05:00Z', {
      minGlobalGapMs: [0, 0],
      minApplyGapMs: [0, 0],
    });
    try {
      // Non-applied statuses and yesterday's MSK rows must NOT count toward today's 20 limit
      insertApplicationRecord(hDaily.db, 'ignored-pending', 'pending_approval', '2026-12-10T06:00:00Z');
      insertApplicationRecord(hDaily.db, 'ignored-skipped', 'skipped_low_score', '2026-12-10T06:05:00Z');
      insertApplicationRecord(hDaily.db, 'ignored-ext', 'applied_external', '2026-12-10T06:10:00Z');
      // 2026-12-09T20:59:59Z = 2026-12-09 23:59:59 MSK (yesterday!)
      insertApplicationRecord(hDaily.db, 'yesterday-msk', 'response', '2026-12-09T20:59:59Z');

      // 18 real HH applications today (including 2026-12-09T21:00:00Z = 00:00:00 MSK today)
      insertApplicationRecord(hDaily.db, 'today-midnight-msk', 'response', '2026-12-09T21:00:00Z');
      for (let i = 1; i <= 17; i += 1) {
        const statuses = ['response', 'invitation', 'discard', 'viewed'] as const;
        insertApplicationRecord(
          hDaily.db,
          `db-app-${i}`,
          statuses[i % statuses.length]!,
          '2026-12-10T05:00:00Z'
        );
      }

      assert.equal(hDaily.governor.getStatus().todayApplied, 18);

      // Raise hourly cap slightly so we can hit daily cap cleanly via DB records
      hDaily.configStore.set('SNIPER_HOURLY_LIMIT', '10');

      const r19 = await hDaily.governor.run('apply', async () => {
        insertApplicationRecord(hDaily.db, 'db-app-19', 'response', '2026-12-10T07:05:00Z');
        return 19;
      });
      assert.equal(r19.executed, true);
      const r20 = await hDaily.governor.run('apply', async () => {
        insertApplicationRecord(hDaily.db, 'db-app-20', 'response', '2026-12-10T07:05:00Z');
        return 20;
      });
      assert.equal(r20.executed, true);

      assert.equal(hDaily.governor.getStatus().todayApplied, 20);
      assert.deepEqual(hDaily.governor.canRun('apply'), {
        allowed: false,
        reason: 'apply_daily_limit',
      });
    } finally {
      hDaily.cleanup();
    }

    // Dry/mock run daily limit test (no DB inserts; tracked via applyTimestamps across workday)
    const hMockDaily = createHarness('2026-12-10T07:05:00Z', {
      minGlobalGapMs: [0, 0],
      minApplyGapMs: [0, 0],
    });
    try {
      for (let i = 1; i <= 20; i += 1) {
        const res = await hMockDaily.governor.run('apply', async () => i);
        assert.equal(res.executed, true, `mock apply #${i} should succeed`);
        hMockDaily.advanceMs(20 * MINUTE_MS); // 20 applies * 20m = 10:05..16:45 MSK, max 3/hr
      }

      assert.equal(hMockDaily.governor.getStatus().todayApplied, 20);
      assert.deepEqual(hMockDaily.governor.canRun('apply'), {
        allowed: false,
        reason: 'apply_daily_limit',
      });
    } finally {
      hMockDaily.cleanup();
    }
  });

  it('recordCaptchaTriggered and recordCaptchaResolved block apply for 6h and halve tomorrow budget', async () => {
    const h = createHarness('2026-12-10T07:05:00Z', {
      minGlobalGapMs: [0, 0],
      minApplyGapMs: [0, 0],
    });
    try {
      h.configStore.set('SNIPER_HOURLY_LIMIT', '20');
      h.governor.recordCaptchaTriggered();

      const statusDay1 = h.governor.getStatus();
      assert.equal(statusDay1.isBudgetHalvedToday, false);
      assert.equal(statusDay1.effectiveDailyLimit, 20);
      assert.equal(statusDay1.captchaCooldownUntil, Date.parse('2026-12-10T13:05:00Z'));

      // Blocked during 6h cooldown
      assert.deepEqual(h.governor.canRun('apply'), {
        allowed: false,
        reason: 'captcha_cooldown',
        retryAfterMs: 6 * HOUR_MS,
      });

      // 10m later user solves captcha -> cooldown resets to 6h from resolution time
      h.advanceMs(10 * MINUTE_MS);
      h.governor.recordCaptchaResolved();
      assert.deepEqual(h.governor.canRun('apply'), {
        allowed: false,
        reason: 'captcha_cooldown',
        retryAfterMs: 6 * HOUR_MS,
      });

      // 5h59m after resolution -> still blocked
      h.advanceMs(6 * HOUR_MS - MINUTE_MS);
      assert.deepEqual(h.governor.canRun('apply'), {
        allowed: false,
        reason: 'captcha_cooldown',
        retryAfterMs: MINUTE_MS,
      });

      // 6h after resolution (16:15 MSK, still inside 10-19) -> allowed again!
      h.advanceMs(MINUTE_MS);
      assert.deepEqual(h.governor.canRun('apply'), { allowed: true });

      // Tomorrow (2026-12-11 10:05 MSK): daily budget must be halved (20 -> 10)
      h.setNow('2026-12-11T07:05:00Z');
      const statusDay2 = h.governor.getStatus();
      assert.equal(statusDay2.isBudgetHalvedToday, true);
      assert.equal(statusDay2.effectiveDailyLimit, 10);
      assert.equal(statusDay2.captchaCooldownUntil, null);

      for (let i = 1; i <= 10; i += 1) {
        const res = await h.governor.run('apply', async () => i);
        assert.equal(res.executed, true, `apply #${i} should succeed within halved limit 10`);
      }

      assert.deepEqual(h.governor.canRun('apply'), {
        allowed: false,
        reason: 'apply_daily_limit',
      });

      // Next Monday (2026-12-14 10:05 MSK): budget is back to 20
      h.setNow('2026-12-14T07:05:00Z');
      const statusLater = h.governor.getStatus();
      assert.equal(statusLater.isBudgetHalvedToday, false);
      assert.equal(statusLater.effectiveDailyLimit, 20);
      assert.deepEqual(h.governor.canRun('apply'), { allowed: true });
    } finally {
      h.cleanup();
    }
  });

  it('enforces day vs night cadences for sync_negotiations (45m/180m), sync_unread (20m/60m), and bump_resume (240m)', async () => {
    const h = createHarness('2026-12-10T04:59:00Z', {
      minGlobalGapMs: [0, 0],
    });
    try {
      // 07:59 MSK -> nighttime
      assert.equal(h.governor.isDaytime(), false);
      assert.equal(h.governor.getStatus().isDaytime, false);

      // 08:00 MSK -> daytime
      h.setNow('2026-12-10T05:00:00Z');
      assert.equal(h.governor.isDaytime(), true);

      // 21:59 MSK -> daytime
      h.setNow('2026-12-10T18:59:00Z');
      assert.equal(h.governor.isDaytime(), true);

      // 22:00 MSK -> nighttime
      h.setNow('2026-12-10T19:00:00Z');
      assert.equal(h.governor.isDaytime(), false);

      // Daytime tests starting 10:00 MSK
      h.setNow('2026-12-10T07:00:00Z');
      assert.equal((await h.governor.run('sync_negotiations', async () => 'n1')).executed, true);
      assert.equal((await h.governor.run('sync_unread', async () => 'u1')).executed, true);
      assert.equal((await h.governor.run('bump_resume', async () => 'b1')).executed, true);

      // 19m later -> sync_unread still on 20m day cooldown
      h.advanceMs(19 * MINUTE_MS);
      assert.deepEqual(h.governor.canRun('sync_unread'), {
        allowed: false,
        reason: 'sync_unread_cooldown',
        retryAfterMs: MINUTE_MS,
      });
      // 1m more (20m total) -> sync_unread allowed
      h.advanceMs(MINUTE_MS);
      assert.deepEqual(h.governor.canRun('sync_unread'), { allowed: true });

      // Failed sync_unread still updates lastSyncUnreadAt so broken loops don't hammer
      await assert.rejects(
        () =>
          h.governor.run('sync_unread', async () => {
            throw new Error('temporary failure');
          }),
        /temporary failure/
      );
      assert.deepEqual(h.governor.canRun('sync_unread'), {
        allowed: false,
        reason: 'sync_unread_cooldown',
        retryAfterMs: 20 * MINUTE_MS,
      });

      // sync_negotiations day cooldown: at +44m blocked (1m remaining), at +45m allowed
      h.setNow('2026-12-10T07:44:00Z');
      assert.deepEqual(h.governor.canRun('sync_negotiations'), {
        allowed: false,
        reason: 'sync_negotiations_cooldown',
        retryAfterMs: MINUTE_MS,
      });
      h.advanceMs(MINUTE_MS);
      assert.deepEqual(h.governor.canRun('sync_negotiations'), { allowed: true });

      // bump_resume 240m cooldown
      h.setNow('2026-12-10T10:59:00Z'); // +239m
      assert.deepEqual(h.governor.canRun('bump_resume'), {
        allowed: false,
        reason: 'bump_resume_cooldown',
        retryAfterMs: MINUTE_MS,
      });
      h.advanceMs(MINUTE_MS); // +240m
      assert.deepEqual(h.governor.canRun('bump_resume'), { allowed: true });

      // Nighttime intervals starting 22:00 MSK
      h.setNow('2026-12-10T19:00:00Z');
      assert.equal(h.governor.isDaytime(), false);
      assert.equal((await h.governor.run('sync_negotiations', async () => 'n-night')).executed, true);
      assert.equal((await h.governor.run('sync_unread', async () => 'u-night')).executed, true);

      // +59m -> sync_unread night cooldown is 60m (1m left)
      h.advanceMs(59 * MINUTE_MS);
      assert.deepEqual(h.governor.canRun('sync_unread'), {
        allowed: false,
        reason: 'sync_unread_cooldown',
        retryAfterMs: MINUTE_MS,
      });
      h.advanceMs(MINUTE_MS);
      assert.deepEqual(h.governor.canRun('sync_unread'), { allowed: true });

      // +179m from 22:00 MSK -> sync_negotiations night cooldown is 180m (1m left)
      h.setNow(Date.parse('2026-12-10T19:00:00Z') + 179 * MINUTE_MS);
      assert.deepEqual(h.governor.canRun('sync_negotiations'), {
        allowed: false,
        reason: 'sync_negotiations_cooldown',
        retryAfterMs: MINUTE_MS,
      });
      h.advanceMs(MINUTE_MS);
      assert.deepEqual(h.governor.canRun('sync_negotiations'), { allowed: true });
    } finally {
      h.cleanup();
    }
  });

  it('persists pacing, cooldowns, and halvedBudgetDateKey across governor restarts and tolerates corrupt JSON', async () => {
    const h = createHarness('2026-12-10T07:05:00Z', {
      randomFn: () => 0,
    });
    try {
      const r1 = await h.governor.run('apply', async () => 'first');
      assert.equal(r1.executed, true);
      h.governor.recordCaptchaTriggered();

      const expectedNextApply = Date.parse('2026-12-10T07:05:00Z') + 12 * MINUTE_MS;
      const expectedCooldown = Date.parse('2026-12-10T07:05:00Z') + 6 * HOUR_MS;

      // Advance 1 minute and spin up a brand new governor instance sharing the same DB/configStore
      h.advanceMs(MINUTE_MS);
      const restartedGovernor = h.createAnotherGovernor();

      const status = restartedGovernor.getStatus();
      assert.equal(status.nextApplyAllowedAt, expectedNextApply);
      assert.equal(status.captchaCooldownUntil, expectedCooldown);
      assert.equal(status.actionsLastHour, 1);
      assert.equal(status.hourlyApplied, 1);
      assert.equal(status.todayApplied, 1);

      assert.deepEqual(restartedGovernor.canRun('apply'), {
        allowed: false,
        reason: 'captcha_cooldown',
        retryAfterMs: 6 * HOUR_MS - MINUTE_MS,
      });

      // Next day: restarted instance still enforces halved daily budget (20 -> 10)
      h.setNow('2026-12-11T07:05:00Z');
      const nextDayRestarted = h.createAnotherGovernor();
      assert.equal(nextDayRestarted.getStatus().isBudgetHalvedToday, true);
      assert.equal(nextDayRestarted.getStatus().effectiveDailyLimit, 10);

      // Corrupt JSON in GOVERNOR_STATE_JSON does not throw
      h.configStore.set('GOVERNOR_STATE_JSON', '{"actionTimestamps": "invalid"}');
      const recovered = h.createAnotherGovernor();
      assert.equal(recovered.getStatus().actionsLastHour, 0);
      assert.deepEqual(recovered.canRun('apply'), { allowed: true });
    } finally {
      h.cleanup();
    }
  });

  it('defers all actions when isOtpLoginActive returns true and defers non-login actions when awaiting captcha', async () => {
    let otpActive = true;
    let awaitingCaptcha = false;

    const h = createHarness('2026-12-10T07:05:00Z', {
      isOtpLoginActive: () => otpActive,
      isAwaitingCaptcha: () => awaitingCaptcha,
      minGlobalGapMs: [0, 0],
    });
    try {
      for (const action of [
        'apply',
        'sync_negotiations',
        'sync_unread',
        'bump_resume',
        'login_check',
      ] as const) {
        assert.deepEqual(h.governor.canRun(action), {
          allowed: false,
          reason: 'otp_login_active',
        });
        const res = await h.governor.run(action, async () => 'nope');
        assert.deepEqual(res, {
          executed: false,
          deferred: true,
          reason: 'otp_login_active',
        });
      }

      otpActive = false;
      awaitingCaptcha = true;

      for (const action of ['apply', 'sync_negotiations', 'sync_unread', 'bump_resume'] as const) {
        assert.deepEqual(h.governor.canRun(action), {
          allowed: false,
          reason: 'captcha_active',
        });
      }

      // login_check remains allowed during captcha wait
      assert.deepEqual(h.governor.canRun('login_check'), { allowed: true });
      const loginRes = await h.governor.run('login_check', async () => 'logged-in');
      assert.deepEqual(loginRes, { executed: true, result: 'logged-in' });
    } finally {
      h.cleanup();
    }
  });

  it('falls back to individual configStore getters when getSniperConfig is omitted', async () => {
    const dbCtx = createDatabaseContext(':memory:');
    try {
      const storeMap = new Map<string, string>([
        ['DAILY_LIMIT', '12'],
        ['SNIPER_HOURLY_LIMIT', '4'],
        ['SNIPER_WORK_HOURS', '09-18'],
        ['SNIPER_WORK_DAYS', '1-5'],
        ['SNIPER_TZ', 'Europe/Moscow'],
      ]);
      const minimalConfigStore = {
        get: (key: AppSettingKey): SafeResult<string> => ({
          data: storeMap.get(key) ?? null,
          error: null,
        }),
        set: (key: AppSettingKey, rawValue: string): SafeResult<string> => {
          storeMap.set(key, rawValue);
          return { data: rawValue, error: null };
        },
        getDailyLimit: (): SafeResult<number> => ({
          data: Number.parseInt(storeMap.get('DAILY_LIMIT') ?? '20', 10),
          error: null,
        }),
      } as unknown as IConfigStore;

      // 09:30 MSK Thu -> allowed because SNIPER_WORK_HOURS is 09-18
      const governor = new AccountActionGovernor({
        configStore: minimalConfigStore,
        db: dbCtx.db,
        nowFn: () => Date.parse('2026-12-10T06:30:00Z'),
      });

      const status = governor.getStatus();
      assert.equal(status.effectiveDailyLimit, 12);
      assert.equal(status.hourlyLimit, 4);
      assert.equal(status.inWorkHours, true);
      assert.deepEqual(governor.canRun('apply'), { allowed: true });
    } finally {
      dbCtx.close();
    }
  });

  it('recordCaptchaResolved preserves halvedBudgetDateKey across midnight boundary', async () => {
    // 2026-12-10 23:55 MSK = 2026-12-10T20:55:00Z -> tomorrow in MSK is 2026-12-11
    const h = createHarness('2026-12-10T20:55:00Z', {
      minGlobalGapMs: [0, 0],
      minApplyGapMs: [0, 0],
    });
    try {
      h.governor.recordCaptchaTriggered();

      // Resolved 10 minutes later at 2026-12-11 00:05 MSK (2026-12-10T21:05:00Z)
      h.setNow('2026-12-10T21:05:00Z');
      h.governor.recordCaptchaResolved();

      // At 2026-12-11 10:05 MSK (after 6h cooldown), 2026-12-11 itself must be halved (20 -> 10)
      h.setNow('2026-12-11T07:05:00Z');
      const day11Status = h.governor.getStatus();
      assert.equal(day11Status.isBudgetHalvedToday, true);
      assert.equal(day11Status.effectiveDailyLimit, 10);

      // Next workday (2026-12-14 10:05 MSK) is NOT halved, and 2026-12-12 was NOT shifted-halved either
      h.setNow('2026-12-12T07:05:00Z');
      const day12Status = h.governor.getStatus();
      assert.equal(day12Status.isBudgetHalvedToday, false);
      assert.equal(day12Status.effectiveDailyLimit, 20);
    } finally {
      h.cleanup();
    }
  });
});
