import type {
  AdapterTaskResult,
  ILogger,
  SelectorKey,
  VideoHandleOptions,
  VideoProgressInfo,
} from '@/types/contracts';
import { gaussianDelay, humanClick, sleep } from '@/utils/humanize';
import { getSelectorOverride, recordSelectorHit } from '@/utils/selectorStore';

export async function waitForCondition<T>(
  check: () => T | null | undefined | Promise<T | null | undefined>,
  timeoutMs = 5000,
  intervalMs = 350,
): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    const res = await check();
    if (res !== null && res !== undefined && res !== false) {
      return res;
    }
    await sleep(intervalMs);
  }
  return null;
}

export interface FrameDocEntry {
  doc: Document;
  framePath: number[];
}

export interface QueryHit {
  element: Element;
  doc: Document;
  framePath: number[];
  fromHotPatch: boolean;
}

export function getSameOriginDocuments(
  rootDoc: Document = document,
  maxDepth = 5,
): FrameDocEntry[] {
  const results: FrameDocEntry[] = [];

  const walk = (doc: Document, framePath: number[], depth: number): void => {
    results.push({ doc, framePath });
    if (depth >= maxDepth) return;

    const frames = Array.from(doc.querySelectorAll('iframe, frame'));
    for (let i = 0; i < frames.length; i++) {
      const frame = frames[i] as HTMLIFrameElement;
      try {
        const childDoc = frame.contentDocument;
        if (childDoc) {
          walk(childDoc, [...framePath, i], depth + 1);
        }
      } catch {
        // Ignore cross-origin iframe SecurityError
      }
    }
  };

  walk(rootDoc, [], 0);
  return results;
}

export function getDocumentByFramePath(
  framePath: number[],
  rootDoc: Document = document,
): Document | null {
  let current: Document = rootDoc;
  for (const index of framePath) {
    const frames = current.querySelectorAll('iframe, frame');
    const frame = frames[index] as HTMLIFrameElement | undefined;
    if (!frame) return null;
    try {
      const childDoc = frame.contentDocument;
      if (!childDoc) return null;
      current = childDoc;
    } catch {
      return null;
    }
  }
  return current;
}

export function isElementVisible(el: Element): boolean {
  const win = el.ownerDocument?.defaultView ?? window;
  if (typeof win.getComputedStyle === 'function') {
    const style = win.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    if (Number.parseFloat(style.opacity || '1') <= 0.02) return false;
  }
  if (typeof el.getBoundingClientRect === 'function') {
    const rect = el.getBoundingClientRect();
    // In JSDOM/headless test environments rect may be 0x0 unless mocked; check explicit hidden attrs too
    if (rect.width === 0 && rect.height === 0) {
      // Only treat 0x0 as invisible in real browser layouts where documentElement has layout
      const docEl = el.ownerDocument?.documentElement;
      if (docEl && docEl.clientWidth > 0) {
        return false;
      }
    } else if (rect.width < 2 || rect.height < 2) {
      return false;
    }
  }
  return true;
}

export function normalizeText(raw: string | null | undefined): string {
  return (raw ?? '').replace(/\s+/g, ' ').trim();
}

export async function queryWithHotPatch(
  key: SelectorKey,
  fallbackSelectors: string[],
  options: {
    rootDoc?: Document;
    visibleOnly?: boolean;
    maxDepth?: number;
  } = {},
): Promise<QueryHit | null> {
  const { rootDoc = document, visibleOnly = true, maxDepth = 5 } = options;
  const docs = getSameOriginDocuments(rootDoc, maxDepth);

  // 1. 优先读取动态热修复选择器缓存
  const override = await getSelectorOverride(key);
  if (override?.selector) {
    if (override.framePath && override.framePath.length > 0) {
      const targetDoc = getDocumentByFramePath(override.framePath, rootDoc);
      if (targetDoc) {
        const hit = targetDoc.querySelector(override.selector);
        if (hit && (!visibleOnly || isElementVisible(hit))) {
          void recordSelectorHit(key);
          return {
            element: hit,
            doc: targetDoc,
            framePath: override.framePath,
            fromHotPatch: true,
          };
        }
      }
    }

    for (const entry of docs) {
      try {
        const hit = entry.doc.querySelector(override.selector);
        if (hit && (!visibleOnly || isElementVisible(hit))) {
          void recordSelectorHit(key);
          return {
            element: hit,
            doc: entry.doc,
            framePath: entry.framePath,
            fromHotPatch: true,
          };
        }
      } catch {
        // Ignore invalid selector from hot-patch
      }
    }
  }

  // 2. 依次尝试内置默认选择器
  for (const selector of fallbackSelectors) {
    for (const entry of docs) {
      try {
        const candidates = Array.from(entry.doc.querySelectorAll(selector));
        for (const el of candidates) {
          if (!visibleOnly || isElementVisible(el)) {
            return {
              element: el,
              doc: entry.doc,
              framePath: entry.framePath,
              fromHotPatch: false,
            };
          }
        }
      } catch {
        // Ignore malformed selector
      }
    }
  }

  return null;
}

