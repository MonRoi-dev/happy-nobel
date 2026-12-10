import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { drizzle } from 'drizzle-orm/node-sqlite';
import type { BrowserContext, Page } from 'playwright';
import { ConfigStoreService } from '../src/modules/config-store/config-store.service.ts';
import {
  HeadlessHhOtpLoginManager,
  normalizeRuPhoneForHhInput,
  parseHhCookiesInput,
} from '../src/modules/hh-hybrid/hh-headless-login.helper.ts';
import {
  DefaultPlaywrightBrowserDriver,
  HhHybridService,
  type PlaywrightBrowserDriver,
  type ScrapedVacancyDetailsResult,
} from '../src/modules/hh-hybrid/hh-hybrid.service.ts';

function createTestDatabase() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE "app_settings" ("key" TEXT PRIMARY KEY NOT NULL, "value" TEXT NOT NULL);
    CREATE TABLE "user_profile" ("id" INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, "hhResumeTitle" TEXT NOT NULL, "resumeRawText" TEXT NOT NULL, "customPromptRules" TEXT);
    CREATE TABLE "search_filters" ("id" INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, "queryText" TEXT NOT NULL, "excludedWords" TEXT, "areaId" TEXT, "schedule" TEXT, "salaryFrom" INTEGER, "isActive" INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE "application_records" ("id" INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, "vacancyId" TEXT NOT NULL UNIQUE, "companyName" TEXT NOT NULL, "positionTitle" TEXT NOT NULL, "salaryText" TEXT NOT NULL, "vacancyUrl" TEXT NOT NULL, "coverLetter" TEXT NOT NULL, "status" TEXT NOT NULL, "matchScore" INTEGER, "aiReasoning" TEXT, "lastEmployerMessage" TEXT, "isNotified" INTEGER NOT NULL DEFAULT 0, "appliedAt" TEXT NOT NULL, "updatedAt" TEXT NOT NULL);
  `);
  const db = drizzle({ client: sqlite });
  return { sqlite, db };
}

describe('HH.ru headless login helpers', () => {
  it('parses bare hhtoken, Cookie header string, and JSON cookie array', () => {
    const bare = parseHhCookiesInput('AbCdEf1234567890_token_value');
    assert.equal(bare.length, 1);
    assert.equal(bare[0]?.name, 'hhtoken');
    assert.equal(bare[0]?.value, 'AbCdEf1234567890_token_value');
    assert.equal(bare[0]?.domain, '.hh.ru');

    const header = parseHhCookiesInput('Cookie: _xsrf=abc123; hhtoken=tok999888777; regions=1');
    assert.equal(header.length, 3);
    assert.equal(header.find((c) => c.name === 'hhtoken')?.value, 'tok999888777');

    const json = parseHhCookiesInput(
      JSON.stringify([
        { name: 'hhtoken', value: 'json_tok_12345', domain: '.hh.ru', path: '/', secure: true },
        { name: 'other', value: 'ignored', domain: '.example.com' },
      ])
    );
    assert.equal(json.length, 1);
    assert.equal(json[0]?.value, 'json_tok_12345');

    assert.equal(parseHhCookiesInput('invalid short').length, 0);
    assert.equal(parseHhCookiesInput('foo=bar; baz=qux').length, 0);
  });

  it('rejects evilhh.ru / myhh.ru and accepts hh.ru / .hh.ru subdomains safely', () => {
    assert.equal(
      parseHhCookiesInput(
        JSON.stringify([{ name: 'hhtoken', value: 'bad_tok_123', domain: 'evilhh.ru' }])
      ).length,
      0
    );
    assert.equal(
      parseHhCookiesInput(
        JSON.stringify([{ name: 'hhtoken', value: 'bad_tok_123', domain: '.myhh.ru' }])
      ).length,
      0
    );
    assert.equal(
      parseHhCookiesInput(
        JSON.stringify([{ name: 'hhtoken', value: 'bad_tok_123', domain: 'hh.ru.evil.com' }])
      ).length,
      0
    );
    assert.equal(
      parseHhCookiesInput(
        JSON.stringify([{ name: 'hhtoken', value: 'bad_tok_123', domain: 'evil.com/.hh.ru' }])
      ).length,
      0
    );
    assert.equal(
      parseHhCookiesInput('{"name":"hhtoken","value":"bad=123","domain":"evilhh.ru"}').length,
      0
    );

    const mixed = parseHhCookiesInput(
      JSON.stringify([
        { name: 'hhtoken', value: 'good_tok_1', domain: 'hh.ru' },
        { name: '_xsrf', value: 'sub_tok_2', domain: '.spb.hh.ru' },
        { name: 'steal', value: 'bad_tok_3', domain: 'evilhh.ru' },
      ])
    );
    assert.equal(mixed.length, 2);
    assert.equal(mixed[0]?.domain, 'hh.ru');
    assert.equal(mixed[1]?.domain, '.spb.hh.ru');

    const setCookieOk = parseHhCookiesInput(
      'Set-Cookie: hhtoken="quoted_tok_123"; Domain=.hh.ru; Path=/; Secure; HttpOnly'
    );
    assert.equal(setCookieOk.length, 1);
    assert.equal(setCookieOk[0]?.name, 'hhtoken');
    assert.equal(setCookieOk[0]?.value, 'quoted_tok_123');

    assert.equal(
      parseHhCookiesInput('Set-Cookie: hhtoken=tok_123; Domain=evilhh.ru; Path=/').length,
      0
    );
    assert.equal(
      parseHhCookiesInput('Cookie: hhtoken=tok_123\nX-Injected: foo=bar').length,
      0
    );
  });

  it('normalizes Russian phone numbers for HH.ru national input', () => {
    assert.equal(normalizeRuPhoneForHhInput('+7 (999) 123-45-67'), '9991234567');
    assert.equal(normalizeRuPhoneForHhInput('89991234567'), '9991234567');
    assert.equal(normalizeRuPhoneForHhInput('9991234567'), '9991234567');
  });

  it('blocks browser operations while OTP login is active and unblocks on submit, cancel, or TTL expiry', async () => {
    const { sqlite, db } = createTestDatabase();
    try {
      const configStore = new ConfigStoreService(db);
      configStore.ensureDefaults();
      configStore.set('HH_IS_LOGGED_IN', 'true');

      let blockedCalls = 0;
      let bumpCalls = 0;
      let activeOtpSession = false;
      let capturedOnSessionClosed: (() => void) | undefined;

      const mockDriver: PlaywrightBrowserDriver = {
        hasActiveOtpSession: () => activeOtpSession,
        startHeadlessOtpLogin: async (_sessionDir, _credential, options) => {
          activeOtpSession = true;
          capturedOnSessionClosed = options?.onSessionClosed;
          return { data: { step: 'otp_sent', method: 'phone' }, error: null };
        },
        submitHeadlessOtpCode: async () => {
          activeOtpSession = false;
          return { data: { hhResumeTitle: 'TS Dev', resumeRawText: 'Опыт работы: 5 лет' }, error: null };
        },
        cancelHeadlessOtpLogin: async () => {
          activeOtpSession = false;
        },
        loginAndScrapeResume: async () => {
          blockedCalls += 1;
          return { data: { hhResumeTitle: 'Title', resumeRawText: 'Raw' }, error: null };
        },
        loginWithCookie: async () => {
          blockedCalls += 1;
          return { data: { hhResumeTitle: 'Title', resumeRawText: 'Raw' }, error: null };
        },
        verifySessionAndScrapeResume: async () => {
          blockedCalls += 1;
          return { data: { hhResumeTitle: 'Title', resumeRawText: 'Raw' }, error: null };
        },
        searchVacanciesInBrowser: async () => {
          blockedCalls += 1;
          return { data: { items: [], found: 0, page: 0, pages: 0, per_page: 20 }, error: null };
        },
        scrapeVacancyDetailsInBrowser: async () => {
          blockedCalls += 1;
          return { data: null as unknown as ScrapedVacancyDetailsResult, error: 'unused' };
        },
        applyInBrowser: async () => {
          blockedCalls += 1;
          return { data: true, error: null };
        },
        scrapeNegotiationsInBrowser: async () => {
          blockedCalls += 1;
          return { data: [], error: null };
        },
        bumpResumeInBrowser: async () => {
          bumpCalls += 1;
          return { data: 'bumped', error: null };
        },
      };

      const service = new HhHybridService(configStore, db, { customDriver: mockDriver });
      assert.equal(service.isOtpLoginActive(), false);

      const startRes = await service.startHeadlessOtpLogin('+79991234567');
      assert.equal(startRes.error, null);
      assert.deepEqual(startRes.data, { step: 'otp_sent', method: 'phone' });
      assert.equal(service.isOtpLoginActive(), true);

      const secondStart = await service.startHeadlessOtpLogin('+79991234567');
      assert.equal(secondStart.data, null);
      assert.equal(secondStart.error, 'Браузер уже занят входом в HH.ru.');

      let runWithSessionExecuted = false;
      const blockedResults = await Promise.all([
        service.applyToVacancy({
          vacancyId: '123',
          vacancyUrl: 'https://hh.ru/vacancy/123',
          resumeTitle: 'TS Dev',
          coverLetter: 'Hello',
        }),
        service.syncNegotiations(),
        service.bumpResume(),
        service.searchVacancies({ queryText: 'TypeScript', page: 0, perPage: 10 }),
        service.getVacancyDetails('123'),
        service.loginInteractive(),
        service.loginWithCookie('AbCdEf1234567890_token_value'),
        service.checkAuthStatus(),
        service.runWithSession(async () => {
          runWithSessionExecuted = true;
          return { data: 'ok', error: null };
        }),
      ]);

      for (const res of blockedResults) {
        assert.equal(res.data, null);
        assert.equal(res.error, 'Браузер занят входом по коду HH.ru.');
      }
      assert.equal(blockedCalls, 0);
      assert.equal(bumpCalls, 0);
      assert.equal(runWithSessionExecuted, false);

      const submitRes = await service.submitHeadlessOtpCode('123456');
      assert.equal(submitRes.error, null);
      assert.equal(service.isOtpLoginActive(), false);

      const unblockedAfterSubmit = await service.bumpResume();
      assert.equal(unblockedAfterSubmit.data, 'bumped');
      assert.equal(bumpCalls, 1);

      await service.startHeadlessOtpLogin('+79991234567');
      assert.equal(service.isOtpLoginActive(), true);
      const blockedAgain = await service.bumpResume();
      assert.equal(blockedAgain.error, 'Браузер занят входом по коду HH.ru.');

      await service.cancelHeadlessOtpLogin();
      assert.equal(service.isOtpLoginActive(), false);
      const unblockedAfterCancel = await service.bumpResume();
      assert.equal(unblockedAfterCancel.data, 'bumped');
      assert.equal(bumpCalls, 2);

      await service.startHeadlessOtpLogin('+79991234567');
      assert.equal(service.isOtpLoginActive(), true);
      activeOtpSession = false;
      capturedOnSessionClosed?.();
      assert.equal(service.isOtpLoginActive(), false);
      const unblockedAfterTtl = await service.bumpResume();
      assert.equal(unblockedAfterTtl.data, 'bumped');
      assert.equal(bumpCalls, 3);
    } finally {
      sqlite.close();
    }
  });

  it('does not treat phone input[inputmode="numeric"] as OTP field and invokes onSessionClosed on TTL expiry', async () => {
    const managerNoOtp = new HeadlessHhOtpLoginManager();
    let noOtpCloseCalls = 0;

    const phoneOnlyPage = {
      url: () => 'https://hh.ru/account/login',
      goto: async () => {},
      waitForTimeout: async () => new Promise((r) => setTimeout(r, 5)),
      locator: (selector: string) => {
        const isPhoneInput =
          selector.includes('magritte-phone-input-national-number-input') ||
          selector.includes('input[inputmode="numeric"]');
        const isSubmitBtn = selector.includes('submit-button');
        const matched = isPhoneInput || isSubmitBtn;
        return {
          count: async () => (matched ? 1 : 0),
          first: () => ({
            count: async () => (matched ? 1 : 0),
            isVisible: async () => matched,
            waitFor: async () => {},
            fill: async () => {},
            click: async () => {},
            innerText: async () => '',
            getAttribute: async (attr: string) =>
              isPhoneInput && attr === 'inputmode' ? 'numeric' : null,
          }),
        };
      },
    } as unknown as Page;

    const phoneOnlyContext = {
      pages: () => [phoneOnlyPage],
      newPage: async () => phoneOnlyPage,
      close: async () => {
        noOtpCloseCalls += 1;
      },
    } as unknown as BrowserContext;

    const noOtpRes = await managerNoOtp.startOtpLogin({
      sessionDir: '/tmp/hh-otp-test-1',
      webBaseUrl: 'https://hh.ru',
      credential: '+79991234567',
      launchPersistentContext: async () => phoneOnlyContext,
      otpWaitTimeoutMs: 40,
    });

    assert.equal(noOtpRes.data, null);
    assert.match(noOtpRes.error ?? '', /не показал поле ввода кода/);
    assert.equal(managerNoOtp.hasActiveSession(), false);
    assert.equal(noOtpCloseCalls, 1);

    const managerTtl = new HeadlessHhOtpLoginManager();
    let ttlClosedCount = 0;
    let ttlContextCloseCalls = 0;
    let otpStepReached = false;

    const otpPage = {
      url: () => 'https://hh.ru/account/login',
      goto: async () => {},
      waitForTimeout: async () => new Promise((r) => setTimeout(r, 5)),
      locator: (selector: string) => {
        const isPhoneInput = selector.includes('magritte-phone-input-national-number-input');
        const isSubmitBtn = selector.includes('submit-button');
        const isOtpInput = selector.includes('applicant-login-input-otp');
        const matched =
          (!otpStepReached && isPhoneInput) ||
          isSubmitBtn ||
          (otpStepReached && isOtpInput);
        return {
          count: async () => (matched ? 1 : 0),
          first: () => ({
            count: async () => (matched ? 1 : 0),
            isVisible: async () => matched,
            waitFor: async () => {},
            fill: async () => {},
            click: async () => {
              if (isSubmitBtn) {
                otpStepReached = true;
              }
            },
            innerText: async () => '',
            getAttribute: async (attr: string) => {
              if (otpStepReached && isOtpInput && attr === 'data-qa') {
                return 'applicant-login-input-otp';
              }
              return null;
            },
          }),
        };
      },
    } as unknown as Page;

    const ttlContext = {
      pages: () => [otpPage],
      newPage: async () => otpPage,
      close: async () => {
        ttlContextCloseCalls += 1;
      },
    } as unknown as BrowserContext;

    const ttlStartRes = await managerTtl.startOtpLogin({
      sessionDir: '/tmp/hh-otp-test-2',
      webBaseUrl: 'https://hh.ru',
      credential: '+79991234567',
      launchPersistentContext: async () => ttlContext,
      ttlMs: 35,
      otpWaitTimeoutMs: 500,
      onSessionClosed: () => {
        ttlClosedCount += 1;
      },
    });

    assert.equal(ttlStartRes.error, null);
    assert.deepEqual(ttlStartRes.data, { step: 'otp_sent', method: 'phone' });
    assert.equal(managerTtl.hasActiveSession(), true);
    assert.equal(ttlClosedCount, 0);

    await new Promise((r) => setTimeout(r, 85));
    assert.equal(managerTtl.hasActiveSession(), false);
    assert.equal(ttlClosedCount, 1);
    assert.equal(ttlContextCloseCalls, 1);
  });

  it('clears TTL timer during submitOtpCode and re-arms timer on validation error', async () => {
    const manager = new HeadlessHhOtpLoginManager();
    let currentUrl = 'https://hh.ru/account/login';
    let otpStepReached = false;
    let showValidationError = false;
    let closedCount = 0;
    let contextClosed = false;

    const page = {
      url: () => currentUrl,
      goto: async (url: string) => {
        currentUrl = url;
      },
      waitForTimeout: async () => new Promise((r) => setTimeout(r, 5)),
      locator: (selector: string) => {
        const isPhoneInput = selector.includes('magritte-phone-input-national-number-input');
        const isSubmitBtn = selector.includes('submit-button');
        const isOtpInput = selector.includes('applicant-login-input-otp');
        const isError = selector.includes('account-login-error');
        const matched =
          (!otpStepReached && isPhoneInput) ||
          isSubmitBtn ||
          (otpStepReached && isOtpInput) ||
          (showValidationError && isError);
        return {
          count: async () => (matched ? 1 : 0),
          first: () => ({
            count: async () => (matched ? 1 : 0),
            isVisible: async () => matched,
            waitFor: async () => {},
            fill: async () => {},
            click: async () => {
              if (isSubmitBtn && !otpStepReached) {
                otpStepReached = true;
              } else if (isSubmitBtn && otpStepReached && !showValidationError) {
                currentUrl = 'https://hh.ru/';
              }
            },
            innerText: async () => (showValidationError && isError ? 'Неверный код' : ''),
            getAttribute: async (attr: string) =>
              otpStepReached && isOtpInput && attr === 'data-qa'
                ? 'applicant-login-input-otp'
                : null,
          }),
        };
      },
    } as unknown as Page;

    const context = {
      pages: () => [page],
      newPage: async () => page,
      close: async () => {
        contextClosed = true;
      },
    } as unknown as BrowserContext;

    // 1. Slow submitOtpCode (> ttlMs) must not be killed mid-flight by TTL timer
    const start1 = await manager.startOtpLogin({
      sessionDir: '/tmp/hh-otp-race-1',
      webBaseUrl: 'https://hh.ru',
      credential: '+79991234567',
      launchPersistentContext: async () => context,
      ttlMs: 35,
      otpWaitTimeoutMs: 500,
      onSessionClosed: () => {
        closedCount += 1;
      },
    });
    assert.equal(start1.error, null);

    const submit1 = await manager.submitOtpCode({
      code: '1234',
      webBaseUrl: 'https://hh.ru',
      scrapeResume: async () => {
        await new Promise((r) => setTimeout(r, 70));
        assert.equal(contextClosed, false);
        return { hhResumeTitle: 'Node Dev', resumeRawText: 'Опыт работы: TypeScript' };
      },
      isLoginPage: () => false,
      confirmTimeoutMs: 500,
    });
    assert.equal(submit1.error, null);
    assert.equal(submit1.data?.hhResumeTitle, 'Node Dev');
    assert.equal(manager.hasActiveSession(), false);
    assert.equal(closedCount, 1);

    // 2. Validation error keeps session alive and re-arms fresh TTL timer
    currentUrl = 'https://hh.ru/account/login';
    otpStepReached = false;
    showValidationError = true;
    closedCount = 0;
    contextClosed = false;

    const start2 = await manager.startOtpLogin({
      sessionDir: '/tmp/hh-otp-race-2',
      webBaseUrl: 'https://hh.ru',
      credential: '+79991234567',
      launchPersistentContext: async () => context,
      ttlMs: 45,
      otpWaitTimeoutMs: 500,
      onSessionClosed: () => {
        closedCount += 1;
      },
    });
    assert.equal(start2.error, null);

    const invalidRes = await manager.submitOtpCode({
      code: '9999',
      webBaseUrl: 'https://hh.ru',
      scrapeResume: async () => ({ hhResumeTitle: 'Unused', resumeRawText: 'Unused' }),
      isLoginPage: () => false,
      confirmTimeoutMs: 500,
    });
    assert.equal(invalidRes.data, null);
    assert.equal(invalidRes.error, 'Неверный код');
    assert.equal(manager.hasActiveSession(), true);
    assert.equal(closedCount, 0);

    await new Promise((r) => setTimeout(r, 95));
    assert.equal(manager.hasActiveSession(), false);
    assert.equal(closedCount, 1);
    assert.equal(contextClosed, true);
  });

  it('syncs DefaultPlaywrightBrowserDriver.hasActiveOtpSession with HhHybridService.isOtpLoginActive()', async () => {
    const { sqlite, db } = createTestDatabase();
    try {
      const configStore = new ConfigStoreService(db);
      configStore.ensureDefaults();
      configStore.set('HH_IS_LOGGED_IN', 'true');

      let otpStepReached = false;
      let contextCloseCalls = 0;

      const fakePage = {
        url: () => 'https://hh.ru/account/login',
        goto: async () => {},
        waitForTimeout: async () => new Promise((r) => setTimeout(r, 5)),
        locator: (selector: string) => {
          const isPhoneInput = selector.includes('magritte-phone-input-national-number-input');
          const isSubmitBtn = selector.includes('submit-button');
          const isOtpInput = selector.includes('applicant-login-input-otp');
          const matched =
            (!otpStepReached && isPhoneInput) ||
            isSubmitBtn ||
            (otpStepReached && isOtpInput);
          return {
            count: async () => (matched ? 1 : 0),
            first: () => ({
              count: async () => (matched ? 1 : 0),
              isVisible: async () => matched,
              waitFor: async () => {},
              fill: async () => {},
              click: async () => {
                if (isSubmitBtn) {
                  otpStepReached = true;
                }
              },
              innerText: async () => '',
              getAttribute: async (attr: string) =>
                otpStepReached && isOtpInput && attr === 'data-qa'
                  ? 'applicant-login-input-otp'
                  : null,
            }),
          };
        },
      } as unknown as Page;

      const fakeContext = {
        pages: () => [fakePage],
        newPage: async () => fakePage,
        close: async () => {
          contextCloseCalls += 1;
        },
      } as unknown as BrowserContext;

      let launchCount = 0;
      const driver = new DefaultPlaywrightBrowserDriver({
        keepWarmMs: 0,
        blockHeavyResources: false,
        launchPersistentContext: async () => {
          launchCount += 1;
          return fakeContext;
        },
      });
      const service = new HhHybridService(configStore, db, { customDriver: driver });

      assert.equal(driver.hasActiveOtpSession(), false);
      assert.equal(service.isOtpLoginActive(), false);

      const startRes = await service.startHeadlessOtpLogin('+79991234567');
      assert.equal(startRes.error, null);
      assert.equal(driver.hasActiveOtpSession(), true);
      assert.equal(service.isOtpLoginActive(), true);
      assert.equal(launchCount, 1);

      const blockedBump = await service.bumpResume();
      assert.equal(blockedBump.error, 'Браузер занят входом по коду HH.ru.');
      assert.equal(launchCount, 1);

      await service.cancelHeadlessOtpLogin();
      assert.equal(driver.hasActiveOtpSession(), false);
      assert.equal(service.isOtpLoginActive(), false);
      assert.equal(contextCloseCalls, 1);
    } finally {
      sqlite.close();
    }
  });

  it('preserves otpLoginActive on retryable validation errors when mock driver omits hasActiveOtpSession', async () => {
    const { sqlite, db } = createTestDatabase();
    try {
      const configStore = new ConfigStoreService(db);
      configStore.ensureDefaults();
      configStore.set('HH_IS_LOGGED_IN', 'true');

      let submitBehavior: 'validation_error' | 'captcha' | 'expired' | 'success' = 'validation_error';
      const mockDriverWithoutHasActive: PlaywrightBrowserDriver = {
        startHeadlessOtpLogin: async () => ({
          data: { step: 'otp_sent', method: 'phone' },
          error: null,
        }),
        submitHeadlessOtpCode: async () => {
          if (submitBehavior === 'validation_error') {
            return { data: null, error: 'Неверный код подтверждения' };
          }
          if (submitBehavior === 'captcha') {
            return { data: null, error: 'CAPTCHA_REQUIRED' };
          }
          if (submitBehavior === 'expired') {
            return { data: null, error: 'Сессия ввода кода истекла. Начните вход заново.' };
          }
          return { data: { hhResumeTitle: 'Dev', resumeRawText: 'Опыт работы: 5 лет' }, error: null };
        },
        cancelHeadlessOtpLogin: async () => {},
        loginAndScrapeResume: async () => ({ data: { hhResumeTitle: 'Dev', resumeRawText: 'Raw' }, error: null }),
        searchVacanciesInBrowser: async () => ({ data: { items: [], found: 0, page: 0, pages: 0, per_page: 20 }, error: null }),
        scrapeVacancyDetailsInBrowser: async () => ({ data: null as unknown as ScrapedVacancyDetailsResult, error: 'unused' }),
        applyInBrowser: async () => ({ data: true, error: null }),
        scrapeNegotiationsInBrowser: async () => ({ data: [], error: null }),
        bumpResumeInBrowser: async () => ({ data: 'bumped', error: null }),
      };

      const service = new HhHybridService(configStore, db, {
        customDriver: mockDriverWithoutHasActive,
      });

      await service.startHeadlessOtpLogin('+79991234567');
      assert.equal(service.isOtpLoginActive(), true);

      const retryableErr = await service.submitHeadlessOtpCode('1111');
      assert.equal(retryableErr.error, 'Неверный код подтверждения');
      assert.equal(service.isOtpLoginActive(), true);

      const stillBlocked = await service.bumpResume();
      assert.equal(stillBlocked.error, 'Браузер занят входом по коду HH.ru.');

      submitBehavior = 'captcha';
      const captchaErr = await service.submitHeadlessOtpCode('2222');
      assert.equal(captchaErr.error, 'CAPTCHA_REQUIRED');
      assert.equal(service.isOtpLoginActive(), false);

      await service.startHeadlessOtpLogin('+79991234567');
      assert.equal(service.isOtpLoginActive(), true);
      submitBehavior = 'expired';
      const expiredErr = await service.submitHeadlessOtpCode('3333');
      assert.match(expiredErr.error ?? '', /истекла/);
      assert.equal(service.isOtpLoginActive(), false);

      await service.startHeadlessOtpLogin('+79991234567');
      assert.equal(service.isOtpLoginActive(), true);
      submitBehavior = 'success';
      const successRes = await service.submitHeadlessOtpCode('4444');
      assert.equal(successRes.error, null);
      assert.equal(service.isOtpLoginActive(), false);
    } finally {
      sqlite.close();
    }
  });
});

