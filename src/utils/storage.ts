import {
  PROVIDER_PRESETS,
  STORAGE_KEYS,
  type EngineRuntimeStatus,
  type ExtensionConfig,
  type ManagedTabMap,
  type TabStatusMap,
} from '@/types/contracts';

export function createDefaultConfig(): ExtensionConfig {
  const gemini = PROVIDER_PRESETS.gemini;
  return {
    version: 1,
    onboardingCompleted: false,
    textLLM: {
      preset: 'gemini',
      baseUrl: gemini.baseUrl,
      apiKey: '',
      model: gemini.defaultModel,
      temperature: 0.2,
      maxTokens: 2048,
      timeoutMs: 45000,
    },
    visionLLM: {
      enabled: true,
      reuseTextChannel: true,
      preset: 'gemini',
      baseUrl: gemini.baseUrl,
      apiKey: '',
      model: gemini.defaultModel,
      temperature: 0.1,
      maxTokens: 2048,
      timeoutMs: 90000,
    },
    switches: {
      masterEnabled: false,
      debugDryRun: false,
      enableVideo: true,
      enableQuiz: true,
      enableSelfHealing: true,
      allowSafePlaybackRate: false,
      preferredPlaybackRate: 1.0,
    },
    healing: {
      maxConsecutiveRetries: 3,
      maxPerNodeRetries: 5,
      watchdogTimeoutMs: 45000,
    },
  };
}

export function createDefaultRuntimeStatus(): EngineRuntimeStatus {
  return {
    state: 'IDLE',
    platform: 'unknown',
    progress: {
      completedNodes: 0,
      totalNodes: 0,
    },
    consecutiveHealingCount: 0,
    updatedAt: Date.now(),
  };
}

function mergeConfig(stored: Partial<ExtensionConfig> | undefined): ExtensionConfig {
  const defaults = createDefaultConfig();
  if (!stored) return defaults;

  const textLLM = {
    ...defaults.textLLM,
    ...(stored.textLLM ?? {}),
  };
  if (textLLM.preset === 'gemini' && textLLM.model === 'gemini-2.5-flash') {
    textLLM.model = PROVIDER_PRESETS.gemini.defaultModel;
  }
  if (textLLM.timeoutMs === 30000) {
    textLLM.timeoutMs = defaults.textLLM.timeoutMs;
  }

  const visionLLM = {
    ...defaults.visionLLM,
    ...(stored.visionLLM ?? {}),
  };
  if (visionLLM.preset === 'gemini' && visionLLM.model === 'gemini-2.5-flash') {
    visionLLM.model = PROVIDER_PRESETS.gemini.defaultModel;
  }
  if (visionLLM.timeoutMs === 30000 || visionLLM.timeoutMs === 40000) {
    visionLLM.timeoutMs = defaults.visionLLM.timeoutMs;
  }

  return {
    version: 1,
    onboardingCompleted: stored.onboardingCompleted ?? defaults.onboardingCompleted,
    textLLM,
    visionLLM,
    switches: {
      ...defaults.switches,
      ...(stored.switches ?? {}),
    },
    healing: {
      ...defaults.healing,
      ...(stored.healing ?? {}),
    },
  };
}

export async function getConfig(): Promise<ExtensionConfig> {
  const result = await chrome.storage.local.get(STORAGE_KEYS.CONFIG);
  const stored = result[STORAGE_KEYS.CONFIG] as Partial<ExtensionConfig> | undefined;
  return mergeConfig(stored);
}

export async function saveConfig(patch: Partial<ExtensionConfig>): Promise<ExtensionConfig> {
  const current = await getConfig();
  const next: ExtensionConfig = {
    version: 1,
    onboardingCompleted: patch.onboardingCompleted ?? current.onboardingCompleted,
    textLLM: patch.textLLM ? { ...current.textLLM, ...patch.textLLM } : current.textLLM,
    visionLLM: patch.visionLLM ? { ...current.visionLLM, ...patch.visionLLM } : current.visionLLM,
    switches: patch.switches ? { ...current.switches, ...patch.switches } : current.switches,
    healing: patch.healing ? { ...current.healing, ...patch.healing } : current.healing,
  };
  await chrome.storage.local.set({ [STORAGE_KEYS.CONFIG]: next });
  return next;
}

export async function ensureDefaultConfigInitialized(): Promise<ExtensionConfig> {
  const result = await chrome.storage.local.get(STORAGE_KEYS.CONFIG);
  const existing = result[STORAGE_KEYS.CONFIG] as Partial<ExtensionConfig> | undefined;
  const merged = mergeConfig(existing);
  const changed =
    !existing ||
    existing.textLLM?.model !== merged.textLLM.model ||
    existing.visionLLM?.model !== merged.visionLLM.model ||
    existing.textLLM?.timeoutMs !== merged.textLLM.timeoutMs ||
    existing.visionLLM?.timeoutMs !== merged.visionLLM.timeoutMs;
  if (changed) {
    await chrome.storage.local.set({ [STORAGE_KEYS.CONFIG]: merged });
  }
  return merged;
}

export async function getRuntimeStatus(): Promise<EngineRuntimeStatus> {
  const result = await chrome.storage.local.get(STORAGE_KEYS.RUNTIME_STATUS);
  const stored = result[STORAGE_KEYS.RUNTIME_STATUS] as EngineRuntimeStatus | undefined;
  return stored ?? createDefaultRuntimeStatus();
}

export async function saveRuntimeStatus(status: EngineRuntimeStatus): Promise<void> {
  await chrome.storage.local.set({
    [STORAGE_KEYS.RUNTIME_STATUS]: {
      ...status,
      updatedAt: Date.now(),
    },
  });
}

export async function getTabStatuses(): Promise<TabStatusMap> {
  const result = await chrome.storage.local.get(STORAGE_KEYS.TAB_STATUSES);
  const stored = result[STORAGE_KEYS.TAB_STATUSES] as TabStatusMap | undefined;
  return stored ?? {};
}

export async function saveTabStatuses(map: TabStatusMap): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_KEYS.TAB_STATUSES]: map });
}

export async function getManagedTabs(): Promise<ManagedTabMap> {
  const result = await chrome.storage.local.get(STORAGE_KEYS.MANAGED_TABS);
  const stored = result[STORAGE_KEYS.MANAGED_TABS] as ManagedTabMap | undefined;
  return stored ?? {};
}

export async function saveManagedTabs(map: ManagedTabMap): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_KEYS.MANAGED_TABS]: map });
}

export function subscribeConfigChanges(listener: (config: ExtensionConfig) => void): () => void {
  const handler = (
    changes: Record<string, chrome.storage.StorageChange>,
    areaName: string,
  ): void => {
    if (areaName !== 'local') return;
    const change = changes[STORAGE_KEYS.CONFIG];
    if (!change) return;
    listener(mergeConfig(change.newValue as Partial<ExtensionConfig> | undefined));
  };
  chrome.storage.onChanged.addListener(handler);
  return () => {
    chrome.storage.onChanged.removeListener(handler);
  };
}
