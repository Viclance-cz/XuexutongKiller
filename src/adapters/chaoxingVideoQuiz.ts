import {
  detectEncryptedFont,
  isElementVisible,
  normalizeText,
} from '@/adapters/baseAdapter';
import { solveQuizDetailed } from '@/content/aiSolver';
import type { QuizOption, QuizQuestion, QuizQuestionType } from '@/types/contracts';
import { decryptChaoxingFontForDoc, decryptElementTextWithMap } from '@/utils/cxFontDecryptor';
import { humanClick, sleep } from '@/utils/humanize';
import { createLogger } from '@/utils/logger';

const logger = createLogger('ChaoxingVideoQuiz', { platform: 'chaoxing' });

const VIDEO_QUIZ_CONTAINER_SELECTORS = [
  '.ans-videoquiz',
  '#videoquiz',
  '.tkTopic',
  '.ans-videoquiz-wrap',
  '.ans-videoquiz-box',
] as const;

export interface ExtractedVideoQuizOption {
  label: string;
  text: string;
  input: HTMLInputElement | null;
  clickTarget: Element;
}

export interface ExtractedVideoQuiz {
  container: Element;
  question: QuizQuestion;
  options: ExtractedVideoQuizOption[];
  submitButton: Element | null;
}

export function findVisibleVideoQuizContainer(doc: Document): Element | null {
  for (const selector of VIDEO_QUIZ_CONTAINER_SELECTORS) {
    const candidates = Array.from(doc.querySelectorAll(selector));
    for (const el of candidates) {
      if (!isElementVisible(el)) continue;
      if (
        el.querySelector(
          'input[type="radio"], input[type="checkbox"], .ans-videoquiz-opt, .ans-videoquiz-opts li',
        ) !== null
      ) {
        return el;
      }
    }
  }

  const optInput = doc.querySelector('input[name="ans-videoquiz-opt"], .ans-videoquiz-opt');
  if (optInput && isElementVisible(optInput)) {
    const wrapper =
      optInput.closest('.ans-videoquiz, #videoquiz, .tkTopic, form, [class*="videoquiz"]') ??
      optInput.parentElement;
    if (wrapper && isElementVisible(wrapper)) {
      return wrapper;
    }
  }

  return null;
}

function findVideoQuizSubmitButton(container: Element, doc: Document): Element | null {
  const directSelectors = [
    '.ans-videoquiz-submit',
    'button.submit',
    'a.ans-videoquiz-submit',
    '.ans-videoquiz-btn',
  ];
  for (const sel of directSelectors) {
    const el = container.querySelector(sel) ?? doc.querySelector(sel);
    if (el && isElementVisible(el)) return el;
  }

  const buttons = Array.from(container.querySelectorAll('button, a, input[type="button"], input[type="submit"]'));
  for (const btn of buttons) {
    if (!isElementVisible(btn)) continue;
    const text = normalizeText(
      btn instanceof HTMLInputElement ? btn.value : btn.textContent,
    );
    if (/^(提交|确定|确认|回答)$/.test(text)) {
      return btn;
    }
  }
  return null;
}

