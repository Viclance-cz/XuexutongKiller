import {
  STORAGE_KEYS,
  type DynamicSelectorEntry,
  type DynamicSelectorMap,
  type PlatformId,
  type SelectorKey,
} from '@/types/contracts';

export async function getDynamicSelectors(): Promise<DynamicSelectorMap> {
  const result = await chrome.storage.local.get(STORAGE_KEYS.DYNAMIC_SELECTORS);
  const raw = result[STORAGE_KEYS.DYNAMIC_SELECTORS] as DynamicSelectorMap | undefined;
  return raw ?? {};
}

export async function getSelectorOverride(key: SelectorKey): Promise<DynamicSelectorEntry | null> {
  const map = await getDynamicSelectors();
  return map[key] ?? null;
}

export async function setSelectorOverride(
  entry: Omit<DynamicSelectorEntry, 'updatedAt' | 'hitCount'>,
): Promise<DynamicSelectorEntry> {
  const map = await getDynamicSelectors();
  const prev = map[entry.key];
  const nextEntry: DynamicSelectorEntry = {
    ...entry,
    updatedAt: Date.now(),
    hitCount: prev ? prev.hitCount : 0,
  };
  const nextMap: DynamicSelectorMap = {
    ...map,
    [entry.key]: nextEntry,
  };
  await chrome.storage.local.set({ [STORAGE_KEYS.DYNAMIC_SELECTORS]: nextMap });
  return nextEntry;
}

export async function recordSelectorHit(key: SelectorKey): Promise<void> {
  const map = await getDynamicSelectors();
  const existing = map[key];
  if (!existing) return;
  const nextMap: DynamicSelectorMap = {
    ...map,
    [key]: {
      ...existing,
      hitCount: existing.hitCount + 1,
      updatedAt: Date.now(),
    },
  };
  await chrome.storage.local.set({ [STORAGE_KEYS.DYNAMIC_SELECTORS]: nextMap });
}

export async function removeSelectorOverride(key: SelectorKey): Promise<void> {
  const map = await getDynamicSelectors();
  if (!(key in map)) return;
  const nextMap = { ...map };
  delete nextMap[key];
  await chrome.storage.local.set({ [STORAGE_KEYS.DYNAMIC_SELECTORS]: nextMap });
}

export async function clearSelectorOverrides(platform?: PlatformId): Promise<void> {
  if (!platform) {
    await chrome.storage.local.set({ [STORAGE_KEYS.DYNAMIC_SELECTORS]: {} });
    return;
  }
  const map = await getDynamicSelectors();
  const filtered: DynamicSelectorMap = {};
  for (const [key, entry] of Object.entries(map)) {
    if (entry.platform !== platform) {
      filtered[key] = entry;
    }
  }
  await chrome.storage.local.set({ [STORAGE_KEYS.DYNAMIC_SELECTORS]: filtered });
}
