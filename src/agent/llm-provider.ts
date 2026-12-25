export interface LlmCallMessage {
  role: 'system' | 'user';
  content: string;
}

export interface LlmToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface LlmJsonCallRequest {
  purpose: 'extract' | 'select_candidates';
  messages: LlmCallMessage[];
  tool: LlmToolSpec;
  timeoutMs?: number;
}

export interface LlmJsonCallResponse {
  model: string;
  rawArguments: unknown;
  inputTokens: number;
  cacheHitTokens: number;
  outputTokens: number;
  latencyMs: number;
  costMicroUsd: number;
}

export interface LlmProvider {
  readonly model: string;
  callStructured(req: LlmJsonCallRequest): Promise<LlmJsonCallResponse>;
}

export class LlmHttpError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = 'LlmHttpError';
  }
}

export class TransientLlmError extends Error {
  constructor(
    public readonly errorCode: string,
    cause?: unknown,
  ) {
    super(`Transient LLM error (${errorCode})`, { cause });
    this.name = 'TransientLlmError';
  }
}

export function isTransientLlmError(err: unknown): boolean {
  if (err instanceof TransientLlmError) return true;
  if (err instanceof LlmHttpError) {
    return err.statusCode === 429 || err.statusCode >= 500;
  }
  if (err instanceof Error) {
    return (
      err.name === 'TimeoutError' ||
      err.name === 'AbortError' ||
      err.name === 'TypeError'
    );
  }
  return false;
}

// Per-1M-token USD rates from api-docs.deepseek.com (off-peak/peak average conservative estimate)
const MODEL_RATES_PER_M: Record<
  string,
  { miss: number; hit: number; output: number }
> = {
  'deepseek-flash': { miss: 0.3, hit: 0.006, output: 1.2 },
  'deepseek-chat': { miss: 0.3, hit: 0.006, output: 1.2 },
  'deepseek-v4-pro': { miss: 1.32, hit: 0.044, output: 3.96 },
};

export function estimateCostMicroUsd(
  model: string,
  inputTokens: number,
  cacheHitTokens: number,
  outputTokens: number,
): number {
  const rate = MODEL_RATES_PER_M[model] ?? MODEL_RATES_PER_M['deepseek-chat']!;
  const cacheMissTokens = Math.max(0, inputTokens - cacheHitTokens);
  const usd =
    (cacheMissTokens * rate.miss +
      cacheHitTokens * rate.hit +
      outputTokens * rate.output) /
    1_000_000;
  return Math.round(usd * 1_000_000);
}

export interface DeepSeekProviderConfig {
  apiKey: string;
  baseUrl?: string;
  model?: string;
  timeoutMs?: number;
  maxRetries?: number;
}

interface OpenAiChatResponse {
  model?: string;
  choices?: Array<{
    message?: {
      content?: string | null;
      tool_calls?: Array<{
        function?: { name?: string; arguments?: string };
      }>;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_cache_hit_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
  };
}

function isRetryableError(err: unknown): boolean {
  return isTransientLlmError(err);
}

export const DEFAULT_LLM_TIMEOUT_MS = 20_000;
export const DEFAULT_LLM_MAX_RETRIES = 2;

export class DeepSeekProvider implements LlmProvider {
  public readonly model: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly defaultTimeoutMs: number;
  private readonly maxRetries: number;

  constructor(config: DeepSeekProviderConfig) {
    if (!config.apiKey || config.apiKey.trim().length === 0) {
      throw new Error('LLM_API_KEY is required');
    }
    this.apiKey = config.apiKey.trim();
    this.baseUrl = (config.baseUrl ?? 'https://api.deepseek.com').replace(
      /\/+$/,
      '',
    );
    this.model = config.model ?? 'deepseek-flash';
    this.defaultTimeoutMs = config.timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS;
    this.maxRetries = config.maxRetries ?? DEFAULT_LLM_MAX_RETRIES;
  }

  async callStructured(req: LlmJsonCallRequest): Promise<LlmJsonCallResponse> {
    const timeoutMs = req.timeoutMs ?? this.defaultTimeoutMs;
    const url = `${this.baseUrl}/chat/completions`;
    let lastError: unknown;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const started = Date.now();
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify({
            model: this.model,
            temperature: 0,
            messages: req.messages,
            tools: [
              {
                type: 'function',
                function: {
                  name: req.tool.name,
                  description: req.tool.description,
                  parameters: req.tool.parameters,
                },
              },
            ],
            tool_choice: {
              type: 'function',
              function: { name: req.tool.name },
            },
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });

        if (!res.ok) {
          const errBody = await res.text().catch(() => '');
          throw new LlmHttpError(
            res.status,
            `LLM HTTP ${res.status}: ${errBody.slice(0, 200)}`,
          );
        }

        const data = (await res.json()) as OpenAiChatResponse;
        const latencyMs = Date.now() - started;
        const msg = data.choices?.[0]?.message;
        const toolArgs =
          msg?.tool_calls?.[0]?.function?.arguments ?? msg?.content ?? '';

        let rawArguments: unknown;
        try {
          rawArguments = JSON.parse(toolArgs);
        } catch {
          rawArguments = toolArgs;
        }

        const inputTokens = data.usage?.prompt_tokens ?? 0;
        const cacheHitTokens =
          data.usage?.prompt_cache_hit_tokens ??
          data.usage?.prompt_tokens_details?.cached_tokens ??
          0;
        const outputTokens = data.usage?.completion_tokens ?? 0;
        const resolvedModel = data.model ?? this.model;

        return {
          model: resolvedModel,
          rawArguments,
          inputTokens,
          cacheHitTokens,
          outputTokens,
          latencyMs,
          costMicroUsd: estimateCostMicroUsd(
            resolvedModel,
            inputTokens,
            cacheHitTokens,
            outputTokens,
          ),
        };
      } catch (err) {
        lastError = err;
        if (attempt < this.maxRetries && isRetryableError(err)) {
          const delayMs = 300 * 2 ** attempt;
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          continue;
        }
        throw err;
      }
    }

    throw lastError;
  }
}

export function createDeepSeekProviderFromEnv(): DeepSeekProvider {
  const apiKey = process.env['LLM_API_KEY'] ?? '';
  return new DeepSeekProvider({
    apiKey,
    baseUrl: process.env['LLM_BASE_URL'] || 'https://api.deepseek.com',
    model: process.env['LLM_MODEL'] || 'deepseek-flash',
  });
}