export function findVisibleElementByText(
  docs: FrameDocEntry[],
  selector: string,
  textPatterns: RegExp[],
): QueryHit | null {
  for (const entry of docs) {
    const candidates = Array.from(entry.doc.querySelectorAll(selector));
    for (const el of candidates) {
      if (!isElementVisible(el)) continue;
      const text = normalizeText(el.textContent);
      const aria = normalizeText(el.getAttribute('aria-label'));
      if (textPatterns.some((re) => re.test(text) || re.test(aria))) {
        return {
          element: el,
          doc: entry.doc,
          framePath: entry.framePath,
          fromHotPatch: false,
        };
      }
    }
  }
  return null;
}

/**
 * 检测学习通等平台常见的加密字体乱码（例如 .font-cxsecret 或 Unicode PUA 字符区）
 */
export function detectEncryptedFont(el: Element): boolean {
  if (
    el.classList.contains('font-cxsecret') ||
    el.querySelector('.font-cxsecret, [class*="cxsecret"]') !== null
  ) {
    return true;
  }
  const text = el.textContent ?? '';
  return /[\uE000-\uF8FF]/.test(text);
}

/**
 * 仅在检测到原生 Video.js 倍速菜单项真实可用时点击切换；否则严格保持 1x 安全倍速
 */
export async function applySafeNativePlaybackRate(
  doc: Document,
  targetRate: number,
  logger?: ILogger,
): Promise<number> {
  const clamped = Math.max(1, Math.min(4, targetRate));
  if (clamped <= 1.01) return 1;

  const rateBtn = doc.querySelector('button.vjs-playback-rate');
  if (!rateBtn || !isElementVisible(rateBtn)) {
    return 1;
  }

  const menuRoot = rateBtn.parentElement ?? doc;
  const menuItems = Array.from(
    menuRoot.querySelectorAll('ul.vjs-menu-content li.vjs-menu-item[role="menuitemradio"]'),
  );
  if (menuItems.length === 0) {
    logger?.debug('未检测到可用的原生倍速菜单项，保持 1x 安全倍速');
    return 1;
  }

  let bestItem: { el: Element; rate: number } | null = null;
  for (const item of menuItems) {
    const match = /(\d+(?:\.\d+)?)\s*x/i.exec(normalizeText(item.textContent));
    if (!match?.[1]) continue;
    const rate = Number.parseFloat(match[1]);
    if (Number.isNaN(rate) || rate < 1 || rate > clamped) continue;
    if (clamped > 2) {
      if (!bestItem || rate > bestItem.rate) {
        bestItem = { el: item, rate };
      }
      continue;
    }
    if (Math.abs(rate - clamped) < 0.05) {
      bestItem = { el: item, rate };
      break;
    }
    if ((!bestItem || rate > bestItem.rate) && rate <= clamped && rate > 1) {
      bestItem = { el: item, rate };
    }
  }

  if (!bestItem) return 1;

  try {
    await humanClick(rateBtn, { scrollIntoView: false, preDelayMeanMs: 100 });
    await gaussianDelay(180, 40, 80, 320);
    await humanClick(bestItem.el, { scrollIntoView: false, preDelayMeanMs: 120 });
    logger?.info('已通过原生倍速控件设置安全倍速', { rate: bestItem.rate });
    return bestItem.rate;
  } catch {
    return 1;
  }
}

function buildVideoProgressInfo(video: HTMLVideoElement): {
  ratio: number;
  info: VideoProgressInfo;
} {
  const durationSec =
    Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
  const currentTimeSec = Number.isFinite(video.currentTime) ? Math.max(0, video.currentTime) : 0;
  const ratio = durationSec > 0 ? Math.min(1, currentTimeSec / durationSec) : 0;
  return {
    ratio,
    info: {
      currentTimeSec,
      durationSec,
      percent: Math.round(ratio * 100),
      playbackRate: Number.isFinite(video.playbackRate) && video.playbackRate > 0 ? video.playbackRate : 1,
      paused: Boolean(video.paused),
    },
  };
}