export async function extractVideoQuizFromContainer(
  container: Element,
  doc: Document,
): Promise<ExtractedVideoQuiz | null> {
  let decryptedCharMap: Map<string, string> | null = null;
  if (detectEncryptedFont(container)) {
    try {
      const decryptRes = await decryptChaoxingFontForDoc(doc, [container]);
      if (decryptRes.ok && decryptRes.mappedCount > 0 && decryptRes.lowConfidenceCount === 0) {
        decryptedCharMap = decryptRes.charMap;
      }
    } catch {
      // Fall back to raw text or deterministic fallback
    }
  }

  const readText = (el: Element): string =>
    decryptedCharMap ? decryptElementTextWithMap(el, decryptedCharMap) : (el.textContent ?? '');

  const stemEl =
    container.querySelector(
      '.ans-videoquiz-title, .tkTopic_title, .ans-videoquiz-stem, h3, h4, p',
    ) ?? container;
  const stem = normalizeText(readText(stemEl)) || '视频内弹题';

  const rawRows = Array.from(
    container.querySelectorAll('ul.ans-videoquiz-opts li, .ans-videoquiz-opts li, .ans-videoquiz-opt, label'),
  );
  const optionRows = rawRows.filter(
    (el) =>
      !rawRows.some((other) => other !== el && el.contains(other)) &&
      (el.querySelector('input[type="radio"], input[type="checkbox"]') !== null ||
        el.matches('.ans-videoquiz-opt')),
  );

  const options: ExtractedVideoQuizOption[] = [];
  if (optionRows.length > 0) {
    optionRows.forEach((row, idx) => {
      const input = row.querySelector(
        'input[type="radio"], input[type="checkbox"]',
      ) as HTMLInputElement | null;
      const rawBody = normalizeText(readText(row));
      const valAttr = (input?.value ?? '').trim().toUpperCase();
      let label = String.fromCharCode(65 + idx);
      if (/^[A-Z]$/.test(valAttr)) {
        label = valAttr;
      } else {
        const prefixMatch = /^([A-Z])(?:[\s.、:：)]|$)/.exec(rawBody.toUpperCase());
        if (prefixMatch?.[1]) {
          label = prefixMatch[1];
        }
      }
      const cleanBody = rawBody.replace(/^[A-Z][\s.、:：)]+\s*/i, '').trim() || rawBody || label;
      options.push({
        label,
        text: `${label}. ${cleanBody}`,
        input,
        clickTarget: row.querySelector('label') ?? row,
      });
    });
  } else {
    const inputs = Array.from(
      container.querySelectorAll('input[type="radio"], input[type="checkbox"]'),
    ) as HTMLInputElement[];
    inputs.forEach((inp, idx) => {
      const valAttr = (inp.value ?? '').trim().toUpperCase();
      const label = /^[A-Z]$/.test(valAttr) ? valAttr : String.fromCharCode(65 + idx);
      const siblingText = normalizeText(inp.parentElement?.textContent);
      const cleanBody = siblingText.replace(/^[A-Z][\s.、:：)]+\s*/i, '').trim() || label;
      options.push({
        label,
        text: `${label}. ${cleanBody}`,
        input: inp,
        clickTarget: inp.parentElement ?? inp,
      });
    });
  }

  if (options.length === 0) {
    return null;
  }

  const hasCheckbox = options.some((o) => o.input?.type === 'checkbox');
  let type: QuizQuestionType = 'single_choice';
  if (hasCheckbox || /多选/.test(stem)) {
    type = 'multiple_choice';
  } else if (
    options.length === 2 &&
    /对|错|正确|错误|true|false/i.test(options.map((o) => o.text).join(''))
  ) {
    type = 'true_false';
  }

  const quizOptions: QuizOption[] = options.map((o) => ({
    label: o.label,
    text: o.text,
  }));

  const question: QuizQuestion = {
    id: `cx_vq_${Date.now()}`,
    index: 1,
    type,
    stem,
    options: quizOptions,
    hasEncryptedFontSuspect: decryptedCharMap ? false : detectEncryptedFont(container),
  };

  return {
    container,
    question,
    options,
    submitButton: findVideoQuizSubmitButton(container, doc),
  };
}

async function dismissVideoQuizFeedback(
  doc: Document,
  submitButton?: Element | null,
): Promise<void> {
  const feedbackButtons = Array.from(
    doc.querySelectorAll('.ans-videoquiz-continue, button, a'),
  );
  for (const el of feedbackButtons) {
    if (el === submitButton || el.classList.contains('ans-videoquiz-submit')) continue;
    if (!isElementVisible(el)) continue;
    const text = normalizeText(el.textContent);
    if (
      el.classList.contains('ans-videoquiz-continue') ||
      /^(确定|继续播放|继续|重新作答|知道了)$/.test(text)
    ) {
      await humanClick(el, { scrollIntoView: false, preDelayMeanMs: 60 }).catch(() => undefined);
      (el as HTMLElement).click?.();
      await sleep(120);
    }
  }
}

function buildCheckboxFallbackCombinations(labels: string[], maxCount: number): string[][] {
  const combos: string[][] = [];
  const pushUnique = (arr: string[]) => {
    if (combos.length < maxCount && arr.length > 0) {
      combos.push(arr);
    }
  };

  // Size 2 first (most common multiple-choice count)
  for (let i = 0; i < labels.length; i++) {
    for (let j = i + 1; j < labels.length; j++) {
      pushUnique([labels[i]!, labels[j]!]);
    }
  }
  // Size 3
  for (let i = 0; i < labels.length; i++) {
    for (let j = i + 1; j < labels.length; j++) {
      for (let k = j + 1; k < labels.length; k++) {
        pushUnique([labels[i]!, labels[j]!, labels[k]!]);
      }
    }
  }
  // Size 1
  for (const l of labels) {
    pushUnique([l]);
  }
  // All options
  if (labels.length >= 4) {
    pushUnique([...labels]);
  }

  return combos;
}

