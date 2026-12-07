import { STORAGE_KEYS, type PlatformId, type QuizAnswer, type QuizQuestion } from '@/types/contracts';

interface CachedQuizEntry {
  selectedLabels?: string[];
  textAnswers?: string[];
  updatedAt: number;
}

type QuizCacheMap = Record<string, CachedQuizEntry>;

const MAX_CACHED_QUESTIONS = 500;

function hasExtensionStorage(): boolean {
  return typeof chrome !== 'undefined' && Boolean(chrome.storage?.local);
}

function normalizeCacheSegment(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

export function buildQuestionCacheKey(platform: PlatformId, q: QuizQuestion): string {
  const optsPart = q.options
    .map((o) => `${o.label.trim().toUpperCase()}:${normalizeCacheSegment(o.text)}`)
    .join('|');
  const idPart = q.hasEncryptedFontSuspect && q.id ? `#id=${q.id}` : '';
  return `${platform}::${q.type}::${normalizeCacheSegment(q.stem)}::${optsPart}${idPart}`;
}

export async function getCachedQuizAnswers(
  platform: PlatformId,
  questions: QuizQuestion[],
): Promise<Map<string, QuizAnswer>> {
  const result = new Map<string, QuizAnswer>();
  if (questions.length === 0 || !hasExtensionStorage()) {
    return result;
  }

  try {
    const raw = await chrome.storage.local.get(STORAGE_KEYS.QUIZ_CACHE);
    const cache = (raw?.[STORAGE_KEYS.QUIZ_CACHE] as QuizCacheMap | undefined) ?? {};
    for (const q of questions) {
      const key = buildQuestionCacheKey(platform, q);
      const entry = cache[key];
      if (!entry) continue;
      const hasLabels = Array.isArray(entry.selectedLabels) && entry.selectedLabels.length > 0;
      const hasTexts = Array.isArray(entry.textAnswers) && entry.textAnswers.length > 0;
      if (!hasLabels && !hasTexts) continue;

      result.set(q.id, {
        questionId: q.id,
        type: q.type,
        selectedLabels: hasLabels ? [...entry.selectedLabels!] : undefined,
        textAnswers: hasTexts ? [...entry.textAnswers!] : undefined,
      });
    }
  } catch {
    // Ignore storage read failures so solving continues normally
  }

  return result;
}

export async function saveCachedQuizAnswers(
  platform: PlatformId,
  questions: QuizQuestion[],
  answers: QuizAnswer[],
): Promise<void> {
  if (questions.length === 0 || answers.length === 0 || !hasExtensionStorage()) {
    return;
  }

  const questionById = new Map(questions.map((q) => [q.id, q]));

  try {
    const raw = await chrome.storage.local.get(STORAGE_KEYS.QUIZ_CACHE);
    const cache: QuizCacheMap = {
      ...((raw?.[STORAGE_KEYS.QUIZ_CACHE] as QuizCacheMap | undefined) ?? {}),
    };

    const now = Date.now();
    let updated = false;

    for (const ans of answers) {
      const q = questionById.get(ans.questionId);
      if (!q) continue;
      const hasLabels = Array.isArray(ans.selectedLabels) && ans.selectedLabels.length > 0;
      const hasTexts = Array.isArray(ans.textAnswers) && ans.textAnswers.length > 0;
      if (!hasLabels && !hasTexts) continue;

      const key = buildQuestionCacheKey(platform, q);
      cache[key] = {
        selectedLabels: hasLabels ? [...ans.selectedLabels!] : undefined,
        textAnswers: hasTexts ? [...ans.textAnswers!] : undefined,
        updatedAt: now,
      };
      updated = true;
    }

    if (!updated) return;

    const entries = Object.entries(cache);
    if (entries.length > MAX_CACHED_QUESTIONS) {
      entries.sort((a, b) => a[1].updatedAt - b[1].updatedAt);
      const trimmed = entries.slice(entries.length - MAX_CACHED_QUESTIONS);
      const prunedCache: QuizCacheMap = Object.fromEntries(trimmed);
      await chrome.storage.local.set({ [STORAGE_KEYS.QUIZ_CACHE]: prunedCache });
      return;
    }

    await chrome.storage.local.set({ [STORAGE_KEYS.QUIZ_CACHE]: cache });
  } catch {
    // Ignore storage write failures
  }
}
