import {
  PROVIDER_PRESETS,
  type ExtensionConfig,
  type FsmState,
  type PlatformId,
  type ProviderPresetId,
} from '@/types/contracts';

export function applyPresetToTextChannel(
  config: ExtensionConfig,
  presetId: ProviderPresetId,
): ExtensionConfig {
  const preset = PROVIDER_PRESETS[presetId];
  const nextText = {
    ...config.textLLM,
    preset: presetId,
    baseUrl: presetId === 'custom' ? config.textLLM.baseUrl : preset.baseUrl,
    model: presetId === 'custom' ? config.textLLM.model : preset.defaultModel,
  };

  const nextVision = {
    ...config.visionLLM,
    reuseTextChannel: preset.supportsVision,
    enabled: preset.supportsVision ? true : config.visionLLM.enabled,
  };

  return {
    ...config,
    textLLM: nextText,
    visionLLM: nextVision,
  };
}

export function applyPresetToVisionChannel(
  config: ExtensionConfig,
  presetId: 'glm' | 'gemini',
): ExtensionConfig {
  const preset = PROVIDER_PRESETS[presetId];
  return {
    ...config,
    visionLLM: {
      ...config.visionLLM,
      enabled: true,
      reuseTextChannel: false,
      preset: presetId,
      baseUrl: preset.baseUrl,
      model: preset.defaultModel,
    },
  };
}

export type TelemetryTone = 'neutral' | 'blue' | 'emerald' | 'amber' | 'rose';

export interface FsmStateMeta {
  label: string;
  tone: TelemetryTone;
}

const FSM_META_MAP: Record<FsmState, FsmStateMeta> = {
  IDLE: { label: '空闲待命', tone: 'neutral' },
  NAVIGATING: { label: '切换节点中', tone: 'blue' },
  VIDEO_PLAYING: { label: '视频学习中', tone: 'emerald' },
  QUIZ_SOLVING: { label: '智能答题中', tone: 'blue' },
  RECOVERING: { label: '双模态自愈中', tone: 'amber' },
  COMPLETED: { label: '全部完成', tone: 'emerald' },
};

export function getFsmStateMeta(state: FsmState): FsmStateMeta {
  return FSM_META_MAP[state] ?? { label: state, tone: 'neutral' };
}

export function getPlatformLabel(platform: PlatformId): string {
  switch (platform) {
    case 'chaoxing':
      return '学习通';
    case 'unipus':
      return 'U校园';
    default:
      return '未连接课程页';
  }
}

export function computeProgressPercent(completed: number, total: number): number {
  if (!Number.isFinite(completed) || !Number.isFinite(total) || total <= 0) {
    return 0;
  }
  const pct = Math.round((completed / total) * 100);
  return Math.max(0, Math.min(100, pct));
}

export function extractOriginPattern(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    return `${parsed.protocol}//${parsed.host}/*`;
  } catch {
    return null;
  }
}

export function formatDurationClock(totalSeconds: number): string {
  if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) {
    return '00:00';
  }
  const sec = Math.floor(totalSeconds);
  const hours = Math.floor(sec / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  const rem = sec % 60;
  const mm = String(mins).padStart(2, '0');
  const ss = String(rem).padStart(2, '0');
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function shouldAutoRenderOnStatusUpdate(params: {
  onboardingCompleted: boolean;
  activeTab: 'dashboard' | 'settings' | 'logs';
  isEditingFormControl: boolean;
}): boolean {
  return (
    params.onboardingCompleted &&
    params.activeTab === 'dashboard' &&
    !params.isEditingFormControl
  );
}
