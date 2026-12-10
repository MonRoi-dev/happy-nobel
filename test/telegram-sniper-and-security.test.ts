import assert from 'node:assert/strict';
import test from 'node:test';
import { eq } from 'drizzle-orm';
import { createDatabaseContext } from '../src/db/index.ts';
import { searchFilters, vacancyCandidates, type VacancyCandidate } from '../src/db/schema.ts';
import { ConfigStoreService } from '../src/modules/config-store/index.ts';
import type { IHhHybridService } from '../src/modules/hh-hybrid/index.ts';
import type { ILlmService } from '../src/modules/llm/index.ts';
import type { ISniperService, SniperBucketStats, SniperStatusSummary } from '../src/modules/sniper/index.ts';
import { Bot, type Context, type InlineKeyboard } from 'grammy';
import {
  buildAutomationSettingsKeyboard,
  buildAutomationSettingsText,
  buildFiltersManagerKeyboard,
  buildFiltersManagerText,
  buildSniperApprovalKeyboard,
  buildSniperDashboardKeyboard,
  formatAdminIncomingLog,
  formatSniperApprovalCard,
  formatSniperDashboardText,
  formatWeeklySniperReport,
  handleFiltersCallback,
  handleSniperCallback,
  registerSniperAndFiltersHandlers,
  TelegramBotService,
  validateSearchFilterInputs,
  type BotContext,
} from '../src/modules/telegram/index.ts';

function hasCallback(kb: InlineKeyboard, expected: string): boolean {
  return kb.inline_keyboard.some((row) =>
    row.some((btn) => 'callback_data' in btn && btn.callback_data === expected)
  );
}

function createDummyHhHybrid(): IHhHybridService {
  return {
    loginInteractive: async () => ({ data: { hhResumeTitle: 'Dev', resumeRawText: 'Text' }, error: null }),
    searchVacancies: async () => ({ data: { items: [], found: 0, pages: 0, page: 0, per_page: 20 }, error: null }),
    getVacancyDetails: async () => ({ data: null, error: 'Not implemented' }),
    applyToVacancy: async () => ({ data: true, error: null }),
    syncNegotiations: async () => ({ data: { checkedCount: 0, updatedCount: 0, updatedRecords: [] }, error: null }),
    bumpResume: async () => ({ data: 'bumped', error: null }),
  };
}

function createDummyLlm(): ILlmService {
  return {
    generateCoverLetter: async () => ({ data: 'Cover letter', error: null }),
    evaluateVacancy: async () => ({ data: { matchScore: 90, reasoning: 'Fit', coverLetter: 'Letter' }, error: null }),
    answerEmployerQuestions: async () => ({ data: [], error: null }),
    checkHealth: async () => ({ data: { model: 'gemma4:64k', baseUrl: 'http://127.0.0.1:11434' }, error: null }),
    inspectStatus: async () => ({
      data: {
        isOnline: true,
        pingMs: 10,
        configuredModel: 'gemma4:64k',
        isConfiguredModelInstalled: true,
        isConfiguredModelLoaded: true,
        installedModels: [],
        activeModels: [],
        baseUrl: 'http://127.0.0.1:11434',
        error: null,
      },
      error: null,
    }),
    listAvailableModels: async () => ({ data: [], error: null }),
  };
}

function makeCandidate(overrides: Partial<VacancyCandidate> = {}): VacancyCandidate {
  const nowIso = '2026-12-10T10:00:00.000Z';
  return {
    vacancyId: 'v1',
    searchKey: 'filter_1:Node.js',
    name: 'Senior Node.js Developer',
    companyName: 'TechRocket',
    companyId: 'comp-1',
    url: 'https://hh.ru/vacancy/v1',
    salaryFrom: 250000,
    salaryTo: 350000,
    currency: 'RUR',
    gross: false,
    experience: 'between3And6',
    workFormatsJson: '["REMOTE"]',
    areaId: '1',
    publishedAt: '2026-12-10T08:00:00.000Z',
    responsesCount: 42,
    recruiterOnline: true,
    hasTest: false,
    letterRequired: false,
    employerRating: '4.5',
    accredited: true,
    description: 'Node.js TypeScript PostgreSQL',
    descriptionHash: 'hash-v1',
    keySkillsJson: '["Node.js","TypeScript"]',
    chanceScore: 64,
    fitScore: 78,
    finalScore: 73,
    fitJson: JSON.stringify({
      fitScore: 78,
      mustHaveMissing: ['GraphQL'],
      matchedMustHaves: ['Node.js', 'TypeScript'],
      seniorityFit: 'match',
      redFlags: ['Legacy PHP support'],
      reasoning: 'Сильный опыт Node.js, но требуется GraphQL',
    }),
    profileFingerprint: 'fp-1',
    status: 'approval_pending',
    statusReason: 'waiting_approval',
    telegramMessageId: null,
    firstSeenAt: nowIso,
    updatedAt: nowIso,
    ...overrides,
  };
}

