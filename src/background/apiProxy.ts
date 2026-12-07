import type {
  ChannelConfig,
  ChatContentPart,
  ChatMessage,
  ExtensionConfig,
  LlmProxyRequest,
  LlmProxyResponse,
  LlmRouteTarget,
} from '@/types/contracts';
import { sleep } from '@/utils/humanize';
import { createLogger } from '@/utils/logger';
import { getConfig } from '@/utils/storage';

const logger = createLogger('ApiProxy');

const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);
const MAX_RETRIES = 3;

export const TEXT_TIMEOUT_MS = 45_000;
export const VISION_TIMEOUT_MS = 90_000;
export const TEST_CONNECTION_TIMEOUT_MS = 15_000;

// 1x1 transparent PNG data URL for lightweight multimodal health checks
const TINY_TEST_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

export function isResponsesApiUrl(url: string): boolean {
  const trimmed = url.trim().replace(/\/+$/, '').toLowerCase();
  return trimmed.endsWith('/responses');
}

export function isVolcengineArkUrl(url: string): boolean {
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    return (
      hostname === 'volces.com' ||
      hostname.endsWith('.volces.com') ||
      hostname === 'volcengine.com' ||
      hostname.endsWith('.volcengine.com')
    );
  } catch {
    return /volces\.com|volcengine\.com/i.test(url);
  }
}

export function resolveChatCompletionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (!trimmed) {
    throw new Error('BaseURL 不能为空');
  }
  if (trimmed.endsWith('/chat/completions') || trimmed.endsWith('/responses')) {
    return trimmed;
  }
  return `${trimmed}/chat/completions`;
}

export function sanitizeEndpointForLog(endpoint: string): string {
  try {
    const u = new URL(endpoint);
    return `${u.origin}${u.pathname}`;
  } catch {
    return endpoint.split('?')[0] ?? endpoint;
  }
}

export function messagesHaveImage(messages: ChatMessage[]): boolean {
  return messages.some(
    (msg) =>
      Array.isArray(msg.content) &&
      msg.content.some((part) => part.type === 'image_url'),
  );
}

export function resolveRequestTimeoutMs(
  hasImage: boolean,
  isConnectivityTest: boolean,
  channelTimeoutMs?: number,
): number {
  if (isConnectivityTest) {
    return TEST_CONNECTION_TIMEOUT_MS;
  }
  const tierFloor = hasImage ? VISION_TIMEOUT_MS : TEXT_TIMEOUT_MS;
  if (
    typeof channelTimeoutMs === 'number' &&
    Number.isFinite(channelTimeoutMs) &&
    channelTimeoutMs > tierFloor
  ) {
    return channelTimeoutMs;
  }
  return tierFloor;
}

export interface ResolvedRoute {
  channel: ChannelConfig;
  routeUsed: LlmRouteTarget;
  degradedToText: boolean;
}

export function resolveChannel(
  config: ExtensionConfig,
  requestedRoute: LlmRouteTarget,
): ResolvedRoute {
  if (requestedRoute === 'text') {
    return {
      channel: config.textLLM,
      routeUsed: 'text',
      degradedToText: false,
    };
  }

  const vision = config.visionLLM;
  if (!vision.enabled) {
    return {
      channel: config.textLLM,
      routeUsed: 'text',
      degradedToText: true,
    };
  }

  const candidate: ChannelConfig = vision.reuseTextChannel ? config.textLLM : vision;
  if (!candidate.apiKey.trim() || !candidate.baseUrl.trim() || !candidate.model.trim()) {
    return {
      channel: config.textLLM,
      routeUsed: 'text',
      degradedToText: true,
    };
  }

  return {
    channel: candidate,
    routeUsed: 'vision',
    degradedToText: false,
  };
}

function stripImageParts(messages: ChatMessage[]): ChatMessage[] {
  return messages.map((msg) => {
    if (typeof msg.content === 'string') return msg;
    const textParts = msg.content.filter(
      (part): part is Extract<ChatContentPart, { type: 'text' }> => part.type === 'text',
    );
    const merged = textParts.map((p) => p.text).join('\n');
    return {
      role: msg.role,
      content: merged || '[图像已省略：当前使用纯文本降级通道]',
    };
  });
}

function parseRetryAfterMs(headerVal: string | null): number | null {
  if (!headerVal) return null;
  const seconds = Number(headerVal);
  if (!Number.isNaN(seconds) && seconds >= 0) {
    return Math.min(30000, Math.round(seconds * 1000));
  }
  return null;
}

export interface OpenAiLikeResponse {
  status?: string;
  choices?: Array<{
    message?: {
      content?: string | Array<{ type?: string; text?: string }>;
    };
  }>;
  output_text?: string;
  output?: Array<{
    type?: string;
    role?: string;
    content?: Array<{
      type?: string;
      text?: string;
    }>;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    input_tokens?: number;
    output_tokens?: number;
    total_tokens?: number;
  };
  error?: {
    message?: string;
  };
}

