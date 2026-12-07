import { captureVisibleTab, requestLlm } from '@/content/runtimeRpc';
import type {
  ChatContentPart,
  ChatMessage,
  FsmState,
  HealingAction,
  HealingActionType,
  HealingHotPatch,
  HealingOutcome,
  PlatformId,
  SelectorKey,
} from '@/types/contracts';
import {
  clearDistilledAnchors,
  distillDom,
  resolveElementByXczId,
} from '@/utils/domDistiller';
import { humanClick, humanScroll, humanType, sleep } from '@/utils/humanize';
import { createLogger } from '@/utils/logger';
import { setSelectorOverride } from '@/utils/selectorStore';

const logger = createLogger('SelfHealing');

const VALID_ACTIONS = new Set<HealingActionType>([
  'click',
  'input',
  'scroll',
  'refresh',
  'skip',
]);

export function extractJsonBlock(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(trimmed);
  const candidate = fenced?.[1]?.trim() ?? trimmed;

  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return candidate.slice(firstBrace, lastBrace + 1);
  }
  const firstBracket = candidate.indexOf('[');
  const lastBracket = candidate.lastIndexOf(']');
  if (firstBracket >= 0 && lastBracket > firstBracket) {
    return candidate.slice(firstBracket, lastBracket + 1);
  }
  return candidate;
}

export function parseHealingAction(rawContent: string): HealingAction | null {
  try {
    const jsonStr = extractJsonBlock(rawContent);
    const parsed = JSON.parse(jsonStr) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }

    const action = parsed.action;
    if (typeof action !== 'string' || !VALID_ACTIONS.has(action as HealingActionType)) {
      return null;
    }

    const typedAction = action as HealingActionType;
    const xczId =
      typeof parsed.xczId === 'number' && Number.isInteger(parsed.xczId) && parsed.xczId > 0
        ? parsed.xczId
        : undefined;

    if (typedAction === 'click' && xczId === undefined) {
      return null;
    }
    if (typedAction === 'input' && (xczId === undefined || typeof parsed.text !== 'string')) {
      return null;
    }

    let hotPatch: HealingHotPatch | undefined;
    if (parsed.hotPatch && typeof parsed.hotPatch === 'object' && !Array.isArray(parsed.hotPatch)) {
      const hp = parsed.hotPatch as Record<string, unknown>;
      if (
        typeof hp.selectorKey === 'string' &&
        hp.selectorKey.trim() &&
        typeof hp.newSelector === 'string' &&
        hp.newSelector.trim()
      ) {
        const framePath = Array.isArray(hp.framePath)
          ? hp.framePath.filter((n): n is number => typeof n === 'number' && Number.isInteger(n))
          : undefined;
        hotPatch = {
          selectorKey: hp.selectorKey.trim(),
          newSelector: hp.newSelector.trim(),
          framePath,
        };
      }
    }

    const scrollDeltaY =
      typedAction === 'scroll'
        ? typeof parsed.scrollDeltaY === 'number' && Number.isFinite(parsed.scrollDeltaY)
          ? parsed.scrollDeltaY
          : 400
        : undefined;

    return {
      action: typedAction,
      xczId,
      text: typeof parsed.text === 'string' ? parsed.text : undefined,
      scrollDeltaY,
      reason:
        typeof parsed.reason === 'string' && parsed.reason.trim()
          ? parsed.reason.trim()
          : 'LLM self-healing action',
      hotPatch,
    };
  } catch {
    return null;
  }
}

function validateSelectorInDoc(doc: Document, selector: string): boolean {
  try {
    return doc.querySelector(selector) !== null;
  } catch {
    return false;
  }
}

export interface DualModalHealingParams {
  platform: PlatformId;
  fsmState: FsmState;
  failedStep: string;
  errorMessage: string;
  expectedSelectorKey?: SelectorKey;
  attempt: number;
}