function makeSummary(overrides: Partial<SniperStatusSummary> = {}): SniperStatusSummary {
  return {
    enabled: true,
    dryRun: false,
    searchSource: 'scrapling',
    scraperCircuitState: 'CLOSED',
    counts: {
      new: 2,
      rejected: 5,
      shortlisted: 4,
      scored: 1,
      approval_pending: 2,
      queued: 1,
      applied: 3,
      expired: 0,
      failed: 0,
    },
    topQueue: [makeCandidate({ vacancyId: 'q1', status: 'queued', finalScore: 91, fitScore: 92, chanceScore: 88 })],
    weeklyBuckets: [
      { bucket: '90-100', appliedCount: 10, viewedCount: 8, invitationCount: 4, discardCount: 1 },
      { bucket: '80-89', appliedCount: 5, viewedCount: 3, invitationCount: 1, discardCount: 2 },
      { bucket: '70-79', appliedCount: 2, viewedCount: 1, invitationCount: 0, discardCount: 1 },
      { bucket: '<70', appliedCount: 0, viewedCount: 0, invitationCount: 0, discardCount: 0 },
    ],
    governor: {
      todayApplied: 5,
      effectiveDailyLimit: 10,
      isBudgetHalvedToday: true,
      hourlyApplied: 2,
      hourlyLimit: 3,
      actionsLastHour: 4,
      maxActionsPerHour: 20,
      inWorkHours: true,
      isDaytime: true,
      nextApplyAllowedAt: null,
      captchaCooldownUntil: Date.now() + 90 * 60_000,
      activeAction: null,
    },
    ...overrides,
  };
}

test('R2: formatAdminIncomingLog masks OTP, phone numbers, cookies, and plain text while keeping command names without args', () => {
  const otpLog = formatAdminIncomingLog('482910');
  assert.equal(otpLog, 'Входящее текстовое сообщение от администратора (len=6)');
  assert.ok(!otpLog.includes('482910'));

  const phoneLog = formatAdminIncomingLog('+79991234567');
  assert.equal(phoneLog, 'Входящее текстовое сообщение от администратора (len=12)');
  assert.ok(!phoneLog.includes('7999'));

  const cookieInput = 'hhtoken=secret_cookie_value_xyz';
  const cookieLog = formatAdminIncomingLog(cookieInput);
  assert.equal(cookieLog, `Входящее текстовое сообщение от администратора (len=${cookieInput.length})`);
  assert.ok(!cookieLog.includes('hhtoken'));
  assert.ok(!cookieLog.includes('secret_cookie_value_xyz'));

  const startCmdLog = formatAdminIncomingLog('/start');
  assert.equal(startCmdLog, 'Входящая команда от администратора: /start');

  const limitWithArgsLog = formatAdminIncomingLog('/limit 20 extra_secret');
  assert.equal(limitWithArgsLog, 'Входящая команда от администратора: /limit');
  assert.ok(!limitWithArgsLog.includes('20'));
  assert.ok(!limitWithArgsLog.includes('extra_secret'));
});

