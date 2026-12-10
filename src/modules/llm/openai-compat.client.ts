import type {
  IConfigStore,
  LlmProviderSetting,
} from '../config-store/config-store.service.ts';

export type { LlmProviderSetting };

export const DEFAULT_OLLAMA_BASE_URL = 'http://127.0.0.1:11434';
export const DEFAULT_OLLAMA_MODEL = 'gemma4:64k';
export const DEFAULT_NVIDIA_BASE_URL = 'https://integrate.api.nvidia.com/v1';
export const DEFAULT_NVIDIA_MODEL = 'nvidia/nemotron-3.5-super-vl-120b-a12b';

export interface EffectiveLlmConfig {
  readonly provider: LlmProviderSetting;
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey: string | null;
  readonly isOpenAiCompat: boolean;
}

export interface OpenAiChatMessage {
  readonly role: string;
  readonly content: string;
}

export interface OpenAiChatCompletionParams {
  readonly baseUrl: string;
  readonly apiKey: string | null;
  readonly model: string;
  readonly messages: ReadonlyArray<OpenAiChatMessage>;
  readonly temperature: number;
  readonly maxTokens?: number;
  readonly jsonMode?: boolean;
  readonly enableThinking?: boolean;
  readonly timeoutMs: number;
  readonly fetchFn: typeof fetch;
}

export interface OpenAiModelItem {
  readonly name: string;
  readonly size: number;
  readonly modifiedAt?: string;
}

export function resolveLlmApiKey(configStore: IConfigStore): string | null {
  const storedKey = configStore.get('LLM_API_KEY').data?.trim() ?? '';
  if (storedKey.length > 0) {
    return storedKey;
  }

  const envNvidiaKey = process.env.NVIDIA_API_KEY?.trim() ?? '';
  if (envNvidiaKey.length > 0) {
    return envNvidiaKey;
  }

  const envLlmKey = process.env.LLM_API_KEY?.trim() ?? '';
  if (envLlmKey.length > 0) {
    return envLlmKey;
  }

  return null;
}

export function resolveLlmProvider(configStore: IConfigStore): LlmProviderSetting {
  const stored = (configStore.get('LLM_PROVIDER').data ?? '').trim().toLowerCase();
  if (stored === 'ollama' || stored === 'openai_compat') {
    return stored;
  }

  const envProvider = (process.env.LLM_PROVIDER ?? '').trim().toLowerCase();
  if (envProvider === 'ollama' || envProvider === 'openai_compat' || envProvider === 'auto') {
    return envProvider;
  }

  if (stored === 'auto') {
    return 'auto';
  }

  return 'auto';
}

export function isOpenAiCompatibleEndpoint(baseUrl: string, apiKey: string | null): boolean {
  if (apiKey && apiKey.trim().length > 0) {
    return true;
  }
  const normalized = baseUrl.trim().toLowerCase().replace(/\/+$/, '');
  if (normalized.includes('integrate.api.nvidia.com')) {
    return true;
  }
  return normalized.endsWith('/v1') || normalized.endsWith('/v1/chat/completions');
}

export function resolveEffectiveLlmConfig(configStore: IConfigStore): EffectiveLlmConfig {
  const provider = resolveLlmProvider(configStore);
  const storedBaseUrl = (configStore.get('LLM_BASE_URL').data ?? '').trim();
  const storedModel = (configStore.get('LLM_MODEL_NAME').data ?? '').trim();
  const envBaseUrl = process.env.LLM_BASE_URL?.trim() ?? '';
  const envModel = process.env.LLM_MODEL_NAME?.trim() ?? '';

  const isDefaultOllamaUrl = !storedBaseUrl || storedBaseUrl === DEFAULT_OLLAMA_BASE_URL;
  const isDefaultOllamaModel = !storedModel || storedModel === DEFAULT_OLLAMA_MODEL;

  if (provider === 'ollama') {
    return {
      provider,
      baseUrl: isDefaultOllamaUrl ? (envBaseUrl || DEFAULT_OLLAMA_BASE_URL) : storedBaseUrl,
      model: isDefaultOllamaModel ? (envModel || DEFAULT_OLLAMA_MODEL) : storedModel,
      apiKey: null,
      isOpenAiCompat: false,
    };
  }

  const apiKey = resolveLlmApiKey(configStore);

  if (provider === 'openai_compat') {
    return {
      provider,
      baseUrl: isDefaultOllamaUrl ? (envBaseUrl || DEFAULT_NVIDIA_BASE_URL) : storedBaseUrl,
      model: isDefaultOllamaModel ? (envModel || DEFAULT_NVIDIA_MODEL) : storedModel,
      apiKey,
      isOpenAiCompat: true,
    };
  }

  let baseUrl = storedBaseUrl || DEFAULT_OLLAMA_BASE_URL;
  let model = storedModel || DEFAULT_OLLAMA_MODEL;

  if (apiKey) {
    if (isDefaultOllamaUrl) {
      baseUrl = envBaseUrl || DEFAULT_NVIDIA_BASE_URL;
    }
    if (isDefaultOllamaModel) {
      model = envModel || DEFAULT_NVIDIA_MODEL;
    }
  } else {
    if (isDefaultOllamaUrl && envBaseUrl) {
      baseUrl = envBaseUrl;
    }
    if (isDefaultOllamaModel && envModel) {
      model = envModel;
    }
  }

  return {
    provider,
    baseUrl,
    model,
    apiKey,
    isOpenAiCompat: isOpenAiCompatibleEndpoint(baseUrl, apiKey),
  };
}

