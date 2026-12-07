import { describe, expect, test } from 'bun:test';
import {
  TEST_CONNECTION_TIMEOUT_MS,
  TEXT_TIMEOUT_MS,
  VISION_TIMEOUT_MS,
  buildApiPayload,
  extractApiResponseText,
  isVolcengineArkUrl,
  messagesHaveImage,
  resolveChatCompletionsUrl,
  resolveRequestTimeoutMs,
  sanitizeEndpointForLog,
} from '../src/background/apiProxy';

describe('apiProxy URL, timeout & diagnostics helpers', () => {
  test('joins BaseURL and /chat/completions without double slashes', () => {
    expect(
      resolveChatCompletionsUrl('https://generativelanguage.googleapis.com/v1beta/openai/'),
    ).toBe('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
    expect(resolveChatCompletionsUrl('https://api.deepseek.com')).toBe(
      'https://api.deepseek.com/chat/completions',
    );
    expect(resolveChatCompletionsUrl('https://api.openai.com/v1/')).toBe(
      'https://api.openai.com/v1/chat/completions',
    );
    expect(resolveChatCompletionsUrl('https://example.com/v1/chat/completions/')).toBe(
      'https://example.com/v1/chat/completions',
    );
    expect(resolveChatCompletionsUrl('https://ark.cn-beijing.volces.com/api/v3/responses')).toBe(
      'https://ark.cn-beijing.volces.com/api/v3/responses',
    );
  });

  test('builds and parses Volcengine Ark /responses multimodal payload and response', () => {
    const endpoint = 'https://ark.cn-beijing.volces.com/api/v3/responses';
    const payload = buildApiPayload(
      endpoint,
      'glm-5-3-flash-260828',
      [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Describe this' },
            { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,abc' } },
          ],
        },
      ],
      { temperature: 0.1, maxTokens: 512, jsonMode: true },
    );

    expect(payload.model).toBe('glm-5-3-flash-260828');
    expect(payload.max_output_tokens).toBe(512);
    expect(payload.response_format).toBeUndefined();
    expect(payload.thinking).toEqual({ type: 'disabled' });
    const input = payload.input as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(input[0]?.content[0]).toEqual({ type: 'input_text', text: 'Describe this' });
    expect(input[0]?.content[1]).toEqual({
      type: 'input_image',
      image_url: 'data:image/jpeg;base64,abc',
    });

    const arkChatPayload = buildApiPayload(
      'https://ark.cn-beijing.volces.com/api/v3/chat/completions',
      'glm-5-3-flash-260828',
      [{ role: 'user', content: 'hi' }],
      { temperature: 0, maxTokens: 256, jsonMode: true },
    );
    expect(arkChatPayload.thinking).toEqual({ type: 'disabled' });

    const arkThinkingEnabled = buildApiPayload(
      endpoint,
      'glm-5-3-flash-260828',
      [{ role: 'user', content: 'hi' }],
      { temperature: 0, maxTokens: 256, disableThinking: false },
    );
    expect(arkThinkingEnabled.thinking).toBeUndefined();

    const nonArkPayload = buildApiPayload(
      'https://api.deepseek.com/chat/completions',
      'deepseek-chat',
      [{ role: 'user', content: 'hi' }],
      { temperature: 0, maxTokens: 256 },
    );
    expect(nonArkPayload.thinking).toBeUndefined();

    expect(isVolcengineArkUrl('https://ark.cn-beijing.volces.com/api/v3/responses')).toBe(true);
    expect(isVolcengineArkUrl('https://api.deepseek.com/chat/completions')).toBe(false);
    expect(isVolcengineArkUrl('https://generativelanguage.googleapis.com/v1beta/openai/')).toBe(
      false,
    );

    const parsed = extractApiResponseText(
      {
        output: [
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'OK' }],
          },
        ],
      },
      true,
    );
    expect(parsed).toBe('OK');
  });

  test('strips sensitive query strings in sanitizeEndpointForLog', () => {
    expect(
      sanitizeEndpointForLog('https://api.example.com/v1/chat/completions?api-version=2024&key=secret'),
    ).toBe('https://api.example.com/v1/chat/completions');
  });

  test('detects image payloads accurately', () => {
    expect(messagesHaveImage([{ role: 'user', content: 'hello' }])).toBe(false);
    expect(
      messagesHaveImage([
        {
          role: 'user',
          content: [
            { type: 'text', text: 'check' },
            { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,abc' } },
          ],
        },
      ]),
    ).toBe(true);
  });

  test('applies tiered timeout strategy (15s test / 45s text / 90s vision)', () => {
    expect(resolveRequestTimeoutMs(false, true, 90000)).toBe(TEST_CONNECTION_TIMEOUT_MS);
    expect(resolveRequestTimeoutMs(true, true, 90000)).toBe(TEST_CONNECTION_TIMEOUT_MS);

    // Stale 30000ms stored value must never undercut tier floors
    expect(resolveRequestTimeoutMs(false, false, 30000)).toBe(TEXT_TIMEOUT_MS);
    expect(resolveRequestTimeoutMs(true, false, 30000)).toBe(VISION_TIMEOUT_MS);
    expect(resolveRequestTimeoutMs(true, false, 45000)).toBe(VISION_TIMEOUT_MS);

    // Higher explicit timeout is respected
    expect(resolveRequestTimeoutMs(true, false, 120000)).toBe(120000);
  });
});