test('R12: validateSearchFilterInputs validates queryText, areaId, schedule, and salaryFrom strictly', () => {
  const valid = validateSearchFilterInputs({
    queryText: '  Node.js TypeScript Backend  ',
    excludedWords: 'PHP, 1C',
    areaId: '113',
    schedule: 'remote',
    salaryFrom: '250000',
  });
  assert.equal(valid.error, null);
  assert.deepEqual(valid.data, {
    queryText: 'Node.js TypeScript Backend',
    excludedWords: 'PHP, 1C',
    areaId: '113',
    schedule: 'remote',
    salaryFrom: 250000,
  });

  const validWithSkips = validateSearchFilterInputs({
    queryText: 'Go Developer',
    excludedWords: '-',
    areaId: '-',
    schedule: '-',
    salaryFrom: '-',
  });
  assert.equal(validWithSkips.error, null);
  assert.deepEqual(validWithSkips.data, {
    queryText: 'Go Developer',
    excludedWords: null,
    areaId: null,
    schedule: null,
    salaryFrom: null,
  });

  const dashQuery = validateSearchFilterInputs({
    queryText: '-',
    excludedWords: '-',
    areaId: '-',
    schedule: '-',
    salaryFrom: '-',
  });
  assert.equal(dashQuery.data, null);
  assert.ok(dashQuery.error);

  const shortQuery = validateSearchFilterInputs({
    queryText: 'a',
    excludedWords: '-',
    areaId: '-',
    schedule: '-',
    salaryFrom: '-',
  });
  assert.equal(shortQuery.data, null);
  assert.ok(shortQuery.error);

  const badSchedule = validateSearchFilterInputs({
    queryText: 'Backend Developer',
    excludedWords: '-',
    areaId: '1',
    schedule: 'part_time',
    salaryFrom: '-',
  });
  assert.equal(badSchedule.data, null);
  assert.ok(badSchedule.error);

  const badArea = validateSearchFilterInputs({
    queryText: 'Backend Developer',
    excludedWords: '-',
    areaId: 'Moscow',
    schedule: 'remote',
    salaryFrom: '-',
  });
  assert.equal(badArea.data, null);
  assert.ok(badArea.error);

  const badSalaryText = validateSearchFilterInputs({
    queryText: 'Backend Developer',
    excludedWords: '-',
    areaId: '1',
    schedule: 'remote',
    salaryFrom: '200k',
  });
  assert.equal(badSalaryText.data, null);
  assert.ok(badSalaryText.error);

  const zeroSalary = validateSearchFilterInputs({
    queryText: 'Backend Developer',
    excludedWords: '-',
    areaId: '1',
    schedule: 'remote',
    salaryFrom: '0',
  });
  assert.equal(zeroSalary.data, null);
  assert.ok(zeroSalary.error);
});

test('Q2: multi-filter /filters UI lists multiple filters, toggles isActive, and deletes only target ID', () => {
  const dbCtx = createDatabaseContext(':memory:');
  try {
    dbCtx.db.insert(searchFilters).values([
      {
        queryText: 'Node.js Backend',
        excludedWords: 'PHP',
        areaId: '1',
        schedule: 'remote',
        salaryFrom: 250000,
        isActive: true,
      },
      {
        queryText: 'TypeScript Lead',
        excludedWords: null,
        areaId: '113',
        schedule: 'fullDay',
        salaryFrom: 350000,
        isActive: true,
      },
    ]).run();

    const all = dbCtx.db.select().from(searchFilters).all();
    assert.equal(all.length, 2);

    const text = buildFiltersManagerText(all);
    assert.ok(text.includes('#1'));
    assert.ok(text.includes('Node.js Backend'));
    assert.ok(text.includes('#2'));
    assert.ok(text.includes('TypeScript Lead'));

    const kb = buildFiltersManagerKeyboard(all);
    assert.ok(hasCallback(kb, 'filters:toggle:1'));
    assert.ok(hasCallback(kb, 'filters:del:1'));
    assert.ok(hasCallback(kb, 'filters:toggle:2'));
    assert.ok(hasCallback(kb, 'filters:del:2'));
    assert.ok(hasCallback(kb, 'filters:add'));

    const toggleRes = handleFiltersCallback('filters:toggle:1', dbCtx.db);
    assert.equal(toggleRes.error, null);
    assert.ok(toggleRes.data?.updatedText?.includes('⚪ <b>#1</b>'));
    assert.ok(toggleRes.data?.updatedText?.includes('🟢 <b>#2</b>'));

    const filter1 = dbCtx.db.select().from(searchFilters).where(eq(searchFilters.id, 1)).get();
    const filter2 = dbCtx.db.select().from(searchFilters).where(eq(searchFilters.id, 2)).get();
    assert.equal(filter1?.isActive, false);
    assert.equal(filter2?.isActive, true);

    const delRes = handleFiltersCallback('filters:del:1', dbCtx.db);
    assert.equal(delRes.error, null);
    assert.ok(!delRes.data?.updatedText?.includes('Node.js Backend'));
    assert.ok(delRes.data?.updatedText?.includes('TypeScript Lead'));

    const remaining = dbCtx.db.select().from(searchFilters).all();
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0]?.id, 2);
  } finally {
    dbCtx.close();
  }
});