export function buildChatCompletionsUrl(baseUrl: string): string {
  const clean = baseUrl.trim().replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(clean)) {
    return clean;
  }
  if (/\/v1$/i.test(clean)) {
    return `${clean}/chat/completions`;
  }
  return `${clean}/v1/chat/completions`;
}

export function buildModelsUrl(baseUrl: string): string {
  const clean = baseUrl
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/chat\/completions$/i, '');
  if (/\/v1$/i.test(clean)) {
    return `${clean}/models`;
  }
  return `${clean}/v1/models`;
}

function buildAuthHeaders(apiKey: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };
  if (apiKey && apiKey.trim().length > 0) {
    headers.Authorization = `Bearer ${apiKey.trim()}`;
  }
  return headers;
}

export async function requestOpenAiChatCompletion(
  params: OpenAiChatCompletionParams
): Promise<string> {
  const url = buildChatCompletionsUrl(params.baseUrl);
  const body: Record<string, unknown> = {
    model: params.model,
    messages: params.messages,
    temperature: params.temperature,
    top_p: 0.95,
    max_tokens: params.maxTokens ?? 4096,
    stream: false,
    chat_template_kwargs: { enable_thinking: params.enableThinking ?? false },
  };

  if (params.jsonMode) {
    body.response_format = { type: 'json_object' };
  }

  const response = await params.fetchFn(url, {
    method: 'POST',
    headers: buildAuthHeaders(params.apiKey),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(params.timeoutMs),
  });

  if (!response.ok) {
    const errorSnippet = await response.text().then((t) => t.trim().slice(0, 300)).catch(() => '');
    const detail = errorSnippet ? ` - ${errorSnippet}` : '';
    throw new Error(`HTTP ${response.status}: ${response.statusText || 'LLM API request failed'}${detail}`);
  }

  const payload = (await response.json()) as {
    choices?: Array<{
      message?: {
        content?: unknown;
      };
    }>;
  };

  const content = payload.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || content.trim().length === 0) {
    throw new Error('Empty response received from OpenAI-compatible LLM API');
  }

  return content.trim();
}

export async function fetchOpenAiModels(params: {
  readonly baseUrl: string;
  readonly apiKey: string | null;
  readonly timeoutMs: number;
  readonly fetchFn: typeof fetch;
}): Promise<OpenAiModelItem[]> {
  const url = buildModelsUrl(params.baseUrl);
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (params.apiKey && params.apiKey.trim().length > 0) {
    headers.Authorization = `Bearer ${params.apiKey.trim()}`;
  }

  const response = await params.fetchFn(url, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(params.timeoutMs),
  });

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${response.statusText || 'Failed to fetch models'}`);
  }

  const payload = (await response.json()) as {
    data?: Array<{ id?: unknown; created?: unknown }>;
  };

  const items: OpenAiModelItem[] = [];
  for (const entry of payload.data ?? []) {
    if (typeof entry.id === 'string' && entry.id.trim().length > 0) {
      items.push({
        name: entry.id.trim(),
        size: 0,
        modifiedAt:
          typeof entry.created === 'number'
            ? new Date(entry.created * 1000).toISOString()
            : undefined,
      });
    }
  }
  return items;
}
