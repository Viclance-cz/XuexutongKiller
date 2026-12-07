import { describe, expect, test } from 'bun:test';
import { PROVIDER_PRESETS, type FsmState } from '../src/types/contracts';
import {
  applyPresetToTextChannel,
  applyPresetToVisionChannel,
  computeProgressPercent,
  escapeHtml,
  extractOriginPattern,
  formatDurationClock,
  getFsmStateMeta,
  getPlatformLabel,
} from '../src/ui/stateHelpers';
import { createDefaultConfig } from '../src/utils/storage';

describe('UI stateHelpers', () => {
  test('applyPresetToTextChannel switches DeepSeek / Gemini / Custom and sets vision reuse default', () => {
    const base = createDefaultConfig();

    const ds = applyPresetToTextChannel(base, 'deepseek');
    expect(ds.textLLM.preset).toBe('deepseek');
    expect(ds.textLLM.baseUrl).toBe(PROVIDER_PRESETS.deepseek.baseUrl);
    expect(ds.textLLM.model).toBe('deepseek-chat');
    expect(ds.visionLLM.reuseTextChannel).toBe(false);

    const gem = applyPresetToTextChannel(ds, 'gemini');
    expect(gem.textLLM.preset).toBe('gemini');
    expect(gem.textLLM.baseUrl).toBe(PROVIDER_PRESETS.gemini.baseUrl);
    expect(gem.textLLM.model).toBe('gemini-3.5-flash-lite');
    expect(gem.visionLLM.enabled).toBe(true);
    expect(gem.visionLLM.reuseTextChannel).toBe(true);

    const glm = applyPresetToTextChannel(ds, 'glm');
    expect(glm.textLLM.preset).toBe('glm');
    expect(glm.textLLM.baseUrl).toBe('https://ark.cn-beijing.volces.com/api/v3/responses');
    expect(glm.textLLM.model).toBe('glm-5-3-flash-260828');
    expect(glm.visionLLM.enabled).toBe(true);
    expect(glm.visionLLM.reuseTextChannel).toBe(true);

    const dsWithGlmVision = applyPresetToVisionChannel(ds, 'glm');
    expect(dsWithGlmVision.textLLM.preset).toBe('deepseek');
    expect(dsWithGlmVision.visionLLM.reuseTextChannel).toBe(false);
    expect(dsWithGlmVision.visionLLM.baseUrl).toBe(
      'https://ark.cn-beijing.volces.com/api/v3/responses',
    );
    expect(dsWithGlmVision.visionLLM.model).toBe('glm-5-3-flash-260828');

    gem.textLLM.baseUrl = 'https://my-proxy.example.com/v1';
    gem.textLLM.model = 'custom-model';
    const custom = applyPresetToTextChannel(gem, 'custom');
    expect(custom.textLLM.preset).toBe('custom');
    expect(custom.textLLM.baseUrl).toBe('https://my-proxy.example.com/v1');
    expect(custom.textLLM.model).toBe('custom-model');
    expect(custom.visionLLM.reuseTextChannel).toBe(false);
  });

  test('getFsmStateMeta returns labels and tones for all 7 FSM states', () => {
    const states: FsmState[] = [
      'IDLE',
      'NAVIGATING',
      'VIDEO_PLAYING',
      'QUIZ_SOLVING',
      'VOICE_SOLVING',
      'RECOVERING',
      'COMPLETED',
    ];
    for (const s of states) {
      const meta = getFsmStateMeta(s);
      expect(meta.label.length).toBeGreaterThan(0);
    }
    expect(getFsmStateMeta('RECOVERING').tone).toBe('amber');
    expect(getFsmStateMeta('COMPLETED').tone).toBe('emerald');
  });

  test('computeProgressPercent clamps safely across edge cases', () => {
    expect(computeProgressPercent(0, 0)).toBe(0);
    expect(computeProgressPercent(3, 10)).toBe(30);
    expect(computeProgressPercent(12, 10)).toBe(100);
    expect(computeProgressPercent(-2, 10)).toBe(0);
  });

  test('extractOriginPattern extracts origin wildcard for optional host permissions', () => {
    expect(extractOriginPattern('https://api.example.com:8443/v1/chat')).toBe(
      'https://api.example.com:8443/*',
    );
    expect(extractOriginPattern('http://localhost:11434/v1')).toBe('http://localhost:11434/*');
    expect(extractOriginPattern('not-a-url')).toBeNull();
    expect(extractOriginPattern('ftp://example.com')).toBeNull();
  });

  test('getPlatformLabel, formatDurationClock and escapeHtml work safely', () => {
    expect(getPlatformLabel('chaoxing')).toBe('学习通');
    expect(getPlatformLabel('unipus')).toBe('U校园');
    expect(getPlatformLabel('unknown')).toBe('未连接课程页');
    expect(formatDurationClock(0)).toBe('00:00');
    expect(formatDurationClock(125)).toBe('02:05');
    expect(formatDurationClock(3661)).toBe('1:01:01');
    expect(escapeHtml('<script>alert("x")</script>')).toBe(
      '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;',
    );
  });
});