test('Sniper approval card formatting includes fit, chance, responsesCount, mustHaveMissing, redFlags, and reasoning', () => {
  const candidate = makeCandidate();
  const cardText = formatSniperApprovalCard(candidate, Date.parse('2026-12-10T11:00:00.000Z'));

  assert.ok(cardText.includes('https://hh.ru/vacancy/v1'));
  assert.ok(cardText.includes('Senior Node.js Developer'));
  assert.ok(cardText.includes('TechRocket'));
  assert.ok(cardText.includes('250000–350000 RUR'));
  assert.ok(cardText.includes('<b>73</b> / 78 / 64'));
  assert.ok(cardText.includes('42'));
  assert.ok(cardText.includes('3 ч'));
  assert.ok(cardText.includes('🟢 Да'));
  assert.ok(cardText.includes('GraphQL'));
  assert.ok(cardText.includes('Legacy PHP support'));
  assert.ok(cardText.includes('Сильный опыт Node.js, но требуется GraphQL'));

  const malformedCandidate = makeCandidate({ fitJson: '{broken-json', recruiterOnline: null });
  const fallbackText = formatSniperApprovalCard(malformedCandidate);
  assert.ok(fallbackText.includes('Senior Node.js Developer'));

  const kb = buildSniperApprovalKeyboard('v1');
  assert.ok(hasCallback(kb, 'sniper:approve:v1'));
  assert.ok(hasCallback(kb, 'sniper:reject:v1'));
  assert.ok(hasCallback(kb, 'sniper:bl:v1'));
});

test('Sniper dashboard and weekly report formatters render summary metrics and controls', () => {
  const summary = makeSummary();
  const dashText = formatSniperDashboardText(summary, Date.now());
  assert.ok(dashText.includes('scrapling'));
  assert.ok(dashText.includes('5/10'));
  assert.ok(dashText.includes('урезан вдвое'));
  assert.ok(dashText.includes('2/3'));
  assert.ok(dashText.includes('Капча-пауза'));
  assert.ok(dashText.includes('91'));
  assert.ok(dashText.includes('42 откл.'));

  const dashKb = buildSniperDashboardKeyboard(summary);
  assert.ok(hasCallback(dashKb, 'sniper:now:q1'));
  assert.ok(hasCallback(dashKb, 'sniper:skip:q1'));
  assert.ok(hasCallback(dashKb, 'sniper:discover'));
  assert.ok(hasCallback(dashKb, 'sniper:toggle_dryrun'));
  assert.ok(hasCallback(dashKb, 'sniper:settings'));
  assert.ok(hasCallback(dashKb, 'sniper:weekly'));
  assert.ok(hasCallback(dashKb, 'sniper:refresh'));
  assert.ok(hasCallback(dashKb, 'menu:back_to_main'));

  const buckets: ReadonlyArray<SniperBucketStats> = summary.weeklyBuckets;
  const reportText = formatWeeklySniperReport(buckets);
  assert.ok(reportText.includes('90-100'));
  assert.ok(reportText.includes('80-89'));
  assert.ok(reportText.includes('70-79'));
  assert.ok(reportText.includes('&lt;70'));
  assert.ok(reportText.includes('40.0%'));
});

