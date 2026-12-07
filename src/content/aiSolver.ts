import { captureVisibleTab, requestLlm } from '@/content/runtimeRpc';
import { extractJsonBlock } from '@/content/selfHealing';
import type {
  ChatContentPart,
  ChatMessage,
  PlatformId,
  QuizAnswer,
  QuizQuestion,
} from '@/types/contracts';
import { createLogger } from '@/utils/logger';
import { getCachedQuizAnswers, saveCachedQuizAnswers } from '@/utils/quizCache';

const logger = createLogger('AiSolver');

export interface QuizSolveResult {
  answers: QuizAnswer[];
  degradedOnEncryptedFont: boolean;
  routeUsed: 'text' | 'vision';
}

function normalizeChoiceLabel(raw: string): string | null {
  const m = /([A-Z])/i.exec(raw.trim());
  return m?.[1] ? m[1].toUpperCase() : null;
}

export function parseQuizAnswersJson(
  rawContent: string,
  questions: QuizQuestion[],
): QuizAnswer[] {
  if (!rawContent.trim()) {
    throw new Error('模型返回空答案内容，未能解析出任何题目答案');
  }
  const jsonStr = extractJsonBlock(rawContent);
  const parsed = JSON.parse(jsonStr) as unknown;

  let rawList: unknown[] = [];
  if (Array.isArray(parsed)) {
    rawList = parsed;
  } else if (typeof parsed === 'object' && parsed !== null) {
    const obj = parsed as { answers?: unknown[]; a?: unknown[] };
    if (Array.isArray(obj.answers)) {
      rawList = obj.answers;
    } else if (Array.isArray(obj.a)) {
      rawList = obj.a;
    }
  }

  const qById = new Map(questions.map((q) => [q.id, q]));
  const results: QuizAnswer[] = [];

  rawList.forEach((item, idx) => {
    if (!item || typeof item !== 'object') return;
    const obj = item as Record<string, unknown>;
    const rawIdCandidate =
      typeof obj.questionId === 'string'
        ? obj.questionId
        : typeof obj.id === 'string'
          ? obj.id
          : questions[idx]?.id;
    const rawId = rawIdCandidate;
    if (!rawId) return;
    const refQuestion = qById.get(rawId) ?? questions[idx];
    const qType = refQuestion?.type ?? 'unknown';

    const rawLabels = Array.isArray(obj.selectedLabels)
      ? obj.selectedLabels
      : Array.isArray(obj.s)
        ? obj.s
        : null;

    let selectedLabels = rawLabels
      ? rawLabels
          .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
          .map(normalizeChoiceLabel)
          .filter((v): v is string => v !== null)
      : undefined;

    if (selectedLabels && (qType === 'single_choice' || qType === 'true_false')) {
      selectedLabels = selectedLabels.slice(0, 1);
    }

    const rawTexts = Array.isArray(obj.textAnswers)
      ? obj.textAnswers
      : Array.isArray(obj.t)
        ? obj.t
        : null;

    const textAnswers = rawTexts
      ? rawTexts.filter((v): v is string => typeof v === 'string').map((v) => v.trim())
      : undefined;

    results.push({
      questionId: rawId,
      type: qType,
      selectedLabels,
      textAnswers,
      confidence: typeof obj.confidence === 'number' ? obj.confidence : undefined,
      reasoning: typeof obj.reasoning === 'string' ? obj.reasoning : undefined,
    });
  });

  if (questions.length > 0 && results.length === 0) {
    throw new Error('模型返回空答案内容，未能解析出任何题目答案');
  }

  return results;
}

function isSensitiveContentError(message: string): boolean {
  return /OutputTextSensitiveContentDetected|sensitive|content_filter|BadRequest/i.test(message);
}

const RANDOM_FILL_WORDS = [
  'important',
  'interesting',
  'helpful',
  'useful',
  'different',
  'popular',
  'meaningful',
  'positive',
] as const;

const RANDOM_SUMMARY_SENTENCES = [
  'The speaker mainly shares personal experiences and practical viewpoints on this topic, supporting them with clear examples.',
  'The material introduces the key background and main ideas around everyday life and communication, highlighting practical takeaways.',
  'In this clip, the speaker explains how daily habits and thoughtful perspectives contribute to a more balanced and rewarding life.',
] as const;

function pickRandomItem<T>(items: readonly T[]): T {
  return items[Math.floor(Math.random() * items.length)]!;
}

