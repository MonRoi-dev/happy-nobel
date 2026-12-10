import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createDatabaseContext } from '../src/db/index.ts';
import { ConfigStoreService } from '../src/modules/config-store/index.ts';
import {
  DEFAULT_NVIDIA_BASE_URL,
  LlmService,
  type OllamaChatPort,
} from '../src/modules/llm/index.ts';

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

describe('LlmService sniper evaluateFit, extractProfilePreferences, and matchedMustHaves coverLetter', () => {
  it('evaluateFit returns strict structured fit evaluation via Ollama client with temperature 0.25', async () => {
    const { configStore, cleanup } = createMemoryConfigStore();
    try {
      let capturedSystemPrompt = '';
      let capturedUserPrompt = '';
      let capturedTemperature: number | undefined;
      let capturedFormat: unknown;

      const mockClient: OllamaChatPort = {
        chat: async (req) => {
          capturedSystemPrompt = req.messages?.[0]?.content ?? '';
          capturedUserPrompt = req.messages?.[1]?.content ?? '';
          capturedTemperature = req.options?.temperature;
          capturedFormat = req.format;
          return {
            model: req.model,
            created_at: new Date(),
            message: {
              role: 'assistant',
              content: JSON.stringify({
                fitScore: 88,
                matchedMustHaves: ['Node.js 20+', 'TypeScript', 'PostgreSQL'],
                mustHaveMissing: ['Kafka'],
                seniorityFit: 'match',
                redFlags: ['Гибрид 3 дня в офисе'],
                reasoning: 'Закрыто более 80% обязательных требований по Node.js, TypeScript и PostgreSQL.',
              }),
            },
            done: true,
            done_reason: 'stop',
            total_duration: 100,
            load_duration: 10,
            prompt_eval_count: 50,
            prompt_eval_duration: 20,
            eval_count: 40,
            eval_duration: 70,
          };
        },
      };

      const llm = new LlmService(configStore, mockClient);
      const res = await llm.evaluateFit({
        resumeRawText: 'Senior Node.js and TypeScript backend engineer, 6 years with PostgreSQL and Redis.',
        vacancyTitle: 'Senior Backend Engineer (Node.js)',
        companyName: 'SniperTech',
        vacancyDescription: 'Требуется опыт Node.js 20+, TypeScript, PostgreSQL и Kafka. Гибрид в Москве.',
        keySkills: ['Node.js', 'TypeScript', 'PostgreSQL', 'Kafka'],
        customPromptRules: 'Предпочитаю удаленку.',
      });

      assert.equal(res.error, null);
      assert.deepEqual(res.data, {
        fitScore: 88,
        matchedMustHaves: ['Node.js 20+', 'TypeScript', 'PostgreSQL'],
        mustHaveMissing: ['Kafka'],
        seniorityFit: 'match',
        redFlags: ['Гибрид 3 дня в офисе'],
        reasoning: 'Закрыто более 80% обязательных требований по Node.js, TypeScript и PostgreSQL.',
      });
      assert.equal(capturedTemperature, 0.25);
      assert.ok(capturedSystemPrompt.includes('85+ ТОЛЬКО если >= 80% обязательных требований'));
      assert.ok(capturedUserPrompt.includes('Vacancy Key Skills:\nNode.js, TypeScript, PostgreSQL, Kafka'));
      assert.ok(capturedUserPrompt.includes('Предпочитаю удаленку.'));
      assert.ok(
        typeof capturedFormat === 'object' &&
          capturedFormat !== null &&
          !JSON.stringify(capturedFormat).includes('coverLetter')
      );
    } finally {
      cleanup();
    }
  });

  it('evaluateFit routes through OpenAI-compatible fetch and parses markdown-fenced JSON', async () => {
    const { configStore, cleanup } = createMemoryConfigStore();
    try {
      configStore.set('LLM_PROVIDER', 'openai_compat');
      configStore.set('LLM_API_KEY', 'nvapi-fit-test');

      let capturedUrl = '';
      let capturedBody: Record<string, unknown> = {};

      const mockFetch: typeof fetch = async (input, init) => {
        capturedUrl = String(input);
        capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: [
                    '```json',
                    JSON.stringify({
                      fitScore: 62,
                      matchedMustHaves: ['TypeScript'],
                      mustHaveMissing: ['Go', 'Kubernetes'],
                      seniorityFit: 'under',
                      redFlags: [],
                      reasoning: 'Есть опыт TypeScript, но отсутствует требуемый продакшн-опыт на Go и Kubernetes.',
                    }),
                    '```',
                  ].join('\n'),
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      };

      const llm = new LlmService(configStore, undefined, undefined, { fetch: mockFetch });
      const res = await llm.evaluateFit({
        resumeRawText: 'TypeScript developer with 2 years experience in Express and Docker.',
        vacancyTitle: 'Senior Go/K8s Engineer',
        companyName: 'CloudScale',
        vacancyDescription: 'Ищем Senior разработчика на Go, Kubernetes и TypeScript с опытом от 5 лет.',
      });

      assert.equal(res.error, null);
      assert.equal(res.data?.fitScore, 62);
      assert.equal(res.data?.seniorityFit, 'under');
      assert.deepEqual(res.data?.mustHaveMissing, ['Go', 'Kubernetes']);
      assert.equal(capturedUrl, `${DEFAULT_NVIDIA_BASE_URL}/chat/completions`);
      assert.equal(capturedBody.temperature, 0.25);
      assert.deepEqual(capturedBody.response_format, { type: 'json_object' });
    } finally {
      cleanup();
    }
  });

  it('evaluateFit validates input and rejects malformed or out-of-schema LLM output', async () => {
    const { configStore, cleanup } = createMemoryConfigStore();
    try {
      const llmShort = new LlmService(configStore, {
        chat: async () => {
          throw new Error('should not be called');
        },
      });
      const shortRes = await llmShort.evaluateFit({
        resumeRawText: 'short',
        vacancyTitle: 'Dev',
        companyName: 'Co',
        vacancyDescription: 'Valid vacancy description here',
      });
      assert.equal(shortRes.data, null);
      assert.match(shortRes.error ?? '', /too short/i);

      const llmBadScore = new LlmService(configStore, {
        chat: async (req) => ({
          model: req.model,
          created_at: new Date(),
          message: {
            role: 'assistant',
            content: JSON.stringify({
              fitScore: 120,
              matchedMustHaves: [],
              mustHaveMissing: [],
              seniorityFit: 'match',
              redFlags: [],
              reasoning: 'Invalid score test',
            }),
          },
          done: true,
          done_reason: 'stop',
          total_duration: 10,
          load_duration: 1,
          prompt_eval_count: 10,
          prompt_eval_duration: 2,
          eval_count: 10,
          eval_duration: 8,
        }),
      });
      const badScoreRes = await llmBadScore.evaluateFit({
        resumeRawText: 'Senior Node.js TypeScript developer with 6 years experience.',
        vacancyTitle: 'Backend Engineer',
        companyName: 'Acme',
        vacancyDescription: 'Looking for Node.js TypeScript engineer.',
      });
      assert.equal(badScoreRes.data, null);
      assert.ok(badScoreRes.error);
    } finally {
      cleanup();
    }
  });

  it('extractProfilePreferences extracts experience and minSalary with temperature 0.1', async () => {
    const { configStore, cleanup } = createMemoryConfigStore();
    try {
      let capturedTemperature: number | undefined;
      const mockClient: OllamaChatPort = {
        chat: async (req) => {
          capturedTemperature = req.options?.temperature;
          return {
            model: req.model,
            created_at: new Date(),
            message: {
              role: 'assistant',
              content: JSON.stringify({
                experience: 'between3And6',
                minSalary: 280000,
                reasoning: 'В резюме указан опыт 4 года 5 месяцев и желаемая зарплата от 280 000 руб.',
              }),
            },
            done: true,
            done_reason: 'stop',
            total_duration: 50,
            load_duration: 5,
            prompt_eval_count: 30,
            prompt_eval_duration: 10,
            eval_count: 25,
            eval_duration: 35,
          };
        },
      };

      const llm = new LlmService(configStore, mockClient);
      const res = await llm.extractProfilePreferences(
        'Backend разработчик Node.js / TypeScript. Опыт работы: 4 года 5 месяцев. Ожидания по доходу: от 280 000 ₽.'
      );

      assert.equal(res.error, null);
      assert.deepEqual(res.data, {
        experience: 'between3And6',
        minSalary: 280000,
        reasoning: 'В резюме указан опыт 4 года 5 месяцев и желаемая зарплата от 280 000 руб.',
      });
      assert.equal(capturedTemperature, 0.1);
    } finally {
      cleanup();
    }
  });

  it('extractProfilePreferences handles null fields via fetch and rejects short input or negative salary', async () => {
    const { configStore, cleanup } = createMemoryConfigStore();
    try {
      configStore.set('LLM_PROVIDER', 'openai_compat');
      configStore.set('LLM_API_KEY', 'nvapi-pref-test');

      let returnNegativeSalary = false;
      const mockFetch: typeof fetch = async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    experience: null,
                    minSalary: returnNegativeSalary ? -100 : null,
                    reasoning: 'Зарплата и точный стаж в резюме не указаны.',
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );

      const llm = new LlmService(configStore, undefined, undefined, { fetch: mockFetch });

      const shortRes = await llm.extractProfilePreferences('short');
      assert.equal(shortRes.data, null);
      assert.match(shortRes.error ?? '', /too short/i);

      const nullRes = await llm.extractProfilePreferences(
        'Python and TypeScript engineer interested in backend systems.'
      );
      assert.equal(nullRes.error, null);
      assert.equal(nullRes.data?.experience, null);
      assert.equal(nullRes.data?.minSalary, null);

      returnNegativeSalary = true;
      const invalidSalaryRes = await llm.extractProfilePreferences(
        'Python and TypeScript engineer interested in backend systems.'
      );
      assert.equal(invalidSalaryRes.data, null);
      assert.ok(invalidSalaryRes.error);
    } finally {
      cleanup();
    }
  });

  it('generateCoverLetter includes matchedMustHaves in prompt context when provided', async () => {
    const { configStore, cleanup } = createMemoryConfigStore();
    try {
      const capturedPrompts: string[] = [];
      const mockClient: OllamaChatPort = {
        chat: async (req) => {
          capturedPrompts.push(req.messages?.[1]?.content ?? '');
          return {
            model: req.model,
            created_at: new Date(),
            message: {
              role: 'assistant',
              content: JSON.stringify({
                coverLetter:
                  'Приветствую команду Acme! Более 5 лет пишу на Node.js и TypeScript, настраивал PostgreSQL и Redis под высокую нагрузку. Буду рад обсудить задачи.',
              }),
            },
            done: true,
            done_reason: 'stop',
            total_duration: 60,
            load_duration: 5,
            prompt_eval_count: 40,
            prompt_eval_duration: 15,
            eval_count: 35,
            eval_duration: 40,
          };
        },
      };

      const llm = new LlmService(configStore, mockClient);

      const withMatched = await llm.generateCoverLetter({
        resumeRawText: 'Senior Node.js TypeScript developer with PostgreSQL and Redis experience.',
        vacancyTitle: 'Senior Backend Engineer',
        companyName: 'Acme',
        vacancyDescription: 'Ищем разработчика на Node.js, TypeScript, PostgreSQL и Redis.',
        matchedMustHaves: ['Node.js 20+', 'PostgreSQL tuning'],
      });
      assert.equal(withMatched.error, null);
      assert.ok(capturedPrompts[0]?.includes('Matched Must-Have Requirements'));
      assert.ok(capturedPrompts[0]?.includes('- Node.js 20+'));
      assert.ok(capturedPrompts[0]?.includes('- PostgreSQL tuning'));

      const withoutMatched = await llm.generateCoverLetter({
        resumeRawText: 'Senior Node.js TypeScript developer with PostgreSQL and Redis experience.',
        vacancyTitle: 'Senior Backend Engineer',
        companyName: 'Acme',
        vacancyDescription: 'Ищем разработчика на Node.js, TypeScript, PostgreSQL и Redis.',
      });
      assert.equal(withoutMatched.error, null);
      assert.equal(capturedPrompts[1]?.includes('Matched Must-Have Requirements'), false);
    } finally {
      cleanup();
    }
  });
});