export function buildApiPayload(
  endpoint: string,
  model: string,
  messages: ChatMessage[],
  options: {
    temperature: number;
    maxTokens: number;
    jsonMode?: boolean;
    disableThinking?: boolean;
  },
): Record<string, unknown> {
  const attachDisableThinking = isVolcengineArkUrl(endpoint) && options.disableThinking !== false;

  if (isResponsesApiUrl(endpoint)) {
    const input = messages.map((msg) => {
      if (typeof msg.content === 'string') {
        return {
          role: msg.role,
          content: [{ type: 'input_text', text: msg.content }],
        };
      }
      const mappedParts = msg.content.map((part) => {
        if (part.type === 'text') {
          return { type: 'input_text', text: part.text };
        }
        return { type: 'input_image', image_url: part.image_url.url };
      });
      return {
        role: msg.role,
        content: mappedParts,
      };
    });

    const payload: Record<string, unknown> = {
      model,
      input,
      temperature: options.temperature,
      max_output_tokens: options.maxTokens,
    };
    if (attachDisableThinking) {
      payload.thinking = { type: 'disabled' };
    }
    return payload;
  }

  const payload: Record<string, unknown> = {
    model,
    messages,
    temperature: options.temperature,
    max_tokens: options.maxTokens,
  };
  if (options.jsonMode) {
    payload.response_format = { type: 'json_object' };
  }
  if (attachDisableThinking) {
    payload.thinking = { type: 'disabled' };
  }
  return payload;
}

export function extractApiResponseText(data: OpenAiLikeResponse, isResponses: boolean): string {
  if (isResponses) {
    if (typeof data.output_text === 'string' && data.output_text.trim()) {
      return data.output_text;
    }
    if (Array.isArray(data.output)) {
      const texts: string[] = [];
      for (const item of data.output) {
        if (!Array.isArray(item.content)) continue;
        for (const part of item.content) {
          if (typeof part.text === 'string' && part.text.length > 0) {
            texts.push(part.text);
          }
        }
      }
      return texts.join('\n');
    }
    return '';
  }

  const raw = data.choices?.[0]?.message?.content;
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    return raw
      .map((part) => part.text ?? '')
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

async function postChatCompletionWithRetry(
  channel: ChannelConfig,
  messages: ChatMessage[],
  options: {
    temperature?: number;
    maxTokens?: number;
    jsonMode?: boolean;
    disableThinking?: boolean;
    isConnectivityTest?: boolean;
    maxRetries?: number;
  },
): Promise<{
  content: string;
  usage?: LlmProxyResponse['usage'];
}> {
  const endpoint = resolveChatCompletionsUrl(channel.baseUrl);
  const safeEndpoint = sanitizeEndpointForLog(endpoint);
  const apiKey = channel.apiKey.trim();
  const model = channel.model.trim();

  if (!apiKey) {
    throw new Error('API Key 未配置，请先在插件设置中填写密钥');
  }
  if (!model) {
    throw new Error('模型名称不能为空');
  }

  const hasImage = messagesHaveImage(messages);
  const isConnectivityTest = Boolean(options.isConnectivityTest);
  const timeoutMs = resolveRequestTimeoutMs(hasImage, isConnectivityTest, channel.timeoutMs);
  const maxRetries = options.maxRetries ?? MAX_RETRIES;
  const isResponses = isResponsesApiUrl(endpoint);

  let currentPayload = buildApiPayload(endpoint, model, messages, {
    temperature: options.temperature ?? channel.temperature ?? 0.2,
    maxTokens: options.maxTokens ?? channel.maxTokens ?? 2048,
    jsonMode: options.jsonMode,
    disableThinking: options.disableThinking,
  });

  let currentBodyStr = JSON.stringify(currentPayload);
  let payloadKB = Number((new TextEncoder().encode(currentBodyStr).byteLength / 1024).toFixed(2));
  let strippedThinkingFallback = false;

  logger.info('发起 LLM 请求', {
    endpoint: safeEndpoint,
    model,
    hasImage,
    payloadKB,
    timeoutMs,
    isConnectivityTest,
  });

  let lastError: Error = new Error('未知请求错误');

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const attemptStartedAt = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: currentBodyStr,
        signal: controller.signal,
      });

      const elapsedMs = Date.now() - attemptStartedAt;

      if (!response.ok) {
        const errBody = await response.text().catch(() => '');
        if (
          response.status === 400 &&
          !strippedThinkingFallback &&
          'thinking' in currentPayload &&
          /thinking|unknown parameter|invalid.*parameter|unsupported/i.test(errBody)
        ) {
          const { thinking: _dropped, ...rest } = currentPayload;
          currentPayload = rest;
          currentBodyStr = JSON.stringify(currentPayload);
          payloadKB = Number(
            (new TextEncoder().encode(currentBodyStr).byteLength / 1024).toFixed(2),
          );
          strippedThinkingFallback = true;
          logger.warn('当前模型不支持 thinking 参数，已自动移除并重试一次', {
            endpoint: safeEndpoint,
            model,
            errSnippet: errBody.slice(0, 180),
          });
          attempt--;
          continue;
        }

        const msg = `HTTP ${response.status}: ${errBody.slice(0, 300)}`;
        if (RETRYABLE_STATUS.has(response.status) && attempt < maxRetries) {
          const retryAfter = parseRetryAfterMs(response.headers.get('retry-after'));
          const backoff = retryAfter ?? Math.round(800 * 2 ** attempt + Math.random() * 400);
          logger.warn('LLM 请求遇到可重试状态码，准备退避重试', {
            status: response.status,
            attempt: attempt + 1,
            backoffMs: backoff,
            endpoint: safeEndpoint,
            model,
            hasImage,
            payloadKB,
            elapsedMs,
          });
          await sleep(backoff);
          continue;
        }
        throw new Error(msg);
      }

      const data = (await response.json()) as OpenAiLikeResponse;
      if (data.error?.message) {
        throw new Error(data.error.message);
      }

      const content = extractApiResponseText(data, isResponses);
      if (!content.trim()) {
        logger.warn('LLM 返回空文本内容', {
          endpoint: safeEndpoint,
          model,
          isResponses,
          status: data.status,
          outputTypes: Array.isArray(data.output) ? data.output.map((o) => o.type) : undefined,
          usage: data.usage,
        });
      }
      logger.debug('LLM 请求成功', {
        endpoint: safeEndpoint,
        model,
        hasImage,
        payloadKB,
        elapsedMs,
      });
      return {
        content,
        usage: data.usage
          ? {
              promptTokens: data.usage.prompt_tokens ?? data.usage.input_tokens,
              completionTokens: data.usage.completion_tokens ?? data.usage.output_tokens,
              totalTokens: data.usage.total_tokens,
            }
          : undefined,
      };
    } catch (err) {
      const elapsedMs = Date.now() - attemptStartedAt;
      const errObj = err instanceof Error ? err : new Error(String(err));
      const isAbort = errObj.name === 'AbortError';
      lastError = isAbort ? new Error(`请求超时 (${timeoutMs}ms)`) : errObj;

      if (attempt < maxRetries && (isAbort || errObj instanceof TypeError)) {
        const backoff = Math.round(800 * 2 ** attempt + Math.random() * 350);
        logger.warn('LLM 网络或超时异常，执行指数退避重试', {
          attempt: attempt + 1,
          backoffMs: backoff,
          endpoint: safeEndpoint,
          model,
          hasImage,
          payloadKB,
          elapsedMs,
          timeoutMs,
          reason: lastError.message,
        });
        await sleep(backoff);
        continue;
      }

      logger.error('LLM 请求终止报错', {
        endpoint: safeEndpoint,
        model,
        hasImage,
        payloadKB,
        elapsedMs,
        timeoutMs,
        reason: lastError.message,
      });
      throw lastError;
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastError;
}