async function tryStartVideo(
  video: HTMLVideoElement,
  videoDoc: Document,
  playTrigger?: Element | null,
): Promise<void> {
  if (!video.muted) {
    video.muted = true;
  }
  await video.play().catch(() => undefined);

  if (!video.paused) return;

  const candidates: Element[] = [];
  if (playTrigger) candidates.push(playTrigger);
  const vjsPlay = videoDoc.querySelector('button.vjs-big-play-button, button.vjs-play-control.vjs-paused');
  if (vjsPlay && vjsPlay !== playTrigger) candidates.push(vjsPlay);

  for (const btn of candidates) {
    if (!video.paused) break;
    if (isElementVisible(btn)) {
      await humanClick(btn, { scrollIntoView: true, preDelayMeanMs: 120 }).catch(() => undefined);
      if (video.paused && typeof (btn as HTMLElement).click === 'function') {
        (btn as HTMLElement).click();
      }
      await video.play().catch(() => undefined);
    }
  }
}

export async function driveVideoPlayback(params: {
  video: HTMLVideoElement;
  videoDoc: Document;
  playTrigger?: Element | null;
  muteTrigger?: Element | null;
  options: VideoHandleOptions;
  isAlreadyCompleted: () => boolean;
  onTick?: () => Promise<void | 'continue' | 'handled_popup' | 'skip'>;
  logger?: ILogger;
  forceMaxPlaybackRate?: boolean;
}): Promise<AdapterTaskResult> {
  const {
    video,
    videoDoc,
    playTrigger,
    muteTrigger,
    options,
    isAlreadyCompleted,
    onTick,
    logger,
    forceMaxPlaybackRate,
  } = params;

  if (isAlreadyCompleted()) {
    const { info } = buildVideoProgressInfo(video);
    options.onHeartbeat?.(1, { ...info, percent: 100 });
    return { success: true, message: '视频任务点已完成' };
  }

  // 默认静音以确保自动播放不被浏览器策略拦截
  if (!video.muted) {
    if (muteTrigger && isElementVisible(muteTrigger)) {
      await humanClick(muteTrigger, { scrollIntoView: false, preDelayMeanMs: 90 });
    }
    video.muted = true;
  }

  await tryStartVideo(video, videoDoc, playTrigger);

  let enforcedRate = 1;
  if (forceMaxPlaybackRate) {
    const nativeMax = await applySafeNativePlaybackRate(videoDoc, 4, logger);
    enforcedRate = Math.max(nativeMax, 2);
    if (video.playbackRate < enforcedRate) {
      try {
        video.playbackRate = enforcedRate;
      } catch {
        // Ignore if player rejects rate override
      }
    }
  } else if (options.allowSafePlaybackRate && options.preferredPlaybackRate > 1) {
    enforcedRate = await applySafeNativePlaybackRate(videoDoc, options.preferredPlaybackRate, logger);
  }

  const initial = buildVideoProgressInfo(video);
  options.onHeartbeat?.(initial.ratio, initial.info);

  let lastProgressTime = video.currentTime;
  let lastAdvanceAt = Date.now();
  const STALL_TIMEOUT_MS = 45000;

  while (!options.signal?.aborted) {
    if (onTick) {
      const tickSignal = await onTick();
      if (tickSignal === 'skip') {
        return {
          success: true,
          message: '视频内弹题无法自动通过，已自动跳过该视频',
          data: { skipped: true },
        };
      }
      if (tickSignal === 'handled_popup') {
        lastAdvanceAt = Date.now();
        const { ratio: resumedRatio, info: resumedInfo } = buildVideoProgressInfo(video);
        options.onHeartbeat?.(resumedRatio, resumedInfo);
        await tryStartVideo(video, videoDoc, playTrigger);
      }
    }

    if (forceMaxPlaybackRate && video.playbackRate < enforcedRate) {
      try {
        video.playbackRate = enforcedRate;
      } catch {
        // Ignore if player rejects rate override
      }
    }

    if (isAlreadyCompleted()) {
      const { info } = buildVideoProgressInfo(video);
      options.onHeartbeat?.(1, { ...info, percent: 100 });
      return { success: true, message: '视频任务点已完成' };
    }

    const { ratio, info } = buildVideoProgressInfo(video);
    options.onHeartbeat?.(ratio, info);

    if (video.ended || (info.durationSec > 0 && info.currentTimeSec >= info.durationSec - 0.8)) {
      options.onHeartbeat?.(1, { ...info, percent: 100 });
      return { success: true, message: '视频播放结束' };
    }

    if (Math.abs(info.currentTimeSec - lastProgressTime) > 0.2) {
      lastProgressTime = info.currentTimeSec;
      lastAdvanceAt = Date.now();
    } else if (Date.now() - lastAdvanceAt > STALL_TIMEOUT_MS) {
      return {
        success: false,
        needsSelfHealing: true,
        message: '视频播放进度停滞超过 45 秒，需触发双模态自愈',
      };
    }

    if (video.paused && !video.ended) {
      await tryStartVideo(video, videoDoc, playTrigger);
    }

    await sleep(1500);
  }

  return { success: false, message: '视频任务被外部中止' };
}
