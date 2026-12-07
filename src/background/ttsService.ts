import type { TtsConfig, TtsProxyRequest } from '@/types/contracts';
import { estimateMp3DurationMs } from '@/utils/audioCodec';
import { createLogger } from '@/utils/logger';
import { getConfig } from '@/utils/storage';

const logger = createLogger('TtsService');

export const EDGE_TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const EDGE_CHROMIUM_FULL_VERSION = '130.0.2849.68';
const EDGE_SEC_MS_GEC_VERSION = `1-${EDGE_CHROMIUM_FULL_VERSION}`;
const WINDOWS_EPOCH_OFFSET_SEC = 11644473600n;
const TICKS_PER_SECOND = 10000000n;
const FIVE_MINUTES_SEC = 300n;

export interface TtsAudioResult {
  buffer: ArrayBuffer;
  mimeType: string;
  durationMs: number;
}

export function escapeSsmlText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export async function generateSecMsGec(
  trustedClientToken = EDGE_TRUSTED_CLIENT_TOKEN,
  nowMs = Date.now(),
): Promise<string> {
  const unixSec = BigInt(Math.floor(nowMs / 1000));
  const winSec = unixSec + WINDOWS_EPOCH_OFFSET_SEC;
  const roundedWinSec = winSec - (winSec % FIVE_MINUTES_SEC);
  const ticks = roundedWinSec * TICKS_PER_SECOND;
  const raw = `${ticks.toString()}${trustedClientToken}`;
  const encoded = new TextEncoder().encode(raw);
  const digest = await crypto.subtle.digest('SHA-256', encoded);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase();
}

export function resolveCustomTtsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (!trimmed) {
    throw new Error('自定义 TTS BaseURL 不能为空');
  }
  if (trimmed.endsWith('/audio/speech')) {
    return trimmed;
  }
  return `${trimmed}/audio/speech`;
}

export function selectEdgeVoice(
  text: string,
  configuredVoice: string,
  languageHint?: 'en' | 'zh',
): string {
  const voice = configuredVoice.trim() || 'en-US-AriaNeural';
  const hasCjk = /[\u4e00-\u9fff]/.test(text);
  const effectiveLang = languageHint ?? (hasCjk ? 'zh' : 'en');

  if (effectiveLang === 'zh' && voice.toLowerCase().startsWith('en-')) {
    return 'zh-CN-XiaoxiaoNeural';
  }
  if (effectiveLang === 'en' && voice.toLowerCase().startsWith('zh-')) {
    return 'en-US-AriaNeural';
  }
  return voice;
}

function makeConnectionId(): string {
  return crypto.randomUUID().replace(/-/g, '');
}

function buildEdgeConfigFrame(timestampStr: string): string {
  const payload = JSON.stringify({
    context: {
      synthesis: {
        audio: {
          metadataoptions: {
            sentenceBoundaryEnabled: 'false',
            wordBoundaryEnabled: 'false',
          },
          outputFormat: 'audio-24khz-48kbitrate-mono-mp3',
        },
      },
    },
  });
  return `X-Timestamp:${timestampStr}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n${payload}`;
}

function buildEdgeSsmlFrame(
  requestId: string,
  timestampStr: string,
  voice: string,
  rate: string,
  text: string,
): string {
  const langMatch = /^([a-z]{2,3}-[A-Z]{2})/.exec(voice);
  const xmlLang = langMatch?.[1] ?? 'en-US';
  const safeRate = rate.trim() || '+0%';
  const escaped = escapeSsmlText(text);
  const ssml = `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='${xmlLang}'><voice name='${voice}'><prosody pitch='+0Hz' rate='${safeRate}' volume='+0%'>${escaped}</prosody></voice></speak>`;
  return `X-RequestId:${requestId}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${timestampStr}Z\r\nPath:ssml\r\n\r\n${ssml}`;
}

function parseEdgeAudioChunk(frameBuffer: ArrayBuffer): Uint8Array | null {
  if (frameBuffer.byteLength < 2) return null;
  const view = new DataView(frameBuffer);
  const headerLen = view.getUint16(0, false);
  const dataOffset = 2 + headerLen;
  if (dataOffset > frameBuffer.byteLength) return null;

  const headerText = new TextDecoder().decode(new Uint8Array(frameBuffer, 2, headerLen));
  if (!headerText.includes('Path:audio')) {
    return null;
  }
  return new Uint8Array(frameBuffer, dataOffset);
}

function concatChunks(chunks: Uint8Array[]): ArrayBuffer {
  const totalBytes = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged.buffer;
}

