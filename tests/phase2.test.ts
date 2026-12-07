import { describe, expect, test } from 'bun:test';
import {
  EDGE_TRUSTED_CLIENT_TOKEN,
  escapeSsmlText,
  generateSecMsGec,
  resolveCustomTtsUrl,
  selectEdgeVoice,
} from '../src/background/ttsService';
import {
  arrayBufferToBase64,
  base64ToArrayBuffer,
  estimateMp3DurationMs,
} from '../src/utils/audioCodec';

describe('audioCodec', () => {
  test('round-trips 150 KB binary buffer without call stack overflow', () => {
    const size = 150 * 1024 + 17;
    const original = new Uint8Array(size);
    for (let i = 0; i < size; i++) {
      original[i] = (i * 31 + 7) & 0xff;
    }

    const base64 = arrayBufferToBase64(original.buffer);
    expect(typeof base64).toBe('string');
    expect(base64.length).toBeGreaterThan(0);

    const decoded = new Uint8Array(base64ToArrayBuffer(base64));
    expect(decoded.byteLength).toBe(original.byteLength);
    expect(decoded[0]).toBe(original[0]);
    expect(decoded[size - 1]).toBe(original[size - 1]);
    expect(decoded.every((v, idx) => v === original[idx])).toBe(true);
  });

  test('strips data URI prefix when decoding base64', () => {
    const bytes = new Uint8Array([1, 2, 3, 250, 251]);
    const dataUri = `data:audio/mpeg;base64,${arrayBufferToBase64(bytes.buffer)}`;
    const decoded = new Uint8Array(base64ToArrayBuffer(dataUri));
    expect(Array.from(decoded)).toEqual([1, 2, 3, 250, 251]);
  });

  test('estimates MP3 duration accurately at 48kbps', () => {
    // 6000 bytes * 8 = 48000 bits -> 1000ms at 48kbps
    expect(estimateMp3DurationMs(6000, 48)).toBe(1000);
    expect(estimateMp3DurationMs(0, 48)).toBe(0);
  });
});

describe('ttsService helpers', () => {
  test('escapes SSML XML special characters', () => {
    const raw = `A & B <tag> "hello" 'world'`;
    expect(escapeSsmlText(raw)).toBe(
      'A &amp; B &lt;tag&gt; &quot;hello&quot; &apos;world&apos;',
    );
  });

  test('generates deterministic 64-char uppercase SHA-256 Sec-MS-GEC per 5-minute window', async () => {
    const baseMs = 1_765_104_000_000; // aligned to 300s boundary
    const hashA = await generateSecMsGec(EDGE_TRUSTED_CLIENT_TOKEN, baseMs + 10_000);
    const hashB = await generateSecMsGec(EDGE_TRUSTED_CLIENT_TOKEN, baseMs + 290_000);
    const hashNextWindow = await generateSecMsGec(EDGE_TRUSTED_CLIENT_TOKEN, baseMs + 305_000);

    expect(hashA).toMatch(/^[0-9A-F]{64}$/);
    expect(hashA).toBe(hashB);
    expect(hashNextWindow).not.toBe(hashA);
  });

  test('normalizes custom TTS endpoint URL', () => {
    expect(resolveCustomTtsUrl('https://api.example.com/v1/')).toBe(
      'https://api.example.com/v1/audio/speech',
    );
    expect(resolveCustomTtsUrl('https://api.example.com/v1/audio/speech')).toBe(
      'https://api.example.com/v1/audio/speech',
    );
    expect(() => resolveCustomTtsUrl('   ')).toThrow();
  });

  test('selects matching Edge neural voice by text or language hint', () => {
    expect(selectEdgeVoice('你好，请回答这个问题', 'en-US-AriaNeural')).toBe(
      'zh-CN-XiaoxiaoNeural',
    );
    expect(selectEdgeVoice('Please describe your favorite book.', 'zh-CN-XiaoxiaoNeural')).toBe(
      'en-US-AriaNeural',
    );
    expect(selectEdgeVoice('Hello world', 'en-GB-SoniaNeural', 'en')).toBe('en-GB-SoniaNeural');
  });
});