/**
 * 为音视频配套题目按题型随机生成符合格式约束的作答，无需调用大模型
 */
export function generateRandomQuizAnswer(q: QuizQuestion): QuizAnswer {
  const labels = q.options.map((o) => o.label.trim().toUpperCase()).filter(Boolean);
  const fallbackLabels = labels.length > 0 ? labels : ['A', 'B', 'C', 'D'];

  if (q.type === 'multiple_choice') {
    if (labels.length === 1) {
      return { questionId: q.id, type: q.type, selectedLabels: [labels[0]!] };
    }
    const pool = [...new Set(fallbackLabels)];
    const minCount = Math.min(2, pool.length);
    const maxCount = Math.min(3, pool.length);
    const pickCount = minCount + Math.floor(Math.random() * (maxCount - minCount + 1));
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [pool[i], pool[j]] = [pool[j]!, pool[i]!];
    }
    return {
      questionId: q.id,
      type: q.type,
      selectedLabels: pool.slice(0, pickCount).sort(),
    };
  }

  if (q.type === 'single_choice' || q.type === 'true_false') {
    return {
      questionId: q.id,
      type: q.type,
      selectedLabels: [pickRandomItem(fallbackLabels)],
    };
  }

  if (q.type === 'fill_blank') {
    const count = Math.max(1, q.blankCount ?? 1);
    const textAnswers = Array.from({ length: count }, () => pickRandomItem(RANDOM_FILL_WORDS));
    return {
      questionId: q.id,
      type: q.type,
      textAnswers,
    };
  }

  if (labels.length > 0) {
    return {
      questionId: q.id,
      type: q.type,
      selectedLabels: [pickRandomItem(labels)],
    };
  }

  const count = Math.max(1, q.blankCount ?? 1);
  const textAnswers = Array.from({ length: count }, () => pickRandomItem(RANDOM_SUMMARY_SENTENCES));
  return {
    questionId: q.id,
    type: q.type,
    textAnswers,
  };
}

