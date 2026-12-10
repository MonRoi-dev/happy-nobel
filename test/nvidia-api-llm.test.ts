import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createDatabaseContext } from '../src/db/index.ts';
import { ConfigStoreService } from '../src/modules/config-store/index.ts';
import {
  DEFAULT_NVIDIA_BASE_URL,
  DEFAULT_NVIDIA_MODEL,
  DEFAULT_OLLAMA_BASE_URL,
  DEFAULT_OLLAMA_MODEL,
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

  it('LLM_PROVIDER=ollama explicitly ignores LLM_API_KEY and /v1 URL heuristics in config and LlmService', async () => {
    const { configStore, cleanup } = createMemoryConfigStore();
    const prevEnvProvider = process.env.LLM_PROVIDER;
    const prevEnvKey = process.env.LLM_API_KEY;
    try {
      process.env.LLM_API_KEY = 'nvapi-env-key';
      configStore.set('LLM_API_KEY', 'nvapi-stored-key');
      configStore.set('LLM_PROVIDER', 'ollama');

      const effective = resolveEffectiveLlmConfig(configStore);
      assert.equal(effective.provider, 'ollama');
      assert.equal(effective.isOpenAiCompat, false);
      assert.equal(effective.apiKey, null);
      assert.equal(effective.baseUrl, DEFAULT_OLLAMA_BASE_URL);
      assert.equal(effective.model, DEFAULT_OLLAMA_MODEL);

      configStore.set('LLM_BASE_URL', 'http://127.0.0.1:11434/v1');
      const v1Effective = resolveEffectiveLlmConfig(configStore);
      assert.equal(v1Effective.isOpenAiCompat, false);
      assert.equal(v1Effective.apiKey, null);

      configStore.set('LLM_BASE_URL', DEFAULT_OLLAMA_BASE_URL);
      const calls: Array<{ url: string; method: string; auth: string | null }> = [];
      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const auth = new Headers(init?.headers).get('authorization');
        calls.push({ url, method, auth });

        if (url.endsWith('/api/tags')) {
          return new Response(
            JSON.stringify({ models: [{ name: DEFAULT_OLLAMA_MODEL, size: 1024 }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.endsWith('/api/ps')) {
          return new Response(
            JSON.stringify({ models: [{ name: DEFAULT_OLLAMA_MODEL, size_vram: 512 }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.endsWith('/api/generate')) {
          return new Response(JSON.stringify({ done: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.endsWith('/api/chat')) {
          return new Response(
            JSON.stringify({
              model: DEFAULT_OLLAMA_MODEL,
              created_at: new Date().toISOString(),
              message: {
                role: 'assistant',
                content: JSON.stringify({
                  matchScore: 86,
                  reasoning: 'Хорошее совпадение по Node.js.',
                  coverLetter:
                    'Добрый день, команда Acme! Работаю с Node.js и TypeScript более 5 лет, проектировал API и оптимизировал запросы в PostgreSQL. Буду рад обсудить задачи.',
                }),
              },
              done: true,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        throw new Error(`Unexpected URL called: ${url}`);
      };

      const llm = new LlmService(configStore, undefined, undefined, { fetch: mockFetch });
      const statusRes = await llm.inspectStatus();
      assert.equal(statusRes.error, null);
      assert.equal(statusRes.data?.isOnline, true);
      assert.equal(statusRes.data?.activeProvider, 'gpu');

      const modelsRes = await llm.listAvailableModels();
      assert.equal(modelsRes.error, null);
      assert.equal(modelsRes.data?.[0]?.name, DEFAULT_OLLAMA_MODEL);

      const evalRes = await llm.evaluateVacancy({
        resumeRawText: 'Senior Node.js TypeScript developer with 6 years experience.',
        vacancyTitle: 'Backend Engineer',
        companyName: 'Acme',
        vacancyDescription: 'Looking for Node.js and PostgreSQL engineer.',
      });
      assert.equal(evalRes.error, null);
      assert.equal(evalRes.data?.matchScore, 86);

      const unloadRes = await llm.unloadModel();
      assert.equal(unloadRes.error, null);
      assert.equal(unloadRes.data, true);

      assert.ok(calls.some((c) => c.url.endsWith('/api/tags')));
      assert.ok(calls.some((c) => c.url.endsWith('/api/chat')));
      assert.ok(calls.some((c) => c.url.endsWith('/api/generate')));
      assert.equal(calls.some((c) => c.url.includes('/v1/')), false);
      assert.equal(calls.some((c) => c.auth !== null), false);
    } finally {
      if (prevEnvProvider === undefined) {
        delete process.env.LLM_PROVIDER;
      } else {
        process.env.LLM_PROVIDER = prevEnvProvider;
      }
      if (prevEnvKey === undefined) {
        delete process.env.LLM_API_KEY;
      } else {
        process.env.LLM_API_KEY = prevEnvKey;
      }
      cleanup();
    }
  });

  it('LLM_PROVIDER=openai_compat forces OpenAI-compatible routing even without LLM_API_KEY', async () => {
    const { configStore, cleanup } = createMemoryConfigStore();
    const prevEnvProvider = process.env.LLM_PROVIDER;
    const prevEnvKey = process.env.LLM_API_KEY;
    const prevNvidiaKey = process.env.NVIDIA_API_KEY;
    try {
      delete process.env.LLM_PROVIDER;
      delete process.env.LLM_API_KEY;
      delete process.env.NVIDIA_API_KEY;

      configStore.set('LLM_PROVIDER', 'openai_compat');
      const defaultEffective = resolveEffectiveLlmConfig(configStore);
      assert.equal(defaultEffective.provider, 'openai_compat');
      assert.equal(defaultEffective.isOpenAiCompat, true);
      assert.equal(defaultEffective.apiKey, null);
      assert.equal(defaultEffective.baseUrl, DEFAULT_NVIDIA_BASE_URL);
      assert.equal(defaultEffective.model, DEFAULT_NVIDIA_MODEL);

      configStore.set('LLM_BASE_URL', 'http://127.0.0.1:1234');
      configStore.set('LLM_MODEL_NAME', 'local-vllm-model');
      const customEffective = resolveEffectiveLlmConfig(configStore);
      assert.equal(customEffective.isOpenAiCompat, true);
      assert.equal(customEffective.baseUrl, 'http://127.0.0.1:1234');
      assert.equal(customEffective.model, 'local-vllm-model');

      let capturedUrl = '';
      const mockFetch: typeof fetch = async (input) => {
        capturedUrl = String(input);
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    coverLetter:
                      'Здравствуйте, команда Acme! Имею опыт более 5 лет с Node.js и TypeScript, настраивал интеграции и БД. Буду рад пообщаться.',
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      };

      const llm = new LlmService(configStore, undefined, undefined, { fetch: mockFetch });
      const letterRes = await llm.generateCoverLetter({
        resumeRawText: 'Senior Node.js TypeScript developer with 6 years experience.',
        vacancyTitle: 'Backend Engineer',
        companyName: 'Acme',
        vacancyDescription: 'Looking for Node.js and TypeScript engineer.',
      });
      assert.equal(letterRes.error, null);
      assert.equal(capturedUrl, 'http://127.0.0.1:1234/v1/chat/completions');
    } finally {
      if (prevEnvProvider === undefined) {
        delete process.env.LLM_PROVIDER;
      } else {
        process.env.LLM_PROVIDER = prevEnvProvider;
      }
      if (prevEnvKey === undefined) {
        delete process.env.LLM_API_KEY;
      } else {
        process.env.LLM_API_KEY = prevEnvKey;
      }
      if (prevNvidiaKey === undefined) {
        delete process.env.NVIDIA_API_KEY;
      } else {
        process.env.NVIDIA_API_KEY = prevNvidiaKey;
      }
      cleanup();
    }
  });

  it('LLM_PROVIDER=ollama allows process.env.LLM_BASE_URL and LLM_MODEL_NAME to override ensureDefaults()', () => {
    const { configStore, cleanup } = createMemoryConfigStore();
    const prevEnvProvider = process.env.LLM_PROVIDER;
    const prevEnvUrl = process.env.LLM_BASE_URL;
    const prevEnvModel = process.env.LLM_MODEL_NAME;
    const prevEnvKey = process.env.LLM_API_KEY;
    try {
      process.env.LLM_PROVIDER = 'ollama';
      process.env.LLM_BASE_URL = 'http://192.168.1.42:11434';
      process.env.LLM_MODEL_NAME = 'qwen2.5:32b';
      process.env.LLM_API_KEY = 'nvapi-ignored-for-ollama';

      const effective = resolveEffectiveLlmConfig(configStore);
      assert.equal(effective.provider, 'ollama');
      assert.equal(effective.isOpenAiCompat, false);
      assert.equal(effective.apiKey, null);
      assert.equal(effective.baseUrl, 'http://192.168.1.42:11434');
      assert.equal(effective.model, 'qwen2.5:32b');

      configStore.set('LLM_BASE_URL', 'http://10.0.0.5:11434');
      configStore.set('LLM_MODEL_NAME', 'llama3.3:70b');
      const overriddenByDb = resolveEffectiveLlmConfig(configStore);
      assert.equal(overriddenByDb.baseUrl, 'http://10.0.0.5:11434');
      assert.equal(overriddenByDb.model, 'llama3.3:70b');
      assert.equal(overriddenByDb.isOpenAiCompat, false);
      assert.equal(overriddenByDb.apiKey, null);
    } finally {
      if (prevEnvProvider === undefined) delete process.env.LLM_PROVIDER;
      else process.env.LLM_PROVIDER = prevEnvProvider;
      if (prevEnvUrl === undefined) delete process.env.LLM_BASE_URL;
      else process.env.LLM_BASE_URL = prevEnvUrl;
      if (prevEnvModel === undefined) delete process.env.LLM_MODEL_NAME;
      else process.env.LLM_MODEL_NAME = prevEnvModel;
      if (prevEnvKey === undefined) delete process.env.LLM_API_KEY;
      else process.env.LLM_API_KEY = prevEnvKey;
      cleanup();
    }
  });
});