export async function synthesizeWithEdgeTts(
  text: string,
  voice: string,
  rate = '+0%',
  timeoutMs = 25000,
): Promise<TtsAudioResult> {
  const cleanedText = text.trim();
  if (!cleanedText) {
    throw new Error('TTS 合成文本不能为空');
  }

  const secMsGec = await generateSecMsGec();
  const connectionId = makeConnectionId();
  const requestId = makeConnectionId();
  const wsUrl =
    `wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1` +
    `?TrustedClientToken=${EDGE_TRUSTED_CLIENT_TOKEN}` +
    `&Sec-MS-GEC=${secMsGec}` +
    `&Sec-MS-GEC-Version=${EDGE_SEC_MS_GEC_VERSION}` +
    `&ConnectionId=${connectionId}`;

  return await new Promise<TtsAudioResult>((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    let settled = false;
    const ws = new WebSocket(wsUrl);
    ws.binaryType = 'arraybuffer';

    const cleanup = (): void => {
      clearTimeout(timer);
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        try {
          ws.close();
        } catch {
          // Ignore close errors
        }
      }
    };

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const timer = setTimeout(() => {
      fail(new Error(`Edge TTS WebSocket 合成超时 (${timeoutMs}ms)`));
    }, timeoutMs);

    ws.onopen = () => {
      try {
        const ts = new Date().toUTCString();
        ws.send(buildEdgeConfigFrame(ts));
        ws.send(buildEdgeSsmlFrame(requestId, new Date().toISOString(), voice, rate, cleanedText));
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    };

    ws.onmessage = (event: MessageEvent) => {
      if (event.data instanceof ArrayBuffer) {
        const audioBytes = parseEdgeAudioChunk(event.data);
        if (audioBytes && audioBytes.byteLength > 0) {
          chunks.push(audioBytes);
        }
        return;
      }

      if (typeof event.data === 'string' && event.data.includes('Path:turn.end')) {
        if (settled) return;
        settled = true;
        cleanup();
        const buffer = concatChunks(chunks);
        if (buffer.byteLength === 0) {
          reject(new Error('Edge TTS 未返回有效音频数据'));
          return;
        }
        resolve({
          buffer,
          mimeType: 'audio/mpeg',
          durationMs: estimateMp3DurationMs(buffer.byteLength, 48),
        });
      }
    };

    ws.onerror = () => {
      fail(new Error('Edge TTS WebSocket 连接失败（请检查网络或配置自定义 TTS）'));
    };

    ws.onclose = (closeEvt) => {
      if (settled) return;
      fail(
        new Error(
          `Edge TTS WebSocket 意外关闭 (code=${closeEvt.code}${closeEvt.reason ? `, reason=${closeEvt.reason}` : ''})`,
        ),
      );
    };
  });
}

export async function synthesizeWithCustomTts(
  text: string,
  config: TtsConfig,
  voiceOverride?: string,
  timeoutMs = 30000,
): Promise<TtsAudioResult> {
  const cleanedText = text.trim();
  if (!cleanedText) {
    throw new Error('TTS 合成文本不能为空');
  }

  const endpoint = resolveCustomTtsUrl(config.customBaseUrl ?? '');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (config.customApiKey?.trim()) {
      headers.Authorization = `Bearer ${config.customApiKey.trim()}`;
    }

    const response = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: config.customModel?.trim() || 'tts-1',
        input: cleanedText,
        voice: voiceOverride?.trim() || config.customVoice?.trim() || 'alloy',
        response_format: 'mp3',
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      const errBody = await response.text().catch(() => '');
      throw new Error(`自定义 TTS HTTP ${response.status}: ${errBody.slice(0, 240)}`);
    }

    const buffer = await response.arrayBuffer();
    if (buffer.byteLength === 0) {
      throw new Error('自定义 TTS 返回空音频');
    }

    const contentType = response.headers.get('content-type') || 'audio/mpeg';
    return {
      buffer,
      mimeType: contentType.split(';')[0] || 'audio/mpeg',
      durationMs: estimateMp3DurationMs(buffer.byteLength, 64),
    };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(`自定义 TTS 请求超时 (${timeoutMs}ms)`);
    }
    throw err instanceof Error ? err : new Error(String(err));
  } finally {
    clearTimeout(timer);
  }
}

export async function synthesizeSpeech(
  request: TtsProxyRequest,
  overrideTtsConfig?: TtsConfig,
): Promise<TtsAudioResult> {
  const startedAt = Date.now();
  const ttsConfig = overrideTtsConfig ?? (await getConfig()).tts;

  if (ttsConfig.provider === 'custom') {
    const res = await synthesizeWithCustomTts(request.text, ttsConfig, request.voice);
    logger.info('自定义 TTS 合成完成', {
      chars: request.text.length,
      bytes: res.buffer.byteLength,
      latencyMs: Date.now() - startedAt,
    });
    return res;
  }

  const resolvedVoice = request.voice?.trim()
    ? request.voice.trim()
    : selectEdgeVoice(request.text, ttsConfig.edgeVoice, request.language);
  const resolvedRate = request.rate?.trim() || ttsConfig.edgeRate || '+0%';

  const res = await synthesizeWithEdgeTts(request.text, resolvedVoice, resolvedRate);
  logger.info('Edge TTS 合成完成', {
    voice: resolvedVoice,
    chars: request.text.length,
    bytes: res.buffer.byteLength,
    latencyMs: Date.now() - startedAt,
  });
  return res;
}