test('Sniper callback actions interact properly with ISniperService and IConfigStore', async () => {
  const dbCtx = createDatabaseContext(':memory:');
  try {
    const configStore = new ConfigStoreService(dbCtx.db);
    configStore.ensureDefaults();

    dbCtx.db.insert(vacancyCandidates).values(makeCandidate({ vacancyId: 'v1' })).run();

    const calls: string[] = [];
    const mockSniper: ISniperService = {
      runDiscoveryCycle: async () => {
        calls.push('discover');
        return {
          data: {
            filtersChecked: 1,
            fetchedCount: 5,
            insertedCount: 2,
            updatedCount: 0,
            expiredCount: 0,
            prefilteredRejectedCount: 1,
            shortlistedCount: 1,
            blocked: false,
          },
          error: null,
        };
      },
      runScoringCycle: async () => {
        calls.push('score');
        return {
          data: {
            processedCount: 1,
            cacheHitsCount: 0,
            detailsFetchedCount: 1,
            llmEvaluatedCount: 1,
            queuedCount: 1,
            approvalPendingCount: 0,
            rejectedCount: 0,
            expiredCount: 0,
            blocked: false,
          },
          error: null,
        };
      },
      runDispatchCycle: async () => ({ data: { attempted: false, applied: false, dryRun: false }, error: null }),
      applyCandidateNow: async (id) => {
        calls.push(`now:${id}`);
        return { data: { attempted: true, applied: true, dryRun: false, vacancyId: id }, error: null };
      },
      approveCandidate: async (id) => {
        calls.push(`approve:${id}`);
        return { data: true, error: null };
      },
      rejectCandidate: async (id, reason) => {
        calls.push(`reject:${id}:${reason ?? ''}`);
        return { data: true, error: null };
      },
      blacklistAndRejectCompany: async (id) => {
        calls.push(`bl:${id}`);
        return { data: 2, error: null };
      },
      getStatusSummary: () => makeSummary({ dryRun: configStore.isSniperDryRunEnabled().data === true }),
      getWeeklyReport: () => makeSummary().weeklyBuckets.slice(),
    };

    const approveRes = await handleSniperCallback('sniper:approve:v1', { configStore, db: dbCtx.db, sniperService: mockSniper });
    assert.equal(approveRes.error, null);
    assert.ok(approveRes.data?.updatedText?.includes('Одобрено в очередь'));

    const rejectRes = await handleSniperCallback('sniper:reject:v1', { configStore, db: dbCtx.db, sniperService: mockSniper });
    assert.equal(rejectRes.error, null);
    assert.ok(rejectRes.data?.updatedText?.includes('пропущена'));

    const blRes = await handleSniperCallback('sniper:bl:v1', { configStore, db: dbCtx.db, sniperService: mockSniper });
    assert.equal(blRes.error, null);
    assert.ok(blRes.data?.updatedText?.includes('TechRocket'));
    assert.ok(blRes.data?.updatedText?.includes('2'));

    assert.equal(configStore.isSniperDryRunEnabled().data, false);
    const toggleRes = await handleSniperCallback('sniper:toggle_dryrun', { configStore, db: dbCtx.db, sniperService: mockSniper });
    assert.equal(toggleRes.error, null);
    assert.equal(configStore.isSniperDryRunEnabled().data, true);
    assert.ok(toggleRes.data?.updatedText?.includes('🧪 ВКЛ'));

    const nowRes = await handleSniperCallback('sniper:now:v1', { configStore, db: dbCtx.db, sniperService: mockSniper });
    assert.equal(nowRes.error, null);
    assert.ok(nowRes.data?.toast?.includes('отправлен'));

    const skipRes = await handleSniperCallback('sniper:skip:q1', { configStore, db: dbCtx.db, sniperService: mockSniper });
    assert.equal(skipRes.error, null);
    assert.ok(skipRes.data?.toast?.includes('Убрано'));

    const weeklyRes = await handleSniperCallback('sniper:weekly', { configStore, db: dbCtx.db, sniperService: mockSniper });
    assert.equal(weeklyRes.error, null);
    assert.ok(weeklyRes.data?.updatedText?.includes('90-100'));

    const discRes = await handleSniperCallback('sniper:discover', { configStore, db: dbCtx.db, sniperService: mockSniper });
    assert.equal(discRes.error, null);
    assert.ok(discRes.data?.toast?.includes('новых 2'));

    assert.deepEqual(calls, [
      'approve:v1',
      'reject:v1:user_skipped',
      'bl:v1',
      'now:v1',
      'reject:q1:user_skipped',
      'discover',
      'score',
    ]);
  } finally {
    dbCtx.close();
  }
});