export async function executeDualModalHealing(
  params: DualModalHealingParams,
): Promise<HealingOutcome> {
  try {
    const distilled = distillDom({ maxDepth: 5, maxChars: 15000 });
    const shot = await captureVisibleTab('jpeg', 55);

    const systemPrompt = [
      '你是浏览器学习自动化系统的双模态异常自愈引擎。',
      '你将收到失败上下文、当前页面截图（若有）以及带有 [xczId] 锚点的精简 DOM 骨架。',
      '你必须且只能输出严格合法的 JSON 对象，不允许包含任何额外解释文字。',
      '可用动作 schema：',
      '{',
      '  "action": "click" | "input" | "scroll" | "refresh" | "skip",',
      '  "xczId": number (仅 click/input 必填，对应 DOM 骨架中的 [N]),',
      '  "text": string (仅 input 必填),',
      '  "scrollDeltaY": number (仅 scroll 可选，默认 400),',
      '  "reason": string (简短中文原因，不超过20字),',
      '  "hotPatch": { "selectorKey": string, "newSelector": string, "framePath": number[] } (可选：若识别出因页面改版失效的新 CSS 选择器)',
      '}',
      '原则：优先关闭阻挡弹窗或点击正确的播放/下一节/提交按钮；若页面卡死可选择 refresh；若当前节点确实无法处理则选 skip。',
    ].join('\n');

    const userText = [
      `平台: ${params.platform}`,
      `FSM 状态: ${params.fsmState}`,
      `失败步骤: ${params.failedStep}`,
      `错误信息: ${params.errorMessage}`,
      params.expectedSelectorKey ? `期望热修复 SelectorKey: ${params.expectedSelectorKey}` : '',
      `自愈重试次数: ${params.attempt}`,
      '',
      '=== 精简 DOM 骨架 ===',
      distilled.skeleton,
    ]
      .filter(Boolean)
      .join('\n');

    const userContent: string | ChatContentPart[] =
      shot.ok && shot.dataUrl
        ? [
            { type: 'text', text: userText },
            { type: 'image_url', image_url: { url: shot.dataUrl, detail: 'high' } },
          ]
        : userText;

    const messages: ChatMessage[] = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userContent },
    ];

    logger.info('发起双模态自愈诊断请求', {
      platform: params.platform,
      failedStep: params.failedStep,
      attempt: params.attempt,
      hasScreenshot: Boolean(shot.ok && shot.dataUrl),
      domElements: distilled.totalElements,
    });

    const llmRes = await requestLlm({
      route: 'vision',
      messages,
      temperature: 0.1,
      maxTokens: 1536,
      jsonMode: true,
      disableThinking: true,
    });

    if (!llmRes.ok) {
      return {
        recovered: false,
        degradedToTextOnly: llmRes.degradedToText || !shot.ok,
        error: llmRes.error ?? '自愈大模型调用失败',
      };
    }

    const action = parseHealingAction(llmRes.content);
    if (!action) {
      return {
        recovered: false,
        degradedToTextOnly: llmRes.degradedToText || !shot.ok,
        error: `无法解析自愈 JSON 指令: ${llmRes.content.slice(0, 160)}`,
      };
    }

    logger.info('收到自愈决策指令', {
      action: action.action,
      xczId: action.xczId,
      reason: action.reason,
      degradedToText: llmRes.degradedToText,
    });

    let hotPatchedKey: SelectorKey | undefined;
    let resolvedFramePath: number[] | undefined;
    let resolvedDoc: Document = document;

    if (action.action === 'click' || action.action === 'input') {
      const target = resolveElementByXczId(action.xczId!);
      if (!target) {
        return {
          recovered: false,
          actionTaken: action,
          degradedToTextOnly: llmRes.degradedToText || !shot.ok,
          error: `未能定位锚点元素 data-xcz-id="${action.xczId}"`,
        };
      }

      resolvedFramePath = target.framePath;
      resolvedDoc = target.doc;

      if (action.action === 'click') {
        await humanClick(target.element);
      } else {
        await humanType(target.element as HTMLElement, action.text ?? '');
      }

      // 热修复选择器持久化：优先采用模型给出的 hotPatch，否则基于成功交互的元素生成稳定选择器
      const patchKey = action.hotPatch?.selectorKey ?? params.expectedSelectorKey;
      const distilledMeta = distilled.elements.find((e) => e.xczId === action.xczId);
      const candidateSelector =
        action.hotPatch?.newSelector ?? distilledMeta?.suggestedSelector;

      const isPoisonedVideoPatch =
        patchKey?.endsWith('.videoPlayer') && target.element.tagName.toUpperCase() !== 'VIDEO';

      if (
        patchKey &&
        candidateSelector &&
        !isPoisonedVideoPatch &&
        validateSelectorInDoc(resolvedDoc, candidateSelector)
      ) {
        await setSelectorOverride({
          key: patchKey,
          platform: params.platform,
          selector: candidateSelector,
          framePath: action.hotPatch?.framePath ?? resolvedFramePath,
          reason: action.reason,
        });
        hotPatchedKey = patchKey;
        logger.info('已写入动态选择器热修复缓存', {
          key: patchKey,
          selector: candidateSelector,
          framePath: resolvedFramePath,
        });
      }
    } else if (action.action === 'scroll') {
      await humanScroll(window, action.scrollDeltaY ?? 400);
    } else if (action.action === 'refresh') {
      await sleep(300);
      window.location.reload();
    } else if (action.action === 'skip') {
      return {
        recovered: true,
        actionTaken: action,
        degradedToTextOnly: llmRes.degradedToText || !shot.ok,
      };
    }

    await sleep(600);
    return {
      recovered: true,
      actionTaken: action,
      degradedToTextOnly: llmRes.degradedToText || !shot.ok,
      hotPatchedKey,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    logger.error('双模态自愈执行异常', { error: errMsg });
    return {
      recovered: false,
      degradedToTextOnly: true,
      error: errMsg,
    };
  } finally {
    if (typeof document !== 'undefined') {
      clearDistilledAnchors();
    }
  }
}