export async function solveQuizDetailed(
  questions: QuizQuestion[],
  platform: PlatformId,
): Promise<QuizSolveResult> {
  if (questions.length === 0) {
    return { answers: [], degradedOnEncryptedFont: false, routeUsed: 'text' };
  }

  const randomAnswerById = new Map<string, QuizAnswer>();
  const aiTargetQuestions: QuizQuestion[] = [];
  for (const q of questions) {
    if (q.preferRandomFill) {
      randomAnswerById.set(q.id, generateRandomQuizAnswer(q));
    } else {
      aiTargetQuestions.push(q);
    }
  }

  if (aiTargetQuestions.length === 0) {
    const randomOnlyAnswers = questions
      .map((q) => randomAnswerById.get(q.id))
      .filter((a): a is QuizAnswer => a !== undefined);
    logger.info('媒体配套题已按题型随机生成作答，跳过大模型调用', {
      questionCount: questions.length,
      answerCount: randomOnlyAnswers.length,
    });
    return {
      answers: randomOnlyAnswers,
      degradedOnEncryptedFont: false,
      routeUsed: 'text',
    };
  }

  const cachedMap = await getCachedQuizAnswers(platform, aiTargetQuestions);
  const uncachedQuestions = aiTargetQuestions.filter((q) => !cachedMap.has(q.id));

  if (uncachedQuestions.length === 0) {
    const cachedAnswers = questions
      .map((q) => randomAnswerById.get(q.id) ?? cachedMap.get(q.id))
      .filter((a): a is QuizAnswer => a !== undefined);
    logger.info('命中本地题库缓存，跳过大模型调用', {
      questionCount: questions.length,
      answerCount: cachedAnswers.length,
    });
    return {
      answers: cachedAnswers,
      degradedOnEncryptedFont: false,
      routeUsed: 'text',
    };
  }

  const needsVision = uncachedQuestions.some((q) => q.hasEncryptedFontSuspect);
  const shot = needsVision ? await captureVisibleTab('jpeg', 62) : null;

  const systemPrompt = [
    '你是高精度中国大学在线课程测验解题助手。请直接给出准确答案，只输出紧凑合法 JSON，禁止输出解析过程、推理文字或复述题干，避免触发内容审核并提升速度。',
    '严格约束：',
    '1. single_choice / true_false 的 selectedLabels 必须且只能包含 1 个最准确的选项字母（如 ["C"]）。',
    '2. multiple_choice 的 selectedLabels 必须包含全部正确选项字母，少选漏选不得分（如 ["B","C","D"]）。',
    '3. fill_blank / short_answer 在 textAnswers 中按空位顺序给出准确文本。',
    '输出格式：',
    '{"answers":[{"questionId":"题目原始id","selectedLabels":["C"],"textAnswers":[]}]}',
  ].join('\n');

  const ultraTerseSystemPrompt =
    '只输出严格合法JSON，严禁输出任何汉字、解释、题干或Markdown。格式：{"answers":[{"questionId":"id","selectedLabels":["A"],"textAnswers":[]}]}';

  const serializedQuestions = JSON.stringify(
    uncachedQuestions.map((q) => ({
      questionId: q.id,
      index: q.index,
      type: q.type,
      stem: q.stem,
      options: q.options.map((o) => ({ label: o.label, text: o.text })),
      blankCount: q.blankCount,
      hasEncryptedFontSuspect: q.hasEncryptedFontSuspect,
    })),
  );

  const userText = [
    `平台: ${platform}`,
    needsVision
      ? '注意：部分题干或选项可能包含加密字体乱码，请优先结合下方页面截图中的真实视觉文字作答！'
      : '',
    '题目列表：',
    serializedQuestions,
  ]
    .filter(Boolean)
    .join('\n');

  const userContent: string | ChatContentPart[] =
    needsVision && shot?.ok && shot.dataUrl
      ? [
          { type: 'text', text: userText },
          { type: 'image_url', image_url: { url: shot.dataUrl, detail: 'high' } },
        ]
      : userText;

  const buildMessages = (sys: string): ChatMessage[] => [
    { role: 'system', content: sys },
    { role: 'user', content: userContent },
  ];

  const requestOnce = async (sys: string) =>
    await requestLlm({
      route: needsVision ? 'vision' : 'text',
      messages: buildMessages(sys),
      temperature: 0,
      maxTokens: 2048,
      jsonMode: true,
      disableThinking: true,
    });

  let response = await requestOnce(systemPrompt);
  let freshAnswers: QuizAnswer[] | null = null;
  let lastSolveError: Error | null = null;

  if (response.ok) {
    try {
      freshAnswers = parseQuizAnswersJson(response.content, uncachedQuestions);
    } catch (err) {
      lastSolveError = err instanceof Error ? err : new Error(String(err));
    }
  } else {
    lastSolveError = new Error(response.error ?? '大模型答题代理调用失败');
  }

  const shouldRetryTerse =
    freshAnswers === null &&
    ((!response.ok && isSensitiveContentError(response.error ?? '')) ||
      (response.ok && lastSolveError !== null));

  if (shouldRetryTerse) {
    logger.warn('答题请求触发审核或空/残缺 JSON，使用极简纯字母协议自动重试一次', {
      reason: lastSolveError?.message,
    });
    response = await requestOnce(ultraTerseSystemPrompt);
    if (!response.ok) {
      throw new Error(response.error ?? '大模型答题代理重试失败');
    }
    freshAnswers = parseQuizAnswersJson(response.content, uncachedQuestions);
  } else if (freshAnswers === null) {
    throw lastSolveError ?? new Error('大模型答题解析失败');
  }

  const degradedOnEncryptedFont = needsVision && (response.degradedToText || !shot?.ok);
  if (!degradedOnEncryptedFont && freshAnswers.length > 0) {
    await saveCachedQuizAnswers(platform, uncachedQuestions, freshAnswers);
  }

  const freshById = new Map(freshAnswers.map((a) => [a.questionId, a]));
  const answers: QuizAnswer[] = questions
    .map((q) => randomAnswerById.get(q.id) ?? freshById.get(q.id) ?? cachedMap.get(q.id))
    .filter((a): a is QuizAnswer => a !== undefined);

  logger.info('AI 解题完成', {
    questionCount: questions.length,
    cachedHits: cachedMap.size,
    answerCount: answers.length,
    routeUsed: response.routeUsed,
    degradedToText: response.degradedToText,
    degradedOnEncryptedFont,
    summary: answers.map((a) => ({
      id: a.questionId,
      labels: a.selectedLabels,
      texts: a.textAnswers,
    })),
  });

  return {
    answers,
    degradedOnEncryptedFont,
    routeUsed: response.routeUsed,
  };
}

export async function solveQuizWithLlm(
  questions: QuizQuestion[],
  platform: PlatformId,
): Promise<QuizAnswer[]> {
  const res = await solveQuizDetailed(questions, platform);
  return res.answers;
}