test('TelegramBotService exposes isRunning, sendSniperApprovalCard, and Sniper controls in menus', async () => {
  const dbCtx = createDatabaseContext(':memory:');
  try {
    const configStore = new ConfigStoreService(dbCtx.db);
    configStore.ensureDefaults();
    configStore.saveBootstrapCredentials('123456789:ABCDEF12345678901234567890123456789', '987654321');

    const botService = new TelegramBotService(
      '123456789:ABCDEF12345678901234567890123456789',
      configStore,
      dbCtx.db,
      createDummyHhHybrid(),
      createDummyLlm()
    );

    assert.equal(botService.isRunning(), false);

    const apiCalls: Array<{ method: string; payload: unknown }> = [];
    botService.bot.api.config.use(async (_prev, method, payload) => {
      apiCalls.push({ method, payload });
      return { ok: true, result: { message_id: 1001 } as never };
    });

    const cardRes = await botService.sendSniperApprovalCard(makeCandidate());
    assert.equal(cardRes.error, null);
    assert.equal(cardRes.data, true);

    const sendCall = apiCalls.find((c) => c.method === 'sendMessage');
    assert.ok(sendCall);
    const payload = sendCall.payload as { chat_id: string; text: string; reply_markup: { inline_keyboard: Array<Array<{ callback_data?: string }>> } };
    assert.equal(payload.chat_id, '987654321');
    assert.ok(payload.text.includes('GraphQL'));
    assert.ok(payload.reply_markup.inline_keyboard.some((row) => row.some((b) => b.callback_data === 'sniper:approve:v1')));

    const settingsText = buildAutomationSettingsText(configStore);
    assert.ok(settingsText.includes('Снайпер-режим'));
    assert.ok(settingsText.includes('Dry-Run снайпера'));

    const settingsKb = buildAutomationSettingsKeyboard(configStore);
    assert.ok(hasCallback(settingsKb, 'settings:toggle_sniper_mode'));
    assert.ok(hasCallback(settingsKb, 'settings:toggle_sniper_dry_run'));
    assert.ok(hasCallback(settingsKb, 'menu:sniper_settings'));
    assert.ok(hasCallback(settingsKb, 'sniper:refresh'));

    const mainKb = botService.buildMainMenuKeyboard();
    assert.ok(hasCallback(mainKb, 'sniper:refresh'));
    const mainText = botService.buildMainMenuText();
    assert.ok(mainText.includes('Снайпер-режим'));
  } finally {
    dbCtx.close();
  }
});

test('registerSniperAndFiltersHandlers answers sniper:now callback upfront before applyCandidateNow', async () => {
  const dbCtx = createDatabaseContext(':memory:');
  try {
    const configStore = new ConfigStoreService(dbCtx.db);
    configStore.ensureDefaults();

    const bot = new Bot<BotContext>('123456789:ABCDEF12345678901234567890123456789');
    let sniperCallbackHandler: ((ctx: Context) => Promise<void>) | null = null;
    bot.callbackQuery = ((trigger: unknown, handler: (ctx: Context) => Promise<void>) => {
      if (trigger instanceof RegExp && trigger.source === '^sniper:') {
        sniperCallbackHandler = handler;
      }
      return bot;
    }) as never;

    const events: string[] = [];
    const mockSniper: ISniperService = {
      runDiscoveryCycle: async () => ({ data: null, error: 'unused' }),
      runScoringCycle: async () => ({ data: null, error: 'unused' }),
      runDispatchCycle: async () => ({ data: null, error: 'unused' }),
      applyCandidateNow: async (id) => {
        events.push(`apply:${id}`);
        return { data: { attempted: true, applied: true, dryRun: false, vacancyId: id }, error: null };
      },
      approveCandidate: async () => ({ data: true, error: null }),
      rejectCandidate: async () => ({ data: true, error: null }),
      blacklistAndRejectCompany: async () => ({ data: 0, error: null }),
      getStatusSummary: () => makeSummary(),
    };

    registerSniperAndFiltersHandlers(bot, {
      configStore,
      db: dbCtx.db,
      sniperService: mockSniper,
      safeEditMessageText: async () => {
        events.push('edit');
      },
    });

    assert.ok(sniperCallbackHandler);
    const mockCtx = {
      callbackQuery: { data: 'sniper:now:v1' },
      answerCallbackQuery: async (opts?: unknown) => {
        const text = typeof opts === 'string' ? opts : (opts as { text?: string })?.text;
        events.push(`answer:${text ?? ''}`);
      },
      reply: async (text: string) => {
        events.push(`reply:${text}`);
      },
    } as unknown as Context;

    await (sniperCallbackHandler as (ctx: Context) => Promise<void>)(mockCtx);
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.deepEqual(events, [
      'answer:🚀 Запускаю отклик в фоне...',
      'apply:v1',
      'edit',
    ]);
  } finally {
    dbCtx.close();
  }
});

