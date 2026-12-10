import { execSync } from 'node:child_process';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseContext } from '../../db/index.ts';
import { createLogger } from '../../utils/logger.ts';
import type { IConfigStore, SafeResult } from '../config-store/index.ts';
import { resolveEffectiveLlmConfig } from '../llm/index.ts';

const logger = createLogger('Health');

export type HealthStatusLevel = 'ok' | 'degraded' | 'error';

export interface HealthSnapshot {
  readonly status: HealthStatusLevel;
  readonly gitSha: string;
  readonly uptimeSec: number;
  readonly timestamp: string;
  readonly checks: {
    readonly sqliteOk: boolean;
    readonly sqliteLatencyMs: number;
    readonly ready: boolean;
    readonly telegramRunning: boolean;
    readonly hhLoggedIn: boolean;
    readonly autoApplyEnabled: boolean;
    readonly awaitingCaptcha: boolean;
    readonly llmProvider: 'cloud' | 'local';
    readonly llmModel: string;
  };
  readonly system: {
    readonly rssMb: number;
    readonly heapUsedMb: number;
    readonly loadAvg1m: number;
    readonly cpuTempC: number | null;
    readonly diskFreeGb: number | null;
  };
}

export interface HealthServerDeps {
  readonly dbContext: DatabaseContext;
  readonly configStore: IConfigStore;
  readonly isAwaitingCaptcha?: () => boolean;
  readonly isTelegramRunning?: () => boolean;
  readonly isReady?: () => boolean;
  readonly host?: string;
  readonly port?: number;
  readonly thermalZonePath?: string;
  readonly gitSha?: string;
}

export interface IHealthServerService {
  start(): Promise<SafeResult<number>>;
  stop(): Promise<void>;
  getSnapshot(): HealthSnapshot;
  getBoundPort(): number | null;
}

export function readCpuTemperatureC(
  thermalZonePath = '/sys/class/thermal/thermal_zone0/temp'
): number | null {
  try {
    const raw = fs.readFileSync(thermalZonePath, 'utf8').trim();
    const milliC = Number.parseInt(raw, 10);
    if (!Number.isFinite(milliC) || milliC <= 0) {
      return null;
    }
    return Math.round((milliC / 1000) * 10) / 10;
  } catch {
    return null;
  }
}

export function pruneOldPlaywrightSnapshots(
  snapshotsDir = path.resolve(process.cwd(), 'logs', 'snapshots'),
  maxAgeDays = 3
): number {
  try {
    if (!fs.existsSync(snapshotsDir)) {
      return 0;
    }
    const cutoffMs = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
    let removed = 0;
    for (const entry of fs.readdirSync(snapshotsDir)) {
      const fullPath = path.join(snapshotsDir, entry);
      const stat = fs.statSync(fullPath);
      if (stat.isFile() && stat.mtimeMs < cutoffMs) {
        fs.unlinkSync(fullPath);
        removed += 1;
      }
    }
    return removed;
  } catch {
    return 0;
  }
}

export function readRootDiskFreeGb(targetPath = process.cwd()): number | null {
  try {
    const stats = fs.statfsSync(targetPath);
    const freeBytes = Number(stats.bavail) * Number(stats.bsize);
    if (!Number.isFinite(freeBytes) || freeBytes < 0) {
      return null;
    }
    return Math.round((freeBytes / (1024 * 1024 * 1024)) * 100) / 100;
  } catch {
    return null;
  }
}

function detectGitSha(): string {
  const envSha = process.env.GIT_SHA?.trim();
  if (envSha) {
    return envSha.slice(0, 12);
  }
  try {
    return execSync('git rev-parse --short HEAD', {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    }).trim();
  } catch {
    return 'unknown';
  }
}

export class HealthServerService implements IHealthServerService {
  private readonly deps: HealthServerDeps;
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly gitSha: string;
  private readonly thermalZonePath: string;
  private server: http.Server | null = null;
  private boundPort: number | null = null;

  constructor(deps: HealthServerDeps) {
    this.deps = deps;
    this.host = deps.host ?? process.env.HEALTH_HOST ?? '127.0.0.1';
    const envPort = Number.parseInt(process.env.HEALTH_PORT ?? '3100', 10);
    this.requestedPort = deps.port ?? (Number.isInteger(envPort) && envPort >= 0 ? envPort : 3100);
    this.gitSha = deps.gitSha ?? detectGitSha();
    this.thermalZonePath = deps.thermalZonePath ?? '/sys/class/thermal/thermal_zone0/temp';
  }

