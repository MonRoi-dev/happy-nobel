import type { BrowserContext, Page } from 'playwright';
import { createLogger } from '../../utils/logger.ts';
import type { SafeResult } from '../config-store/index.ts';
import { HhCaptchaDetector } from './hh-captcha.detector.ts';

const logger = createLogger('HhHeadlessLogin');
const captchaDetector = new HhCaptchaDetector();

export interface ParsedHhCookie {
  readonly name: string;
  readonly value: string;
  readonly domain: string;
  readonly path: string;
  readonly secure: boolean;
  readonly httpOnly: boolean;
  readonly sameSite: 'Lax' | 'None' | 'Strict';
  readonly expires: number;
}

const DEFAULT_COOKIE_TTL_SEC = 180 * 24 * 60 * 60;

function defaultCookieExpires(): number {
  return Math.floor(Date.now() / 1000) + DEFAULT_COOKIE_TTL_SEC;
}

const COOKIE_TOKEN_NAME_REGEX = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const COOKIE_HEADER_ATTRIBUTES = new Set([
  'domain',
  'path',
  'expires',
  'max-age',
  'samesite',
  'secure',
  'httponly',
  'priority',
  'partitioned',
]);

function isAllowedHhDomain(rawDomain: string): boolean {
  const lower = rawDomain.trim().toLowerCase();
  if (!lower || lower.startsWith('..') || !/^[a-z0-9.-]+$/.test(lower)) {
    return false;
  }
  const normalizedDomain = lower.startsWith('.') ? lower.slice(1) : lower;
  return normalizedDomain === 'hh.ru' || normalizedDomain.endsWith('.hh.ru');
}

export function parseHhCookiesInput(raw: string): ParsedHhCookie[] {
  const trimmed = raw.trim();
  if (!trimmed) {
    return [];
  }

  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as Array<{
        name?: unknown;
        value?: unknown;
        domain?: unknown;
        path?: unknown;
        secure?: unknown;
        httpOnly?: unknown;
        expirationDate?: unknown;
        expires?: unknown;
      }>;
      if (!Array.isArray(parsed)) {
        return [];
      }
      const cookies: ParsedHhCookie[] = [];
      for (const item of parsed) {
        if (!item || typeof item !== 'object') {
          continue;
        }
        if (typeof item.name !== 'string' || typeof item.value !== 'string') {
          continue;
        }
        const name = item.name.trim();
        const value = item.value.trim();
        if (!name || !value || /[\r\n]/.test(name) || /[\r\n]/.test(value)) {
          continue;
        }
        const rawDomain = typeof item.domain === 'string' && item.domain.trim() ? item.domain.trim() : '.hh.ru';
        if (!isAllowedHhDomain(rawDomain)) {
          continue;
        }
        const rawExp =
          typeof item.expires === 'number' && item.expires > 0
            ? item.expires
            : typeof item.expirationDate === 'number' && item.expirationDate > 0
              ? Math.floor(item.expirationDate)
              : defaultCookieExpires();
        cookies.push({
          name,
          value,
          domain: rawDomain.toLowerCase(),
          path: typeof item.path === 'string' && item.path.startsWith('/') ? item.path : '/',
          secure: typeof item.secure === 'boolean' ? item.secure : true,
          httpOnly: typeof item.httpOnly === 'boolean' ? item.httpOnly : name === 'hhtoken',
          sameSite: 'Lax',
          expires: rawExp,
        });
      }
      return cookies.some((c) => c.name === 'hhtoken') ? cookies : [];
    } catch {
      return [];
    }
  }

  if (trimmed.startsWith('{')) {
    return [];
  }

  const cleanedHeader = trimmed.replace(/^(?:set-)?cookie\s*:\s*/i, '');
  if (cleanedHeader.includes('=')) {
    if (/[\r\n]/.test(cleanedHeader)) {
      return [];
    }
    const cookies: ParsedHhCookie[] = [];
    for (const part of cleanedHeader.split(';')) {
      const segment = part.trim();
      if (!segment) {
        continue;
      }
      const idx = segment.indexOf('=');
      if (idx <= 0) {
        continue;
      }
      const name = segment.slice(0, idx).trim();
      let value = segment.slice(idx + 1).trim();
      if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
        value = value.slice(1, -1).trim();
      }
      if (!name || !value) {
        continue;
      }
      const lowerName = name.toLowerCase();
      if (COOKIE_HEADER_ATTRIBUTES.has(lowerName)) {
        if (lowerName === 'domain' && !isAllowedHhDomain(value)) {
          return [];
        }
        continue;
      }
      if (!COOKIE_TOKEN_NAME_REGEX.test(name)) {
        continue;
      }
      cookies.push({
        name,
        value,
        domain: '.hh.ru',
        path: '/',
        secure: true,
        httpOnly: name === 'hhtoken',
        sameSite: 'Lax',
        expires: defaultCookieExpires(),
      });
    }
    return cookies.some((c) => c.name === 'hhtoken') ? cookies : [];
  }

  if (!/\s/.test(trimmed) && trimmed.length >= 16) {
    return [
      {
        name: 'hhtoken',
        value: trimmed,
        domain: '.hh.ru',
        path: '/',
        secure: true,
        httpOnly: true,
        sameSite: 'Lax',
        expires: defaultCookieExpires(),
      },
    ];
  }

  return [];
}