export async function callLlmProxy(request: LlmProxyRequest): Promise<LlmProxyResponse> {
  const startedAt = Date.now();
  try {
    const config = request.overrideConfig ?? (await getConfig());
    const resolved = resolveChannel(config, request.route);
    const messages = resolved.degradedToText
      ? stripImageParts(request.messages)
      : request.messages;

    const result = await postChatCompletionWithRetry(resolved.channel, messages, {
      temperature: request.temperature,
      maxTokens: request.maxTokens,
      jsonMode: request.jsonMode,
      disableThinking: request.disableThinking,
    });

    return {
      ok: true,
      content: result.content,
      modelUsed: resolved.channel.model,
      routeUsed: resolved.routeUsed,
      degradedToText: resolved.degradedToText,
      latencyMs: Date.now() - startedAt,
      usage: result.usage,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('LLM 代理调用失败', {
      route: request.route,
      elapsedMs: Date.now() - startedAt,
      error: message,
    });
    return {
      ok: false,
      content: '',
      modelUsed: '',
      routeUsed: request.route,
      degradedToText: false,
      latencyMs: Date.now() - startedAt,
      error: message,
    };
  }
}

export async function testChannelConnection(
  channel: ChannelConfig,
  testVision = false,
): Promise<{
  ok: boolean;
  latencyMs: number;
  modelUsed: string;
  message: string;
}> {
  const startedAt = Date.now();
  try {
    const messages: ChatMessage[] = testVision
      ? [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Connectivity check. Reply with OK.' },
              {
                type: 'image_url',
                image_url: { url: TINY_TEST_PNG_DATA_URL, detail: 'low' },
              },
            ],
          },
        ]
      : [{ role: 'user', content: 'Connectivity check. Reply with OK.' }];

    const res = await postChatCompletionWithRetry(channel, messages, {
      temperature: 0,
      maxTokens: 16,
      isConnectivityTest: true,
      maxRetries: 0,
    });

    return {
      ok: true,
      latencyMs: Date.now() - startedAt,
      modelUsed: channel.model,
      message: res.content.trim() || 'OK',
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      modelUsed: channel.model,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}
