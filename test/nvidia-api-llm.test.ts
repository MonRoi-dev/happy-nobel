import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createDatabaseContext } from '../src/db/index.ts';
import { ConfigStoreService } from '../src/modules/config-store/index.ts';
import {
  DEFAULT_NVIDIA_BASE_URL,
  DEFAULT_NVIDIA_MODEL,
  GamingModeService,
  LlmReplyService,
  LlmService,
  buildChatCompletionsUrl,
  buildModelsUrl,
  resolveEffectiveLlmConfig,
} from '../src/modules/llm/index.ts';
import { isHhLoginPageContent } from '../src/modules/hh-hybrid/hh-playwright.driver.ts';

function createMemoryConfigStore(): {
  configStore: ConfigStoreService;
  cleanup: () => void;
} {
  const dbCtx = createDatabaseContext(':memory:');
  const configStore = new ConfigStoreService(dbCtx.db);
  configStore.ensureDefaults();
  return {
    configStore,
    cleanup: () => dbCtx.close(),
  };
}

describe('NVIDIA OpenAI-compatible LLM provider integration', () => {
  it('builds chat completions and models URLs cleanly for various baseUrl formats', () => {
    assert.equal(
      buildChatCompletionsUrl('https://integrate.api.nvidia.com/v1'),
      'https://integrate.api.nvidia.com/v1/chat/completions'
    );
    assert.equal(
      buildChatCompletionsUrl('https://integrate.api.nvidia.com/v1/chat/completions'),
      'https://integrate.api.nvidia.com/v1/chat/completions'
    );
    assert.equal(
      buildChatCompletionsUrl('https://integrate.api.nvidia.com'),
      'https://integrate.api.nvidia.com/v1/chat/completions'
    );
    assert.equal(
      buildModelsUrl('https://integrate.api.nvidia.com/v1/chat/completions'),
      'https://integrate.api.nvidia.com/v1/models'
    );
  });

  it('defaults to NVIDIA endpoint and model when LLM_API_KEY is configured', () => {
    const { configStore, cleanup } = createMemoryConfigStore();
    try {
      configStore.set('LLM_API_KEY', 'nvapi-test-key');
      const effective = resolveEffectiveLlmConfig(configStore);
      assert.equal(effective.isOpenAiCompat, true);
      assert.equal(effective.baseUrl, DEFAULT_NVIDIA_BASE_URL);
      assert.equal(effective.model, DEFAULT_NVIDIA_MODEL);
      assert.equal(effective.apiKey, 'nvapi-test-key');
    } finally {
      cleanup();
    }
  });

  it('routes LlmService evaluateVacancy, inspectStatus, listAvailableModels, and unloadModel via NVIDIA API', async () => {
    const { configStore, cleanup } = createMemoryConfigStore();
    try {
      configStore.set('LLM_API_KEY', 'nvapi-unit-secret');
      const calls: Array<{ url: string; method: string; auth: string | null; body?: Record<string, unknown> }> = [];

      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const headers = new Headers(init?.headers);
        const auth = headers.get('authorization');
        const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
        calls.push({ url, method, auth, body });

        if (url.endsWith('/v1/models')) {
          return new Response(
            JSON.stringify({
              data: [{ id: DEFAULT_NVIDIA_MODEL, created: 1700000000 }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }

        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    matchScore: 88,
                    reasoning: 'Отличное совпадение по Node.js и TypeScript.',
                    coverLetter:
                      'Добрый день, команда Acme! Пишу по вакансии Senior Backend Engineer: последние 5 лет разрабатывал сервисы на Node.js и TypeScript, настраивал PostgreSQL и очереди задач. Буду рад обсудить детали.',
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      };

      const gamingMode = new GamingModeService(configStore, { customFetch: mockFetch, autoSpawnDaemon: false });
      const startRes = await gamingMode.start();
      assert.equal(startRes.error, null);
      assert.equal(startRes.data, true);

      const routeRes = await gamingMode.resolveRoutingTarget();
      assert.equal(routeRes.data?.provider, 'cloud');
      assert.equal(routeRes.data?.reason, 'cloud_api');
      assert.equal(calls.length, 0);

      const llm = new LlmService(configStore, undefined, gamingMode, { fetch: mockFetch });

      const statusRes = await llm.inspectStatus();
      assert.equal(statusRes.error, null);
      assert.equal(statusRes.data?.isOnline, true);
      assert.equal(statusRes.data?.activeProvider, 'cloud');
      assert.equal(statusRes.data?.isConfiguredModelInstalled, true);
      assert.equal(statusRes.data?.isConfiguredModelLoaded, true);

      const evalRes = await llm.evaluateVacancy({
        resumeRawText: 'Senior Node.js TypeScript developer with 6 years of backend experience.',
        vacancyTitle: 'Senior Backend Engineer',
        companyName: 'Acme',
        vacancyDescription: 'Looking for a Node.js and TypeScript engineer for high-load APIs.',
      });
      assert.equal(evalRes.error, null);
      assert.equal(evalRes.data?.matchScore, 88);
      assert.ok((evalRes.data?.coverLetter.length ?? 0) > 20);

      const chatCall = calls.find((c) => c.url.endsWith('/v1/chat/completions'));
      assert.ok(chatCall);
      assert.equal(chatCall.auth, 'Bearer nvapi-unit-secret');
      assert.equal(chatCall.body?.model, DEFAULT_NVIDIA_MODEL);
      assert.equal(chatCall.body?.stream, false);
      assert.deepEqual(chatCall.body?.response_format, { type: 'json_object' });
      assert.deepEqual(chatCall.body?.chat_template_kwargs, { enable_thinking: false });

      const callsBeforeUnload = calls.length;
      const unloadRes = await llm.unloadModel();
      assert.equal(unloadRes.data, true);
      assert.equal(calls.length, callsBeforeUnload);
    } finally {
      cleanup();
    }
  });

  it('routes LlmReplyService.generateEmployerReply via NVIDIA OpenAI-compatible API', async () => {
    const { configStore, cleanup } = createMemoryConfigStore();
    try {
      configStore.set('LLM_API_KEY', 'nvapi-reply-secret');
      let capturedUrl = '';
      let capturedAuth = '';
      let capturedBody: Record<string, unknown> = {};

      const mockFetch: typeof fetch = async (input, init) => {
        capturedUrl = String(input);
        capturedAuth = new Headers(init?.headers).get('authorization') ?? '';
        capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    replyText: 'Добрый день! Да, готов созвониться завтра в 15:00 по Москве.',
                    confidenceScore: 94,
                    summaryOfIntent: 'Согласование времени собеседования',
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      };

      const replyService = new LlmReplyService(configStore, { customFetch: mockFetch });
      const res = await replyService.generateEmployerReply({
        resumeRawText: 'Senior Node.js developer with 6 years of experience.',
        companyName: 'Acme',
        positionTitle: 'Senior Backend Engineer',
        chatHistory: [],
        lastUnreadText: 'Здравствуйте! Удобно ли созвониться завтра в 15:00?',
      });

      assert.equal(res.error, null);
      assert.equal(res.data?.confidenceScore, 94);
      assert.equal(capturedUrl, 'https://integrate.api.nvidia.com/v1/chat/completions');
      assert.equal(capturedAuth, 'Bearer nvapi-reply-secret');
      assert.equal(capturedBody.model, DEFAULT_NVIDIA_MODEL);
      assert.equal(capturedBody.stream, false);
    } finally {
      cleanup();
    }
  });

  it('detects HH.ru login page HTML text so resumeRawText is not overwritten with login prompt', () => {
    assert.equal(
      isHhLoginPageContent('Чтобы сайт был удобнее, используем cookies Войти Телефон Почта Обязательное поле Войти с паролем Войти с помощью'),
      true
    );
    assert.equal(
      isHhLoginPageContent('Разработчик Node.js 210 000 ₽ Опыт работы: 5 лет 4 месяца Senior Node.js Backend Developer'),
      false
    );
  });
});