  public getBoundPort(): number | null {
    return this.boundPort;
  }

  public getSnapshot(): HealthSnapshot {
    const dbStart = performance.now();
    let sqliteOk = false;
    try {
      const row = this.deps.dbContext.sqlite.prepare('SELECT 1 AS ok').get() as { ok?: number } | undefined;
      sqliteOk = row?.ok === 1;
    } catch {
      sqliteOk = false;
    }
    const sqliteLatencyMs = Math.round((performance.now() - dbStart) * 100) / 100;

    const ready = this.deps.isReady?.() ?? true;
    const hhLoggedIn = this.deps.configStore.get('HH_IS_LOGGED_IN').data === 'true';
    const autoApplyEnabled = this.deps.configStore.get('AUTO_APPLY_ENABLED').data === 'true';
    const awaitingCaptcha = this.deps.isAwaitingCaptcha?.() ?? false;
    const telegramRunning = this.deps.isTelegramRunning?.() ?? true;
    const effectiveLlm = resolveEffectiveLlmConfig(this.deps.configStore);

    const mem = process.memoryUsage();
    const rssMb = Math.round((mem.rss / (1024 * 1024)) * 10) / 10;
    const heapUsedMb = Math.round((mem.heapUsed / (1024 * 1024)) * 10) / 10;
    const loadAvg1m = Math.round((os.loadavg()[0] ?? 0) * 100) / 100;
    const cpuTempC = readCpuTemperatureC(this.thermalZonePath);
    const diskFreeGb = readRootDiskFreeGb();

    let status: HealthStatusLevel = 'ok';
    if (!sqliteOk || !ready) {
      status = 'error';
    } else if (
      !telegramRunning ||
      awaitingCaptcha ||
      (cpuTempC !== null && cpuTempC >= 78) ||
      (diskFreeGb !== null && diskFreeGb < 2)
    ) {
      status = 'degraded';
    }

    return {
      status,
      gitSha: this.gitSha,
      uptimeSec: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
      checks: {
        sqliteOk,
        sqliteLatencyMs,
        ready,
        telegramRunning,
        hhLoggedIn,
        autoApplyEnabled,
        awaitingCaptcha,
        llmProvider: effectiveLlm.isOpenAiCompat ? 'cloud' : 'local',
        llmModel: effectiveLlm.model,
      },
      system: {
        rssMb,
        heapUsedMb,
        loadAvg1m,
        cpuTempC,
        diskFreeGb,
      },
    };
  }

  public async start(): Promise<SafeResult<number>> {
    if (this.server) {
      return { data: this.boundPort ?? this.requestedPort, error: null };
    }

    return new Promise((resolve) => {
      const server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
        this.handleRequest(req, res);
      });

      server.once('error', (err) => {
        const message = err instanceof Error ? err.message : 'Failed to start health server';
        logger.error(`Не удалось запустить HTTP health-сервер (${this.host}:${this.requestedPort})`, err);
        resolve({ data: null, error: message });
      });

      server.listen(this.requestedPort, this.host, () => {
        const addr = server.address();
        const port = typeof addr === 'object' && addr ? addr.port : this.requestedPort;
        this.server = server;
        this.boundPort = port;
        logger.info(`HTTP Health Check слушает http://${this.host}:${port}/healthz (git: ${this.gitSha})`);
        resolve({ data: port, error: null });
      });
    });
  }

  public async stop(): Promise<void> {
    const srv = this.server;
    this.server = null;
    this.boundPort = null;
    if (!srv) {
      return;
    }
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }

  private handleRequest(req: IncomingMessage, res: ServerResponse): void {
    const urlPath = (req.url ?? '/').split('?')[0];
    if (req.method !== 'GET' || (urlPath !== '/healthz' && urlPath !== '/health')) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not Found' }));
      return;
    }

    const snapshot = this.getSnapshot();
    const httpCode = snapshot.status === 'error' ? 503 : 200;
    res.writeHead(httpCode, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify(snapshot));
  }
}