export async function handleChaoxingVideoQuiz(
  videoDoc: Document,
  deps: {
    solveQuizFn?: typeof solveQuizDetailed;
    waitAfterSubmitMs?: number;
    maxFallbackAttempts?: number;
  } = {},
): Promise<'none' | 'solved' | 'unsolvable'> {
  const container = findVisibleVideoQuizContainer(videoDoc);
  if (!container) return 'none';

  const extracted = await extractVideoQuizFromContainer(container, videoDoc);
  if (!extracted || extracted.options.length === 0 || !extracted.submitButton) {
    logger.warn('检测到视频内弹题浮层但无法识别选项或提交按钮');
    return 'unsolvable';
  }

  const solveQuizFn = deps.solveQuizFn ?? solveQuizDetailed;
  const waitAfterSubmitMs = deps.waitAfterSubmitMs ?? 650;
  const maxFallbackAttempts = deps.maxFallbackAttempts ?? 12;
  const triedKeys = new Set<string>();

  const applyAndSubmit = async (labels: string[]): Promise<boolean> => {
    const normalized = Array.from(
      new Set(labels.map((l) => l.trim().toUpperCase()).filter(Boolean)),
    ).sort();
    if (normalized.length === 0) return false;
    const key = normalized.join(',');
    if (triedKeys.has(key)) return false;
    triedKeys.add(key);

    const targetSet = new Set(normalized);
    const liveContainer = findVisibleVideoQuizContainer(videoDoc);
    if (!liveContainer) return true;

    const liveExtracted = await extractVideoQuizFromContainer(liveContainer, videoDoc);
    if (!liveExtracted || !liveExtracted.submitButton) return false;

    const isMulti = liveExtracted.question.type === 'multiple_choice';

    // Uncheck stale checkboxes before selecting the new combination
    if (isMulti) {
      for (const opt of liveExtracted.options) {
        if (opt.input && opt.input.checked && !targetSet.has(opt.label)) {
          await humanClick(opt.clickTarget, { scrollIntoView: false, preDelayMeanMs: 40 }).catch(
            () => undefined,
          );
          if (opt.input.checked) {
            opt.input.click();
          }
          if (opt.input.checked) {
            opt.input.checked = false;
            opt.input.dispatchEvent(new Event('change', { bubbles: true }));
          }
        }
      }
    }

    for (const opt of liveExtracted.options) {
      if (!targetSet.has(opt.label)) continue;
      if (!opt.input || !opt.input.checked) {
        await humanClick(opt.clickTarget, { scrollIntoView: false, preDelayMeanMs: 50 }).catch(
          () => undefined,
        );
        if (opt.input && !opt.input.checked) {
          opt.input.click();
        }
        if (opt.input && !opt.input.checked) {
          opt.input.checked = true;
          opt.input.dispatchEvent(new Event('change', { bubbles: true }));
        }
      }
    }

    await sleep(100);
    await humanClick(liveExtracted.submitButton, {
      scrollIntoView: false,
      preDelayMeanMs: 60,
    }).catch(() => undefined);
    (liveExtracted.submitButton as HTMLElement).click?.();

    await sleep(waitAfterSubmitMs);
    await dismissVideoQuizFeedback(videoDoc, liveExtracted.submitButton);

    return findVisibleVideoQuizContainer(videoDoc) === null;
  };

  // Pass 1: AI solver
  try {
    const aiRes = await solveQuizFn([extracted.question], 'chaoxing');
    const aiLabels = aiRes.answers[0]?.selectedLabels ?? [];
    if (aiLabels.length > 0) {
      logger.info('视频内弹题尝试 AI 作答', { labels: aiLabels });
      if (await applyAndSubmit(aiLabels)) {
        return 'solved';
      }
    }
  } catch (err) {
    logger.warn('视频内弹题 AI 求解失败，转入自动重试兜底', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // Pass 2: Deterministic retry fallback (Chaoxing video popups allow free retries)
  const allLabels = extracted.options.map((o) => o.label);
  const candidates =
    extracted.question.type === 'multiple_choice'
      ? buildCheckboxFallbackCombinations(allLabels, maxFallbackAttempts)
      : allLabels.map((l) => [l]);

  for (const combo of candidates) {
    if (findVisibleVideoQuizContainer(videoDoc) === null) {
      return 'solved';
    }
    if (await applyAndSubmit(combo)) {
      return 'solved';
    }
  }

  return findVisibleVideoQuizContainer(videoDoc) === null ? 'solved' : 'unsolvable';
}
