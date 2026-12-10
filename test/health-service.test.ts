import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createDatabaseContext } from '../src/db/index.ts';
import { ConfigStoreService } from '../src/modules/config-store/index.ts';
import {
  HealthServerService,
  readCpuTemperatureC,
  type HealthSnapshot,
} from '../src/modules/health/index.ts';
import { SchedulerService } from '../src/modules/scheduler/index.ts';
import { formatServerHealthReport } from '../src/modules/telegram/telegram-health.handler.ts';

describe('HealthServerService, /health formatting, and snapshots retention', () => {
  it('serves GET /healthz with 200 OK JSON and returns 404 for unknown routes', async () => {
    const dbCtx = createDatabaseContext(':memory:');
    const configStore = new ConfigStoreService(dbCtx.db);
    configStore.ensureDefaults();
    configStore.set('HH_IS_LOGGED_IN', 'true');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hn-health-'));
    const tempFile = path.join(tmpDir, 'temp');
    fs.writeFileSync(tempFile, '51200\n', 'utf8');

    const health = new HealthServerService({
      dbContext: dbCtx,
      configStore,
      host: '127.0.0.1',
      port: 0,
      gitSha: 'abc1234',
      thermalZonePath: tempFile,
      isAwaitingCaptcha: () => false,
    });

    try {
      const started = await health.start();
      assert.equal(started.error, null);
      const port = started.data!;
      assert.ok(port > 0);

      const res = await fetch(`http://127.0.0.1:${port}/healthz`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as HealthSnapshot;
      assert.equal(body.status, 'ok');
      assert.equal(body.gitSha, 'abc1234');
      assert.equal(body.checks.sqliteOk, true);
      assert.equal(body.checks.hhLoggedIn, true);
      assert.equal(body.system.cpuTempC, 51.2);
      assert.ok(body.system.rssMb > 0);

      const notFound = await fetch(`http://127.0.0.1:${port}/missing`);
      assert.equal(notFound.status, 404);

      const html = formatServerHealthReport(body);
      assert.ok(html.includes('abc1234'));
      assert.ok(html.includes('51.2 °C'));
      assert.ok(html.includes('🟢 OK'));
    } finally {
      await health.stop();
      dbCtx.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('reports degraded when awaiting captcha and 503 error when SQLite is closed', async () => {
    const dbCtx = createDatabaseContext(':memory:');
    const configStore = new ConfigStoreService(dbCtx.db);
    configStore.ensureDefaults();

    let awaitingCaptcha = true;
    const health = new HealthServerService({
      dbContext: dbCtx,
      configStore,
      host: '127.0.0.1',
      port: 0,
      gitSha: 'def5678',
      thermalZonePath: '/nonexistent/thermal/file',
      isAwaitingCaptcha: () => awaitingCaptcha,
    });

    try {
      const started = await health.start();
      const port = started.data!;

      const degradedRes = await fetch(`http://127.0.0.1:${port}/healthz`);
      assert.equal(degradedRes.status, 200);
      const degradedBody = (await degradedRes.json()) as HealthSnapshot;
      assert.equal(degradedBody.status, 'degraded');
      assert.equal(degradedBody.checks.awaitingCaptcha, true);
      assert.equal(readCpuTemperatureC('/nonexistent/thermal/file'), null);

      awaitingCaptcha = false;
      dbCtx.close();

      const errorRes = await fetch(`http://127.0.0.1:${port}/healthz`);
      assert.equal(errorRes.status, 503);
      const errorBody = (await errorRes.json()) as HealthSnapshot;
      assert.equal(errorBody.status, 'error');
      assert.equal(errorBody.checks.sqliteOk, false);
    } finally {
      await health.stop();
    }
  });

  it('prunes Playwright snapshots older than 3 days in runStorageRetentionJob', async () => {
    const dbCtx = createDatabaseContext(':memory:');
    const configStore = new ConfigStoreService(dbCtx.db);
    configStore.ensureDefaults();

    const tmpSnapshots = fs.mkdtempSync(path.join(os.tmpdir(), 'hn-snaps-'));
    const oldFile = path.join(tmpSnapshots, 'old-error.png');
    const freshFile = path.join(tmpSnapshots, 'fresh-error.png');
    fs.writeFileSync(oldFile, 'old');
    fs.writeFileSync(freshFile, 'fresh');

    const fiveDaysAgo = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000);
    fs.utimesSync(oldFile, fiveDaysAgo, fiveDaysAgo);

    const scheduler = new SchedulerService(
      configStore,
      dbCtx.db,
      {} as never,
      {} as never,
      {} as never
    );

    try {
      await scheduler.runStorageRetentionJob(tmpSnapshots);
      assert.equal(fs.existsSync(oldFile), false);
      assert.equal(fs.existsSync(freshFile), true);
    } finally {
      dbCtx.close();
      fs.rmSync(tmpSnapshots, { recursive: true, force: true });
    }
  });

  it('returns 503 error with checks.ready === false when isReady returns false, and 200 ok when ready becomes true', async () => {
    const dbCtx = createDatabaseContext(':memory:');
    const configStore = new ConfigStoreService(dbCtx.db);
    configStore.ensureDefaults();

    let ready = false;
    const health = new HealthServerService({
      dbContext: dbCtx,
      configStore,
      host: '127.0.0.1',
      port: 0,
      gitSha: 'ready123',
      thermalZonePath: '/nonexistent/thermal/file',
      isReady: () => ready,
    });

    try {
      const started = await health.start();
      assert.equal(started.error, null);
      const port = started.data!;

      const unreadyRes = await fetch(`http://127.0.0.1:${port}/healthz`);
      assert.equal(unreadyRes.status, 503);
      const unreadyBody = (await unreadyRes.json()) as HealthSnapshot;
      assert.equal(unreadyBody.status, 'error');
      assert.equal(unreadyBody.checks.ready, false);
      assert.equal(unreadyBody.checks.sqliteOk, true);

      ready = true;
      const readyRes = await fetch(`http://127.0.0.1:${port}/healthz`);
      assert.equal(readyRes.status, 200);
      const readyBody = (await readyRes.json()) as HealthSnapshot;
      assert.equal(readyBody.status, 'ok');
      assert.equal(readyBody.checks.ready, true);
    } finally {
      await health.stop();
      dbCtx.close();
    }
  });
});