test('registerSniperAndFiltersHandlers runs sniper:discover in background without blocking bot updates', async () => {
  const dbCtx = createDatabaseContext(':memory:');
  let releaseDiscovery: () => void = () => {};
  try {
    const configStore = new ConfigStoreService(dbCtx.db);
    configStore.ensureDefaults();

    const bot = new Bot<BotContext>('123456789:ABCDEF12345678901234567890123456789');
    let sniperCallbackHandler: ((ctx: Context) => Promise<void>) | null = null;
    bot.callbackQuery = ((trigger: unknown, handler: (ctx: Context) => Promise<void>) => {
      if (trigger instanceof RegExp && trigger.source === '^sniper:') {
        sniperCallbackHandler = handler;
      }
      return bot;
    }) as never;

    let discoveryCalls = 0;
    let editCalls = 0;
    const mockSniper: ISniperService = {
      runDiscoveryCycle: async () => {
        discoveryCalls += 1;
        await new Promise<void>((resolve) => {
          releaseDiscovery = resolve;
        });
        return {
          data: {
            filtersChecked: 1,
            fetchedCount: 0,
            insertedCount: 0,
            updatedCount: 0,
            expiredCount: 0,
            prefilteredRejectedCount: 0,
            shortlistedCount: 0,
            blocked: false,
          },
          error: null,
        };
      },
      runScoringCycle: async () => ({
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
        },
        error: null,
      }),
      runDispatchCycle: async () => ({ data: null, error: 'unused' }),
      approveCandidate: async () => ({ data: true, error: null }),
      rejectCandidate: async () => ({ data: true, error: null }),
      blacklistAndRejectCompany: async () => ({ data: 0, error: null }),
      getStatusSummary: () => makeSummary(),
    };

    registerSniperAndFiltersHandlers(bot, {
      configStore,
      db: dbCtx.db,
      sniperService: mockSniper,
      safeEditMessageText: async () => {
        editCalls += 1;
      },
    });

    assert.ok(sniperCallbackHandler);
    const answers: string[] = [];
    const mockCtx = {
      callbackQuery: { data: 'sniper:discover' },
      answerCallbackQuery: async (opts?: unknown) => {
        const text = typeof opts === 'string' ? opts : (opts as { text?: string })?.text;
        answers.push(text ?? '');
      },
      reply: async () => {},
    } as unknown as Context;

    const startMs = Date.now();
    await (sniperCallbackHandler as (ctx: Context) => Promise<void>)(mockCtx);
    const elapsedMs = Date.now() - startMs;

    assert.ok(elapsedMs < 100, `Expected sniper:discover callback to return immediately, took ${elapsedMs}ms`);
    assert.equal(discoveryCalls, 1);
    assert.equal(editCalls, 0);

    // Second click while running should be ignored with an in-flight toast
    await (sniperCallbackHandler as (ctx: Context) => Promise<void>)(mockCtx);
    assert.equal(discoveryCalls, 1);
    assert.equal(answers.length, 2);

    releaseDiscovery();
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(editCalls, 1);
  } finally {
    releaseDiscovery();
    dbCtx.close();
  }
});