export function normalizeRuPhoneForHhInput(rawPhone: string): string {
  const digits = rawPhone.replace(/\D/g, '');
  if (digits.length === 11 && (digits.startsWith('7') || digits.startsWith('8'))) {
    return digits.slice(1);
  }
  return digits;
}

interface ActiveOtpSession {
  readonly context: BrowserContext;
  readonly page: Page;
  readonly sessionDir: string;
  timer: ReturnType<typeof setTimeout>;
  readonly ttlMs: number;
  readonly onSessionClosed?: () => void;
}

const OTP_SESSION_TTL_MS = 5 * 60_000;
const OTP_INPUT_SELECTOR =
  'input[data-qa="applicant-login-input-otp"], input[name="otp"], input[autocomplete="one-time-code"]';

export class HeadlessHhOtpLoginManager {
  private activeSession: ActiveOtpSession | null = null;
  private readonly defaultTtlMs: number;

  constructor(defaultTtlMs = OTP_SESSION_TTL_MS) {
    this.defaultTtlMs = defaultTtlMs;
  }

  public hasActiveSession(): boolean {
    return this.activeSession !== null;
  }

  private createSessionTimer(ttlMs: number): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      void this.cancel();
    }, ttlMs);
    timer.unref?.();
    return timer;
  }

  public async cancel(): Promise<void> {
    const session = this.activeSession;
    this.activeSession = null;
    if (!session) {
      return;
    }
    clearTimeout(session.timer);
    try {
      await session.context.close().catch(() => undefined);
    } finally {
      try {
        session.onSessionClosed?.();
      } catch {
        // Ignore cleanup callback errors
      }
    }
  }

  public async startOtpLogin(params: {
    readonly sessionDir: string;
    readonly webBaseUrl: string;
    readonly credential: string;
    readonly launchPersistentContext: (
      sessionDir: string,
      options?: { headless?: boolean; viewport?: { width: number; height: number } }
    ) => Promise<BrowserContext>;
    readonly onSessionClosed?: () => void;
    readonly ttlMs?: number;
    readonly otpWaitTimeoutMs?: number;
  }): Promise<SafeResult<{ step: 'otp_sent'; method: 'email' | 'phone' }>> {
    const credential = params.credential.trim();
    if (credential.length < 5) {
      return { data: null, error: 'Введите корректный email или номер телефона.' };
    }

    await this.cancel();

    const isEmail = credential.includes('@');
    let context: BrowserContext | null = null;
    try {
      context = await params.launchPersistentContext(params.sessionDir, {
        headless: true,
        viewport: { width: 1280, height: 840 },
      });
      const page = context.pages()[0] ?? (await context.newPage());
      await page.goto(`${params.webBaseUrl}/account/login`, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(1500);

      const initialCaptcha = await captchaDetector.detectCaptchaOnPage(page);
      if (initialCaptcha.detected) {
        await context.close().catch(() => undefined);
        return { data: null, error: 'CAPTCHA_REQUIRED' };
      }

      const applicantTypeCard = page.locator('[data-qa="account-type-card-APPLICANT"]').first();
      if ((await applicantTypeCard.count().catch(() => 0)) > 0 && (await applicantTypeCard.isVisible().catch(() => false))) {
        await applicantTypeCard.click({ timeout: 3000 }).catch(() => undefined);
        const step0Submit = page.locator('button[data-qa="submit-button"]').first();
        await step0Submit.click({ timeout: 5000 });
        await page
          .locator('[data-qa="credential-type-switch"], input[data-qa="magritte-phone-input-national-number-input"], input[data-qa="applicant-login-input-email"]')
          .first()
          .waitFor({ state: 'visible', timeout: 10_000 });
      }

      let loginInput: ReturnType<Page['locator']> | null = null;
      if (isEmail) {
        const emailTab = page
          .locator('[data-qa^="credential-type-email"], [data-qa^="credential-type-EMAIL"], label:has-text("Почта"), button:has-text("Почта")')
          .first();
        if ((await emailTab.count().catch(() => 0)) > 0) {
          await emailTab.click({ timeout: 3000, force: true }).catch(() => undefined);
          await page.waitForTimeout(400);
        }
        const emailInput = page
          .locator(
            'input[data-qa="applicant-login-input-email"], input[name="login"], input[type="email"], form input[type="text"]'
          )
          .first();
        await emailInput.waitFor({ state: 'visible', timeout: 8000 });
        await emailInput.fill(credential);
        loginInput = emailInput;
      } else {
        const phoneTab = page
          .locator('[data-qa^="credential-type-phone"], [data-qa^="credential-type-PHONE"], label:has-text("Телефон"), button:has-text("Телефон")')
          .first();
        if ((await phoneTab.count().catch(() => 0)) > 0) {
          await phoneTab.click({ timeout: 3000, force: true }).catch(() => undefined);
          await page.waitForTimeout(400);
        }
        const phoneInput = page
          .locator(
            'input[data-qa="magritte-phone-input-national-number-input"], input[type="tel"], input[name="login"]'
          )
          .first();
        await phoneInput.waitFor({ state: 'visible', timeout: 8000 });
        await phoneInput.fill(normalizeRuPhoneForHhInput(credential));
        loginInput = phoneInput;
      }

      const initialUrl = typeof page.url === 'function' ? page.url() : '';
      const submitBtn = page
        .locator('button[data-qa="submit-button"], button[type="submit"], button:has-text("Дальше")')
        .first();
      await submitBtn.click({ timeout: 5000 });

      const deadline = Date.now() + (params.otpWaitTimeoutMs ?? 10_000);
      while (Date.now() < deadline) {
        await page.waitForTimeout(500);

        const captchaCheck = await captchaDetector.detectCaptchaOnPage(page);
        if (captchaCheck.detected) {
          await context.close().catch(() => undefined);
          return { data: null, error: 'CAPTCHA_REQUIRED' };
        }

        const otpInput = page.locator(OTP_INPUT_SELECTOR).first();
        if ((await otpInput.count().catch(() => 0)) > 0 && (await otpInput.isVisible().catch(() => false))) {
          const currentUrl = typeof page.url === 'function' ? page.url() : initialUrl;
          const urlChanged = currentUrl !== initialUrl;
          const loginStillVisible = loginInput
            ? await loginInput.isVisible().catch(() => false)
            : false;

          let matchedExplicitOtpSelector = false;
          if (typeof otpInput.getAttribute === 'function') {
            const [qa, name, autocomplete] = await Promise.all([
              otpInput.getAttribute('data-qa').catch(() => null),
              otpInput.getAttribute('name').catch(() => null),
              otpInput.getAttribute('autocomplete').catch(() => null),
            ]);
            matchedExplicitOtpSelector =
              Boolean(qa && qa.includes('otp')) ||
              name === 'otp' ||
              autocomplete === 'one-time-code';
          } else {
            matchedExplicitOtpSelector = true;
          }

          if (!loginInput || urlChanged || !loginStillVisible || matchedExplicitOtpSelector) {
            const ttlMs = params.ttlMs ?? this.defaultTtlMs;
            const timer = this.createSessionTimer(ttlMs);
            this.activeSession = {
              context,
              page,
              sessionDir: params.sessionDir,
              timer,
              ttlMs,
              onSessionClosed: params.onSessionClosed,
            };
            logger.info(`Код подтверждения HH.ru запрошен (${isEmail ? 'email' : 'phone'}).`);
            return { data: { step: 'otp_sent', method: isEmail ? 'email' : 'phone' }, error: null };
          }
        }

        const errorLocator = page
          .locator('[data-qa="account-login-error"], [data-qa="form-helper-error"], .bloko-form-error')
          .first();
        if ((await errorLocator.count().catch(() => 0)) > 0 && (await errorLocator.isVisible().catch(() => false))) {
          const errText = (await errorLocator.innerText().catch(() => '')).trim();
          if (errText) {
            await context.close().catch(() => undefined);
            return { data: null, error: errText };
          }
        }
      }

      await context.close().catch(() => undefined);
      return {
        data: null,
        error: 'HH.ru не показал поле ввода кода (возможно, потребовалась капча). Используйте вход через Cookie (hhtoken).',
      };
    } catch (err) {
      if (context) {
        await context.close().catch(() => undefined);
      }
      const message = err instanceof Error ? err.message : 'Ошибка запуска входа в HH.ru';
      return { data: null, error: message };
    }
  }

  public async submitOtpCode(params: {
    readonly code: string;
    readonly webBaseUrl: string;
    readonly scrapeResume: (
      page: Page,
      webBaseUrl: string
    ) => Promise<{ hhResumeTitle: string; resumeRawText: string }>;
    readonly isLoginPage: (text: string) => boolean;
    readonly confirmTimeoutMs?: number;
  }): Promise<SafeResult<{ hhResumeTitle: string; resumeRawText: string }>> {
    const session = this.activeSession;
    if (!session) {
      return { data: null, error: 'Сессия ввода кода истекла. Начните вход заново.' };
    }

    clearTimeout(session.timer);

    const cleanCode = params.code.replace(/\D/g, '').trim();
    if (cleanCode.length < 4) {
      if (this.activeSession === session) {
        session.timer = this.createSessionTimer(session.ttlMs);
      }
      return { data: null, error: 'Код подтверждения должен содержать минимум 4 цифры.' };
    }

    const { page } = session;
    try {
      const otpInput = page.locator(OTP_INPUT_SELECTOR).first();
      await otpInput.waitFor({ state: 'visible', timeout: 5000 });
      await otpInput.fill(cleanCode);

      const confirmBtn = page
        .locator(
          'button[data-qa="submit-button"], button[type="submit"], button:has-text("Подтвердить"), button:has-text("Войти")'
        )
        .first();
      if ((await confirmBtn.count().catch(() => 0)) > 0 && (await confirmBtn.isVisible().catch(() => false))) {
        await confirmBtn.click({ timeout: 3000 }).catch(() => undefined);
      }

      const deadline = Date.now() + (params.confirmTimeoutMs ?? 12_000);
      while (Date.now() < deadline) {
        await page.waitForTimeout(500);
        const currentUrl = page.url();
        if (!currentUrl.includes('/account/login') && !currentUrl.includes('/account/signup')) {
          break;
        }
        const captchaCheck = await captchaDetector.detectCaptchaOnPage(page);
        if (captchaCheck.detected) {
          await this.cancel();
          return { data: null, error: 'CAPTCHA_REQUIRED' };
        }
        const errorLocator = page
          .locator('[data-qa="account-login-error"], [data-qa="form-helper-error"]')
          .first();
        if ((await errorLocator.count().catch(() => 0)) > 0 && (await errorLocator.isVisible().catch(() => false))) {
          const errText = (await errorLocator.innerText().catch(() => '')).trim();
          if (errText) {
            if (this.activeSession === session) {
              session.timer = this.createSessionTimer(session.ttlMs);
            }
            return { data: null, error: errText };
          }
        }
      }

      if (page.url().includes('/account/login') || page.url().includes('/account/signup')) {
        await this.cancel();
        return { data: null, error: 'Не удалось подтвердить код HH.ru. Попробуйте снова или используйте Cookie (hhtoken).' };
      }

      await page.goto(`${params.webBaseUrl}/applicant/resumes`, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(2000);
      const scraped = await params.scrapeResume(page, params.webBaseUrl);
      await this.cancel();

      if (params.isLoginPage(scraped.resumeRawText)) {
        return { data: null, error: 'HH_SESSION_NOT_LOGGED_IN' };
      }

      logger.info(`Headless OTP вход в HH.ru выполнен: "${scraped.hhResumeTitle}".`);
      return { data: scraped, error: null };
    } catch (err) {
      await this.cancel();
      const message = err instanceof Error ? err.message : 'Ошибка подтверждения кода HH.ru';
      return { data: null, error: message };
    }
  }
}
