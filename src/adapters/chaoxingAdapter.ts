import {
  detectEncryptedFont,
  driveVideoPlayback,
  findVisibleElementByText,
  getSameOriginDocuments,
  isElementVisible,
  normalizeText,
  queryWithHotPatch,
  waitForCondition,
  type FrameDocEntry,
} from '@/adapters/baseAdapter';
import { handleChaoxingVideoQuiz } from '@/adapters/chaoxingVideoQuiz';
import type {
  AdapterTaskResult,
  CourseNode,
  ILearningAdapter,
  QuizAnswer,
  QuizOption,
  QuizQuestion,
  QuizQuestionType,
  TaskType,
  VideoHandleOptions,
} from '@/types/contracts';
import { gaussianDelay, humanClick, humanType, sleep } from '@/utils/humanize';
import { createLogger } from '@/utils/logger';
import { isChaoxingStudyUrl } from '@/utils/platformUrls';
import { removeSelectorOverride } from '@/utils/selectorStore';
import { decryptChaoxingFontForDoc, decryptElementTextWithMap } from '@/utils/cxFontDecryptor';

export { isChaoxingStudyUrl };

const logger = createLogger('ChaoxingAdapter', { platform: 'chaoxing' });

const OPTION_SELECTOR_CASCADE = [
  '.stem_answer .answerBg',
  '.stem_answer .answer_p',
  '.Zy_ulTop li',
  'ul.qtDetail li',
  'label.clearfix',
] as const;

export interface ExtractedChaoxingOption {
  element: Element;
  label: string;
  text: string;
}

/**
 * 按优先级级联提取选项，避免父元素 (.answerBg) 与子元素 (.answer_p) 同时命中导致选项翻倍错位
 */
export function extractChaoxingOptionsFromContainer(
  container: Element,
  readElementText: (el: Element) => string = (el) => el.textContent ?? '',
): ExtractedChaoxingOption[] {
  let optionNodes: Element[] = [];
  for (const selector of OPTION_SELECTOR_CASCADE) {
    const found = Array.from(container.querySelectorAll(selector));
    if (found.length > 0) {
      optionNodes = found;
      break;
    }
  }

  return optionNodes
    .map((optEl, optIdx) => {
      const badge = normalizeText(
        optEl.querySelector('span.num_option, span.num_option_dx')?.textContent,
      ).toUpperCase();
      const dataAttr = (optEl.getAttribute('data') ?? '').trim().toUpperCase();
      const fullText = normalizeText(readElementText(optEl));
      const answerPEl = optEl.matches('.answer_p') ? null : optEl.querySelector('.answer_p');
      const rawOptionBody = normalizeText(
        answerPEl ? readElementText(answerPEl) : fullText,
      );

      if (!rawOptionBody && !fullText) return null;

      let label = String.fromCharCode(65 + optIdx);
      if (/^[A-Z]$/.test(badge)) {
        label = badge;
      } else if (/^[A-Z]$/.test(dataAttr)) {
        label = dataAttr;
      } else {
        const prefixMatch = /^([A-Z])(?:[\s.、:：)]|$)/.exec(fullText.toUpperCase());
        if (prefixMatch?.[1]) {
          label = prefixMatch[1];
        }
      }

      const strippedBody = rawOptionBody.replace(/^[A-Z][\s.、:：)]+\s*/i, '').trim();
      const cleanBody = strippedBody || rawOptionBody;
      return {
        element: optEl,
        label,
        text: `${label}. ${cleanBody}`,
      };
    })
    .filter((item): item is ExtractedChaoxingOption => item !== null);
}

function getDeduplicatedQuestionContainers(doc: Document): Element[] {
  const raw = Array.from(doc.querySelectorAll('.questionLi, .TiMu, .singleQuesId'));
  return raw.filter((el) => {
    const parentMatch = el.parentElement?.closest('.questionLi, .TiMu, .singleQuesId');
    return !parentMatch;
  });
}

function inferTaskTypeFromLabel(label: string): TaskType {
  if (/视频|微课|录播/.test(label)) return 'VIDEO';
  if (/测验|作业|考试|习题|测试/.test(label)) return 'QUIZ';
  if (/阅读|文档|课件|PPT|PDF/i.test(label)) return 'READING';
  return 'UNKNOWN';
}

/**
 * 纯函数：评估单个 .ans-attach-ct 任务点容器的完成状态。
 */
export function evaluateAttachmentElement(
  attachmentEl: Element,
): 'completed' | 'unfinished' | 'unknown' {
  if (attachmentEl.classList?.contains('ans-job-finished')) {
    return 'completed';
  }
  const jobIcon = attachmentEl.querySelector('.ans-job-icon');
  if (!jobIcon) return 'unknown';

  const aria = jobIcon.getAttribute?.('aria-label') ?? '';
  if (aria.includes('已完成')) return 'completed';
  if (aria.includes('未完成')) return 'unfinished';
  // 存在任务点图标且容器未标记 .ans-job-finished，即视为未完成
  return 'unfinished';
}

/**
 * 纯函数：综合评估学习通当前帧及子帧中的任务点完成徽章状态。
 * 注意：不可把裸 .ans-job-icon-clear 当作已完成，因为未完成节点也可能携带该类名。
 */
export function evaluateChaoxingBadgeElements(
  docs: Document[],
): 'completed' | 'unfinished' | 'unknown' {
  for (const doc of docs) {
    const unfinishedByLabel = doc.querySelector('.ans-job-icon[aria-label*="未完成"]');
    if (unfinishedByLabel) return 'unfinished';

    const unfinishedContainer = doc.querySelector(
      '.ans-attach-ct:not(.ans-job-finished) .ans-job-icon:not([aria-label*="已完成"])',
    );
    if (unfinishedContainer) return 'unfinished';

    const genericBadge = doc.querySelector('.ans-job-icon:not([aria-label*="已完成"])');
    if (genericBadge && !genericBadge.closest?.('.ans-attach-ct.ans-job-finished')) {
      return 'unfinished';
    }
  }

  for (const doc of docs) {
    const finished = doc.querySelector(
      '.ans-attach-ct.ans-job-finished, .ans-job-icon[aria-label*="已完成"]',
    );
    if (finished) return 'completed';
  }

  return 'unknown';
}

function getOwningAttachmentContainer(doc: Document): Element | null {
  let currentDoc: Document | null = doc;
  for (let hop = 0; hop < 4 && currentDoc; hop++) {
    try {
      const frameEl: Element | null = currentDoc.defaultView?.frameElement ?? null;
      if (!frameEl) break;
      const att = frameEl.closest?.('.ans-attach-ct');
      if (att) return att;
      currentDoc = frameEl.ownerDocument ?? null;
    } catch {
      return null;
    }
  }
  return null;
}

function isSubmitElementVisible(docs: FrameDocEntry[]): ReturnType<typeof findVisibleElementByText> {
  return findVisibleElementByText(
    docs,
    'a[onclick*="btnBlueSubmit"], a.jb_btn[onclick*="submit"], .subBtn a.jb_btn, a.Btn_blue_1, a, button',
    [/^提交$/, /^提交作业$/, /^交卷$/],
  );
}

function hasSubmittedScoreIndicator(docs: FrameDocEntry[]): boolean {
  for (const entry of docs) {
    const scoreEl = entry.doc.querySelector('.mark_score, .scoreBox, .totalScore, .py_Title');
    if (scoreEl && isElementVisible(scoreEl)) return true;
    const bodyText = entry.doc.body?.textContent ?? '';
    if (/最终成绩|我的成绩|已完成测验|已提交/.test(bodyText)) {
      return true;
    }
  }
  return false;
}

function getScopedBadgeDocs(targetDoc?: Document): Document[] {
  const allDocs = getSameOriginDocuments(document, 4).map((d) => d.doc);
  if (!targetDoc) return allDocs;
  // 若提供了目标子文档（如视频帧），优先包含它及顶层/卡片帧
  return Array.from(new Set([targetDoc, ...allDocs]));
}

export interface ChaoxingVideoSlot {
  index: number;
  video: HTMLVideoElement | null;
  videoDoc: Document | null;
  attachmentEl: Element | null;
  iframeEl: HTMLIFrameElement | null;
  framePath: number[];
}

const VIDEO_ELEMENT_SELECTOR = 'video#video_html5_api, video.vjs-tech, #video video, video';
const VIDEO_IFRAME_SELECTOR =
  'iframe.ans-insertvideo-online, iframe[src*="/ananas/modules/video"], iframe[module="insertvideo"]';

function findVideoInDocument(doc: Document): HTMLVideoElement | null {
  return doc.querySelector(VIDEO_ELEMENT_SELECTOR) as HTMLVideoElement | null;
}

function isVideoAttachment(att: Element): boolean {
  if (att.querySelector(VIDEO_IFRAME_SELECTOR) !== null) return true;
  if (findVideoInDocument(att as unknown as Document) !== null) return true;
  const iframes = Array.from(att.querySelectorAll('iframe'));
  for (const frame of iframes) {
    try {
      const childDoc = (frame as HTMLIFrameElement).contentDocument;
      if (childDoc && findVideoInDocument(childDoc) !== null) {
        return true;
      }
    } catch {
      // Cross-origin frame
    }
  }
  return false;
}

/**
 * 按 DOM 从上到下的确定性顺序收集当前学习页中所有视频槽位（支持同页双视频/多视频及延迟加载 iframe）
 */
export function collectChaoxingVideoSlots(rootDoc: Document = document): ChaoxingVideoSlot[] {
  const docs = getSameOriginDocuments(rootDoc, 5);
  const slots: ChaoxingVideoSlot[] = [];
  const seenAttachments = new Set<Element>();
  const seenVideos = new Set<HTMLVideoElement>();
  const slotByAttachment = new Map<Element, ChaoxingVideoSlot>();

  for (const entry of docs) {
    const attachments = Array.from(entry.doc.querySelectorAll('.ans-attach-ct'));
    for (const att of attachments) {
      if (seenAttachments.has(att) || !isVideoAttachment(att)) continue;
      seenAttachments.add(att);

      const iframeEl = (att.querySelector(VIDEO_IFRAME_SELECTOR) ??
        att.querySelector('iframe')) as HTMLIFrameElement | null;
      let videoDoc: Document | null = null;
      let video: HTMLVideoElement | null = null;
      let framePath = entry.framePath;

      if (iframeEl) {
        try {
          const childDoc = iframeEl.contentDocument ?? null;
          if (childDoc) {
            videoDoc = childDoc;
            const allFrames = Array.from(entry.doc.querySelectorAll('iframe, frame'));
            const frameIdx = allFrames.indexOf(iframeEl);
            if (frameIdx >= 0) {
              framePath = [...entry.framePath, frameIdx];
            }
            const directChildVideo = findVideoInDocument(childDoc);
            if (directChildVideo) {
              video = directChildVideo;
            } else {
              const nestedDocs = getSameOriginDocuments(childDoc, 2);
              for (const nd of nestedDocs) {
                const nv = findVideoInDocument(nd.doc);
                if (nv) {
                  video = nv;
                  videoDoc = nd.doc;
                  framePath = [...framePath, ...nd.framePath];
                  break;
                }
              }
            }
          }
        } catch {
          // Cross-origin or unloaded iframe
        }
      } else {
        video = att.querySelector(VIDEO_ELEMENT_SELECTOR) as HTMLVideoElement | null;
        if (video) {
          videoDoc = entry.doc;
        }
      }

      if (video) {
        seenVideos.add(video);
      }

      const slot: ChaoxingVideoSlot = {
        index: slots.length,
        video,
        videoDoc,
        attachmentEl: att,
        iframeEl,
        framePath,
      };
      slots.push(slot);
      slotByAttachment.set(att, slot);
    }
  }

  for (const entry of docs) {
    const videos = Array.from(entry.doc.querySelectorAll('video')) as HTMLVideoElement[];
    for (const v of videos) {
      if (seenVideos.has(v)) continue;
      if (!isElementVisible(v)) continue;
      seenVideos.add(v);

      const owningAtt = getOwningAttachmentContainer(entry.doc);
      if (owningAtt && slotByAttachment.has(owningAtt)) {
        const existing = slotByAttachment.get(owningAtt)!;
        if (!existing.video) {
          existing.video = v;
          existing.videoDoc = entry.doc;
          existing.framePath = entry.framePath;
        }
        continue;
      }

      slots.push({
        index: slots.length,
        video: v,
        videoDoc: entry.doc,
        attachmentEl: owningAtt,
        iframeEl: null,
        framePath: entry.framePath,
      });
    }
  }

  return slots;
}

/**
 * 隔离评估单个视频槽位的完成状态，严禁多视频节点下相邻视频的已完成徽章互相污染
 */
export function evaluateVideoSlotCompletion(
  slot: ChaoxingVideoSlot,
  options: {
    totalSlots: number;
    completedVideos?: WeakSet<HTMLVideoElement>;
    skippedVideos?: WeakSet<HTMLVideoElement>;
  },
): 'completed' | 'unfinished' | 'unknown' {
  if (
    slot.video &&
    (options.completedVideos?.has(slot.video) || options.skippedVideos?.has(slot.video))
  ) {
    return 'completed';
  }

  if (slot.attachmentEl) {
    const attState = evaluateAttachmentElement(slot.attachmentEl);
    if (attState === 'completed' || attState === 'unfinished') {
      return attState;
    }
  }

  if (slot.videoDoc) {
    const localBadge = evaluateChaoxingBadgeElements([slot.videoDoc]);
    if (localBadge === 'completed' || localBadge === 'unfinished') {
      return localBadge;
    }
  }

  if (
    slot.video &&
    Number.isFinite(slot.video.duration) &&
    slot.video.duration > 0 &&
    slot.video.ended
  ) {
    return 'completed';
  }

  return 'unknown';
}

export class ChaoxingAdapter implements ILearningAdapter {
  readonly platform = 'chaoxing' as const;
  private completedVideoElements = new WeakSet<HTMLVideoElement>();
  private skippedVideoElements = new WeakSet<HTMLVideoElement>();

  matches(url: string): boolean {
    try {
      const hostname = new URL(url).hostname.toLowerCase();
      return hostname === 'chaoxing.com' || hostname.endsWith('.chaoxing.com');
    } catch {
      return /chaoxing\.com/i.test(url);
    }
  }

  isAutoStartPage(url: string): boolean {
    return isChaoxingStudyUrl(url);
  }

  async dismissPopups(): Promise<boolean> {
    let dismissedAny = false;

    const hotHit = await queryWithHotPatch('chaoxing.popupCloseButton', []);
    if (hotHit) {
      await humanClick(hotHit.element, { scrollIntoView: false, preDelayMeanMs: 90 });
      dismissedAny = true;
    }

    const docs = getSameOriginDocuments(document, 5);
    const directSelectors = [
      'a.bluebtn02.marleft10.keepLearning',
      'a.writeNote_vid_blue',
      '#toastok',
      '#hintOk',
      '#popok',
      '#popCloseFocus',
      '#popCloseFocusImg',
      '#popHeadFocus',
      '#popHeadFocusImg',
      '.vjs-modal-dialog:not(.vjs-hidden) .vjs-close-button',
    ];

    for (const sel of directSelectors) {
      for (const entry of docs) {
        const el = entry.doc.querySelector(sel);
        if (el && isElementVisible(el)) {
          await humanClick(el, { scrollIntoView: false, preDelayMeanMs: 80 });
          await gaussianDelay(160, 40, 80, 300);
          dismissedAny = true;
        }
      }
    }

    const textHit = findVisibleElementByText(docs, 'a.jb_btn, a.bluebtn02, button', [
      /^继续学习$/,
      /^知道了$/,
      /^确定$/,
    ]);
    if (textHit) {
      await humanClick(textHit.element, { scrollIntoView: false, preDelayMeanMs: 90 });
      dismissedAny = true;
    }

    return dismissedAny;
  }

  private hasLoadingIframes(rootDoc: Document = document): boolean {
    const inspectDoc = (doc: Document, depth: number): boolean => {
      if (depth >= 4) return false;
      const frames = Array.from(doc.querySelectorAll('iframe'));
      for (const frame of frames) {
        const isVideoFrame = Boolean(frame.matches?.(VIDEO_IFRAME_SELECTOR));
        if (!isElementVisible(frame) && !isVideoFrame) continue;
        const src = (frame.getAttribute('src') ?? '').trim();
        try {
          const childDoc = frame.contentDocument;
          if (!childDoc) {
            if (src && src !== 'about:blank') return true;
            continue;
          }
          if (childDoc.readyState !== 'complete') return true;
          if (
            src &&
            src !== 'about:blank' &&
            (childDoc.body?.innerHTML?.trim().length ?? 0) === 0
          ) {
            return true;
          }
          if (inspectDoc(childDoc, depth + 1)) return true;
        } catch {
          // Cross-origin frame
        }
      }
      return false;
    };
    return inspectDoc(rootDoc, 0);
  }

  private async waitForStudyFrameReady(
    options: {
      timeoutMs?: number;
      previousIframeDoc?: Document | null;
      previousChapterTitle?: string;
    } = {},
  ): Promise<boolean> {
    const timeoutMs = options.timeoutMs ?? 15000;
    const startAt = Date.now();

    if (options.previousIframeDoc || options.previousChapterTitle) {
      await waitForCondition(
        () => {
          const curFrameDoc =
            (document.querySelector('iframe#iframe') as HTMLIFrameElement | null)?.contentDocument ??
            null;
          const curTitle = normalizeText(document.querySelector('.prev_title_pos')?.textContent);
          const frameSwapped =
            Boolean(options.previousIframeDoc) && curFrameDoc !== options.previousIframeDoc;
          const titleChanged =
            Boolean(options.previousChapterTitle) &&
            Boolean(curTitle) &&
            curTitle !== options.previousChapterTitle;
          return frameSwapped || titleChanged ? true : null;
        },
        Math.min(timeoutMs, 4500),
        250,
      );
    }

    const remainingMs = Math.max(1500, timeoutMs - (Date.now() - startAt));
    let framesCompleteSince: number | null = null;

    const ready = await waitForCondition(
      () => {
        if (this.hasLoadingIframes(document)) {
          framesCompleteSince = null;
          return null;
        }

        const loadingMask = document.querySelector('.ans-loading, #loading, .loading-mask');
        if (loadingMask && isElementVisible(loadingMask)) {
          framesCompleteSince = null;
          return null;
        }

        const docs = getSameOriginDocuments(document, 5);
        for (const entry of docs) {
          if (
            entry.doc.querySelector(
              'video#video_html5_api, video.vjs-tech, video, .questionLi, .TiMu, .singleQuesId, form[id*="work"], .ZyBottom, .mark_score, .scoreBox, audio#auditionAudio, .documentImg, .ans-attach-online',
            )
          ) {
            return true;
          }
        }

        if (framesCompleteSince === null) {
          framesCompleteSince = Date.now();
        }
        if (Date.now() - framesCompleteSince >= 1500) {
          for (const entry of docs) {
            if (entry.doc.querySelector('.ans-job-icon')) {
              return true;
            }
          }
        }

        return null;
      },
      remainingMs,
      350,
    );

    return ready === true;
  }

  async scanNodes(): Promise<CourseNode[]> {
    const nodes: CourseNode[] = [];
    const docs = getSameOriginDocuments(document, 3);
    const topDoc = docs[0]?.doc ?? document;

    // 1. 扫描当前章节卡片标签（如 #dct1 "1视频", #dct2 "2章节测验"）
    const cardTabs = Array.from(topDoc.querySelectorAll('li[id^="dct"]'));
    const currentChapterTitle = normalizeText(
      topDoc.querySelector('.prev_title_pos')?.textContent,
    );

    if (cardTabs.length > 0) {
      cardTabs.forEach((tab, idx) => {
        const label = normalizeText(tab.textContent);
        const isActive = tab.classList.contains('active');
        nodes.push({
          id: tab.id || `cx_tab_${idx}`,
          title: currentChapterTitle ? `${currentChapterTitle} · ${label}` : label,
          platform: 'chaoxing',
          taskType: inferTaskTypeFromLabel(label),
          status: isActive ? 'in_progress' : 'pending',
          selectorHint: tab.id ? `#${tab.id}` : undefined,
          nodeIndex: idx,
        });
      });
    }

    // 2. 扫描左侧目录树（#content1.chapter 与 input.jobUnfinishCount）
    const hotNodeHit = await queryWithHotPatch(
      'chaoxing.chapterNode',
      ['#content1 .posCatalog_select', '#content1 .cells', '#content1 li'],
      { visibleOnly: false },
    );
    const catalogRoot = hotNodeHit
      ? hotNodeHit.doc.querySelector('#content1') ?? hotNodeHit.doc
      : topDoc.querySelector('#content1.chapter');

    if (catalogRoot) {
      const catalogItems = Array.from(
        catalogRoot.querySelectorAll('.posCatalog_select, .ncells, [id^="cur"]'),
      );
      catalogItems.forEach((item, idx) => {
        const nameEl = item.querySelector('.posCatalog_name, a, span[title]');
        const title = normalizeText(
          nameEl?.getAttribute('title') || nameEl?.textContent || item.textContent,
        );
        if (!title) return;

        const unfinishInput = item.querySelector('input.jobUnfinishCount') as HTMLInputElement | null;
        const unfinishCount = unfinishInput ? Number.parseInt(unfinishInput.value, 10) : NaN;
        const isActive =
          item.classList.contains('posCatalog_active') ||
          item.classList.contains('currents') ||
          item.querySelector('.posCatalog_active, .currents') !== null;

        let status: CourseNode['status'] = 'pending';
        if (isActive) status = 'in_progress';
        else if (!Number.isNaN(unfinishCount) && unfinishCount === 0) status = 'completed';

        nodes.push({
          id: item.getAttribute('id') || `cx_chapter_${idx}`,
          title,
          platform: 'chaoxing',
          taskType: inferTaskTypeFromLabel(title),
          status,
          chapterIndex: idx,
        });
      });
    }

    return nodes;
  }

  async enterNextNode(_currentNode?: CourseNode): Promise<CourseNode | null> {
    await this.dismissPopups();

    // 1. 先检查当前章节内是否还有下一个卡片任务（#dct1 -> #dct2）
    const cardTabs = Array.from(document.querySelectorAll('li[id^="dct"]')).filter(
      isElementVisible,
    );
    const activeTabIdx = cardTabs.findIndex((tab) => tab.classList.contains('active'));
    if (activeTabIdx >= 0 && activeTabIdx + 1 < cardTabs.length) {
      const prevIframeDoc =
        (document.querySelector('iframe#iframe') as HTMLIFrameElement | null)?.contentDocument ??
        null;
      const nextTab = cardTabs[activeTabIdx + 1]!;
      const tabTitle = normalizeText(nextTab.textContent);
      logger.info('切换到同章节下一个卡片任务', { tabId: nextTab.id, title: tabTitle });
      await humanClick(nextTab);
      await sleep(500);
      await this.waitForStudyFrameReady({
        timeoutMs: 15000,
        previousIframeDoc: prevIframeDoc,
      });
      await this.dismissPopups();
      return {
        id: nextTab.id || `cx_tab_${activeTabIdx + 1}`,
        title: tabTitle,
        platform: 'chaoxing',
        taskType: inferTaskTypeFromLabel(tabTitle),
        status: 'in_progress',
        nodeIndex: activeTabIdx + 1,
      };
    }

    // 2. 点击「下一节」按钮
    const prevChapterTitle = normalizeText(
      document.querySelector('.prev_title_pos')?.textContent,
    );
    const prevIframeDoc =
      (document.querySelector('iframe#iframe') as HTMLIFrameElement | null)?.contentDocument ??
      null;

    const nextBtnHit = await queryWithHotPatch('chaoxing.nextButton', [
      '#prevNextFocusNext',
      'a.bluebtn02.prebutton.nextChapter',
      'a.nextChapter',
    ]);
    const fallbackNext =
      nextBtnHit ??
      findVisibleElementByText(
        getSameOriginDocuments(document, 2),
        'a, button, div[role="button"]',
        [/^下一节$/],
      );

    if (!fallbackNext) {
      logger.info('未找到学习通下一节按钮，可能已到达课程末尾');
      return null;
    }

    await humanClick(fallbackNext.element);
    await sleep(900);

    // 3. 若弹出 #jobFinishTipFocus（「当前章节还有任务点未完成，是否去完成？」），点击弹窗内「下一节」确认跳过
    const tipModal = document.querySelector('#jobFinishTipFocus');
    if (tipModal && isElementVisible(tipModal)) {
      const modalNext = findVisibleElementByText(
        [{ doc: document, framePath: [] }],
        'a.jb_btn, a.bluebtn02, button',
        [/^下一节$/],
      );
      if (modalNext) {
        logger.info('检测到未完成任务提示弹窗，确认进入下一节');
        await humanClick(modalNext.element);
        await sleep(1000);
      }
    }

    await this.waitForStudyFrameReady({
      timeoutMs: 15000,
      previousIframeDoc: prevIframeDoc,
      previousChapterTitle: prevChapterTitle,
    });
    await this.dismissPopups();

    const nextTitle =
      normalizeText(document.querySelector('.prev_title_pos')?.textContent) ||
      `下一节 (${Date.now()})`;
    if (prevChapterTitle && nextTitle === prevChapterTitle) {
      await sleep(1000);
    }

    return {
      id: `cx_node_${Date.now()}`,
      title: normalizeText(document.querySelector('.prev_title_pos')?.textContent) || nextTitle,
      platform: 'chaoxing',
      taskType: await this.detectTaskType(),
      status: 'in_progress',
    };
  }

  async detectTaskType(): Promise<TaskType> {
    const activeTab = document.querySelector('li[id^="dct"].active');
    const activeTabTask = activeTab
      ? inferTaskTypeFromLabel(normalizeText(activeTab.textContent))
      : 'UNKNOWN';

    const scanVisibleDom = () => {
      const curDocs = getSameOriginDocuments(document, 5);
      const hasVisibleVideo = curDocs.some((entry) => {
        const video = entry.doc.querySelector('video#video_html5_api, #video video, video.vjs-tech');
        return Boolean(video && isElementVisible(video));
      });
      const hasVisibleQuiz = curDocs.some((entry) => {
        const quizEl = entry.doc.querySelector(
          '.questionLi, .TiMu, .singleQuesId, form[id*="work"], .ZyBottom',
        );
        return Boolean(quizEl && isElementVisible(quizEl));
      });
      return { curDocs, hasVisibleVideo, hasVisibleQuiz };
    };

    let { hasVisibleVideo, hasVisibleQuiz } = scanVisibleDom();
    if (
      this.hasLoadingIframes(document) ||
      ((activeTabTask === 'VIDEO' || activeTabTask === 'QUIZ') && !hasVisibleVideo && !hasVisibleQuiz)
    ) {
      await this.waitForStudyFrameReady({ timeoutMs: 12000 });
      ({ hasVisibleVideo, hasVisibleQuiz } = scanVisibleDom());
    }

    const docs = getSameOriginDocuments(document, 5);

    const hasUnfinishedQuiz = (): boolean => {
      const quizDocs = this.getQuestionContainers();
      if (quizDocs.length === 0) return false;
      if (isSubmitElementVisible(quizDocs) !== null) return true;
      return quizDocs.some((entry) => {
        const att = getOwningAttachmentContainer(entry.doc);
        return att ? evaluateAttachmentElement(att) !== 'completed' : false;
      });
    };

    const hasUnfinishedVideo = async (): Promise<boolean> => {
      const slots = collectChaoxingVideoSlots(document);
      for (const slot of slots) {
        const status = evaluateVideoSlotCompletion(slot, {
          totalSlots: slots.length,
          completedVideos: this.completedVideoElements,
          skippedVideos: this.skippedVideoElements,
        });
        if (status === 'unfinished') return true;
        if (status === 'unknown') {
          if (slots.length > 1) return true;
          if (!slot.videoDoc || !(await this.isVideoTaskCompleted(slot.videoDoc, slot, slots.length))) {
            return true;
          }
        }
      }
      return false;
    };

    // 0. 同页混合卡片优先处理未完成的测验或未完成的视频
    if (hasVisibleQuiz && hasUnfinishedQuiz()) {
      return 'QUIZ';
    }
    if (await hasUnfinishedVideo()) {
      return 'VIDEO';
    }

    // 若当前卡片明确是测验且页面已出现题目容器，优先判为 QUIZ，避免卸载中的旧视频节点干扰
    if (activeTabTask === 'QUIZ' && hasVisibleQuiz) {
      return 'QUIZ';
    }

    // 1. 优先判断可见视频播放器或视频附件槽位
    if (hasVisibleVideo || collectChaoxingVideoSlots(document).length > 0) {
      return 'VIDEO';
    }

    // 2. 判断测验题容器
    if (hasVisibleQuiz) {
      return 'QUIZ';
    }

    // 3. 辅助参考当前激活卡片标签文本（如 #dct2.active -> "2章节测验"）
    if (activeTabTask !== 'UNKNOWN') return activeTabTask;

    // 4. 检测音频或文档阅读器（仅当帧完全就绪）
    if (!this.hasLoadingIframes(document)) {
      for (const entry of docs) {
        if (entry.doc.querySelector('audio#auditionAudio, .documentImg, .ans-attach-online')) {
          return 'READING';
        }
      }
    }

    return 'UNKNOWN';
  }

  async isCurrentTaskCompleted(): Promise<boolean> {
    if (this.hasLoadingIframes(document)) {
      await this.waitForStudyFrameReady({ timeoutMs: 10000 });
    }
    await sleep(350);
    const taskType = await this.detectTaskType();
    if (taskType === 'UNKNOWN') return false;

    if (taskType === 'QUIZ') {
      const quizDocs = this.getQuestionContainers();
      const frames = getSameOriginDocuments(document, 5);
      const hasSubmit = isSubmitElementVisible(frames) !== null;

      if (hasSubmit) {
        if (quizDocs.length === 0) return false;
        const allAttachmentsDone = quizDocs.every((entry) => {
          const att = getOwningAttachmentContainer(entry.doc);
          return att !== null && evaluateAttachmentElement(att) === 'completed';
        });
        return allAttachmentsDone;
      }

      if (quizDocs.length > 0) {
        const allAttachmentsDone = quizDocs.every((entry) => {
          const att = getOwningAttachmentContainer(entry.doc);
          return att !== null && evaluateAttachmentElement(att) === 'completed';
        });
        if (allAttachmentsDone) return true;
      }

      if (
        hasSubmittedScoreIndicator(frames) &&
        evaluateChaoxingBadgeElements(getScopedBadgeDocs()) !== 'unfinished'
      ) {
        return true;
      }
      return false;
    }

    if (taskType === 'VIDEO') {
      const slots = collectChaoxingVideoSlots(document);
      if (slots.length === 0) return false;

      for (const slot of slots) {
        const status = evaluateVideoSlotCompletion(slot, {
          totalSlots: slots.length,
          completedVideos: this.completedVideoElements,
          skippedVideos: this.skippedVideoElements,
        });
        if (status === 'unfinished') return false;
        if (status === 'unknown') {
          if (slots.length > 1) return false;
          if (!slot.videoDoc || !(await this.isVideoTaskCompleted(slot.videoDoc, slot, slots.length))) {
            return false;
          }
        }
      }
      if (slots.length <= 1 && evaluateChaoxingBadgeElements(getScopedBadgeDocs()) === 'unfinished') {
        return false;
      }
      return true;
    }

    return evaluateChaoxingBadgeElements(getScopedBadgeDocs()) === 'completed';
  }

  private async isVideoTaskCompleted(
    videoDoc: Document,
    slot?: ChaoxingVideoSlot,
    totalSlots = 1,
  ): Promise<boolean> {
    if (slot) {
      const slotStatus = evaluateVideoSlotCompletion(slot, {
        totalSlots,
        completedVideos: this.completedVideoElements,
        skippedVideos: this.skippedVideoElements,
      });
      if (slotStatus === 'completed') return true;
      if (slotStatus === 'unfinished') return false;
    }

    const owningAtt = slot?.attachmentEl ?? getOwningAttachmentContainer(videoDoc);
    if (owningAtt) {
      const attState = evaluateAttachmentElement(owningAtt);
      if (attState === 'completed') return true;
      if (attState === 'unfinished') return false;
    }

    const localBadge = evaluateChaoxingBadgeElements([videoDoc]);
    if (localBadge === 'unfinished') return false;
    if (localBadge === 'completed') return true;

    const video = slot?.video ?? videoDoc.querySelector('video');
    if (video && (this.completedVideoElements.has(video) || this.skippedVideoElements.has(video))) {
      return true;
    }

    if (totalSlots <= 1) {
      const hotBadge = await queryWithHotPatch(
        'chaoxing.taskStatusBadge',
        ['.ans-job-icon[aria-label*="已完成"]'],
        { visibleOnly: false },
      );
      if (hotBadge?.fromHotPatch) {
        const label = hotBadge.element.getAttribute('aria-label') ?? '';
        if (label.includes('已完成')) return true;
        if (label.includes('未完成')) return false;
      }

      const badgeState = evaluateChaoxingBadgeElements(getScopedBadgeDocs(videoDoc));
      if (badgeState === 'unfinished') return false;
      if (badgeState === 'completed') return true;
    }

    return Boolean(video && Number.isFinite(video.duration) && video.duration > 0 && video.ended);
  }

  private pauseOtherVideos(activeVideo: HTMLVideoElement): void {
    const docs = getSameOriginDocuments(document, 5);
    for (const entry of docs) {
      const videos = Array.from(entry.doc.querySelectorAll('video')) as HTMLVideoElement[];
      for (const v of videos) {
        if (v !== activeVideo && !v.paused) {
          try {
            v.pause();
          } catch {
            // Ignore pause failures
          }
        }
      }
    }
  }

  async handleVideo(options: VideoHandleOptions): Promise<AdapterTaskResult> {
    await this.dismissPopups();

    const fallbackVideoSelectors = [
      'video#video_html5_api',
      'video.vjs-tech',
      '#video video',
      'video',
    ];

    let earliestSlotWaitStart: number | null = null;

    const resolved = await waitForCondition<{
      hit: { element: Element; doc: Document; framePath: number[]; fromHotPatch: boolean };
      slot?: ChaoxingVideoSlot;
      totalSlots: number;
    }>(
      async () => {
        const slots = collectChaoxingVideoSlots(document);

        if (slots.length > 0) {
          const unfinishedSlots = slots.filter(
            (slot) =>
              evaluateVideoSlotCompletion(slot, {
                totalSlots: slots.length,
                completedVideos: this.completedVideoElements,
                skippedVideos: this.skippedVideoElements,
              }) !== 'completed',
          );

          if (unfinishedSlots.length === 0) {
            const firstWithVideo = slots.find((s) => s.video !== null && s.videoDoc !== null);
            if (firstWithVideo?.video && firstWithVideo.videoDoc) {
              return {
                hit: {
                  element: firstWithVideo.video,
                  doc: firstWithVideo.videoDoc,
                  framePath: firstWithVideo.framePath,
                  fromHotPatch: false,
                },
                slot: firstWithVideo,
                totalSlots: slots.length,
              };
            }
          } else {
            const earliestUnfinished = unfinishedSlots[0]!;
            if (earliestUnfinished.video && earliestUnfinished.videoDoc) {
              return {
                hit: {
                  element: earliestUnfinished.video,
                  doc: earliestUnfinished.videoDoc,
                  framePath: earliestUnfinished.framePath,
                  fromHotPatch: false,
                },
                slot: earliestUnfinished,
                totalSlots: slots.length,
              };
            }

            // 最早的未完成视频槽位尚未挂载 <video>（常见于懒加载或慢网），滚动到可视区域并等待，严禁跳播第二个视频
            if (earliestSlotWaitStart === null) {
              earliestSlotWaitStart = Date.now();
            }
            const scrollTarget = earliestUnfinished.attachmentEl ?? earliestUnfinished.iframeEl;
            try {
              scrollTarget?.scrollIntoView({ behavior: 'auto', block: 'center' });
            } catch {
              // Ignore scroll errors
            }

            if (Date.now() - earliestSlotWaitStart < 8000) {
              return null;
            }

            const mountedUnfinished = unfinishedSlots.find(
              (s) => s.video !== null && s.videoDoc !== null,
            );
            if (mountedUnfinished?.video && mountedUnfinished.videoDoc) {
              return {
                hit: {
                  element: mountedUnfinished.video,
                  doc: mountedUnfinished.videoDoc,
                  framePath: mountedUnfinished.framePath,
                  fromHotPatch: false,
                },
                slot: mountedUnfinished,
                totalSlots: slots.length,
              };
            }
            return null;
          }
        }

        const hit = await queryWithHotPatch('chaoxing.videoPlayer', fallbackVideoSelectors);
        if (!hit) return null;
        // 若热修复缓存被污染为非 <video> 元素（如 #dct1 > div.prev_white），立即清除并回退
        if (hit.element.tagName.toUpperCase() !== 'VIDEO') {
          if (hit.fromHotPatch) {
            logger.warn('检测到非法的 videoPlayer 热修复缓存，已自动清除', {
              tagName: hit.element.tagName,
            });
            await removeSelectorOverride('chaoxing.videoPlayer');
            const retryHit = await queryWithHotPatch('chaoxing.videoPlayer', fallbackVideoSelectors);
            return retryHit ? { hit: retryHit, totalSlots: slots.length } : null;
          }
          return null;
        }
        return { hit, totalSlots: slots.length };
      },
      15000,
      400,
    );

    if (!resolved) {
      return {
        success: false,
        needsSelfHealing: true,
        failedSelectorKey: 'chaoxing.videoPlayer',
        message: '未找到学习通视频播放器节点',
      };
    }

    const videoHit = resolved.hit;
    const chosenSlot = resolved.slot;
    const totalSlots = resolved.totalSlots;

    const video = videoHit.element as HTMLVideoElement;
    const videoDoc = videoHit.doc;
    const effectiveTotalSlots = Math.max(totalSlots, 1);

    const alreadyDone = await this.isVideoTaskCompleted(
      videoDoc,
      chosenSlot ?? undefined,
      effectiveTotalSlots,
    );
    if (alreadyDone) {
      this.completedVideoElements.add(video);
      options.onHeartbeat?.(1, {
        currentTimeSec: video.duration || 0,
        durationSec: video.duration || 0,
        percent: 100,
        playbackRate: video.playbackRate || 1,
        paused: false,
      });
      return { success: true, message: '学习通视频任务点已完成，跳过播放' };
    }

    this.pauseOtherVideos(video);
    try {
      (chosenSlot?.attachmentEl ?? video).scrollIntoView({ behavior: 'auto', block: 'center' });
    } catch {
      // Ignore scroll errors
    }

    logger.info(
      `开始播放学习通视频 (${(chosenSlot?.index ?? 0) + 1}/${effectiveTotalSlots})`,
      {
        slotIndex: chosenSlot?.index ?? 0,
        totalSlots: effectiveTotalSlots,
      },
    );

    const playHit = await queryWithHotPatch(
      'chaoxing.videoPlayButton',
      ['button.vjs-big-play-button', 'button.vjs-play-control'],
      { rootDoc: videoDoc },
    );
    const muteTrigger = videoDoc.querySelector('button.vjs-mute-control');

    let cachedCompleted = false;
    const playResult = await driveVideoPlayback({
      video,
      videoDoc,
      playTrigger: playHit?.element,
      muteTrigger,
      options,
      isAlreadyCompleted: () => cachedCompleted,
      onTick: async () => {
        const quizStatus = await handleChaoxingVideoQuiz(videoDoc);
        if (quizStatus === 'solved') {
          logger.info('已自动完成学习通视频内弹题并恢复播放');
          return 'handled_popup';
        }
        if (quizStatus === 'unsolvable') {
          logger.warn('学习通视频内弹题无法自动通过，自动跳过当前视频节点');
          this.skippedVideoElements.add(video);
          return 'skip';
        }
        await this.dismissPopups();
        cachedCompleted = await this.isVideoTaskCompleted(
          videoDoc,
          chosenSlot ?? undefined,
          effectiveTotalSlots,
        );
        return 'continue';
      },
      logger,
    });

    if (playResult.success) {
      if (playResult.data?.skipped === true) {
        this.skippedVideoElements.add(video);
      } else {
        this.completedVideoElements.add(video);
      }
    }

    return playResult;
  }

  private getQuestionContainers(): FrameDocEntry[] {
    return getSameOriginDocuments(document, 5).filter(
      (entry) => getDeduplicatedQuestionContainers(entry.doc).length > 0,
    );
  }

  async extractQuiz(): Promise<QuizQuestion[]> {
    const docsWithQuiz =
      (await waitForCondition(
        () => {
          const found = this.getQuestionContainers();
          if (found.length === 0) return null;
          const allReady = found.every(
            (entry) =>
              entry.doc.readyState === 'complete' ||
              getDeduplicatedQuestionContainers(entry.doc).length > 0,
          );
          return allReady ? found : null;
        },
        15000,
        350,
      )) ?? [];

    if (docsWithQuiz.length > 0) {
      const firstContainers = getDeduplicatedQuestionContainers(docsWithQuiz[0]!.doc);
      try {
        firstContainers[0]?.scrollIntoView({ behavior: 'auto', block: 'start' });
      } catch {
        // Ignore scroll errors
      }

      // 等待加密字体与题目内图片加载完成，避免弱网环境下截图空白或字体尚未渲染
      for (const entry of docsWithQuiz) {
        if (entry.doc.fonts?.ready) {
          await Promise.race([entry.doc.fonts.ready.catch(() => undefined), sleep(3000)]);
        }
        const pendingImgs = Array.from(entry.doc.querySelectorAll('img')).filter(
          (img) => isElementVisible(img) && !img.complete,
        );
        if (pendingImgs.length > 0) {
          await waitForCondition(
            () => (pendingImgs.every((img) => img.complete) ? true : null),
            3000,
            200,
          );
        }
      }
      await sleep(200);
    }

    const questions: QuizQuestion[] = [];

    for (const entry of docsWithQuiz) {
      const containers = getDeduplicatedQuestionContainers(entry.doc);
      const anyEncrypted = containers.some((c) => detectEncryptedFont(c));
      let fullyDecrypted = false;
      let decryptedCharMap: Map<string, string> | null = null;

      if (anyEncrypted) {
        const decryptRes = await decryptChaoxingFontForDoc(entry.doc, containers);
        fullyDecrypted =
          decryptRes.ok && decryptRes.mappedCount > 0 && decryptRes.lowConfidenceCount === 0;
        if (fullyDecrypted) {
          decryptedCharMap = decryptRes.charMap;
          logger.info('已本地解密学习通加密字体，切换为高速纯文本通道', {
            mappedCount: decryptRes.mappedCount,
            minMargin: decryptRes.minMargin,
            elapsedMs: decryptRes.elapsedMs,
          });
        } else {
          logger.info('学习通加密字体未能完全本地解密，自动回退视觉模型识图', {
            mappedCount: decryptRes.mappedCount,
            lowConfidenceCount: decryptRes.lowConfidenceCount,
            minMargin: decryptRes.minMargin,
            reason: decryptRes.reason,
          });
        }
      }

      const readText = (el: Element): string =>
        fullyDecrypted && decryptedCharMap
          ? decryptElementTextWithMap(el, decryptedCharMap)
          : (el.textContent ?? '');

      containers.forEach((container, idx) => {
        const stemEl =
          container.querySelector('.mark_name, .Zy_TItle .clearfix, .Zy_TItle, .qtContent') ??
          container;
        const stem = normalizeText(readText(stemEl));
        if (!stem) return;

        const hasEncryptedFontSuspect = fullyDecrypted ? false : detectEncryptedFont(container);

        const extractedOpts = extractChaoxingOptionsFromContainer(container, readText);
        const options: QuizOption[] = extractedOpts.map((o) => ({
          label: o.label,
          text: o.text,
        }));

        const typeText = normalizeText(
          container.querySelector('.colorShallow, .newZy_TItle, .questionType')?.textContent ?? stem,
        );
        const blankInputs = container.querySelectorAll(
          'input[type="text"], textarea, iframe[id^="ueditor_"]',
        );

        let type: QuizQuestionType = 'single_choice';
        if (
          /多选/.test(typeText) ||
          container.querySelector('input[type="checkbox"], span.num_option_dx') !== null
        ) {
          type = 'multiple_choice';
        } else if (
          /判断/.test(typeText) ||
          (options.length === 2 && /对|错|正确|错误/.test(options.map((o) => o.text).join('')))
        ) {
          type = 'true_false';
        } else if (/填空/.test(typeText) || (options.length === 0 && blankInputs.length > 0)) {
          type = /简答|论述/.test(typeText) ? 'short_answer' : 'fill_blank';
        } else if (options.length === 0) {
          type = 'unknown';
        }

        const qId =
          container.getAttribute('data') || container.id || `cx_q_${questions.length + 1}`;
        questions.push({
          id: qId,
          index: idx + 1,
          type,
          stem,
          options,
          blankCount: blankInputs.length > 0 ? blankInputs.length : undefined,
          hasEncryptedFontSuspect,
        });
      });
    }

    logger.info('已提取学习通测验题目', {
      questionCount: questions.length,
      encryptedCount: questions.filter((q) => q.hasEncryptedFontSuspect).length,
      optionCounts: questions.map((q) => q.options.length),
    });

    return questions;
  }

  private isOptionAlreadySelected(optEl: Element): boolean {
    const marker = optEl.querySelector('span.num_option, span.num_option_dx');
    if (
      marker &&
      (marker.classList.contains('check_answer') || marker.classList.contains('check_answer_dx'))
    ) {
      return true;
    }
    const input = optEl.querySelector('input') as HTMLInputElement | null;
    return Boolean(input?.checked);
  }

  async fillQuiz(
    answers: QuizAnswer[],
    options: { dryRun: boolean },
  ): Promise<AdapterTaskResult> {
    const docsWithQuiz = this.getQuestionContainers();
    if (docsWithQuiz.length === 0) {
      return {
        success: false,
        needsSelfHealing: true,
        message: '未定位到学习通测验题目容器',
      };
    }

    const answerMap = new Map(answers.map((a) => [a.questionId, a]));
    let filledCount = 0;

    for (const entry of docsWithQuiz) {
      const containers = getDeduplicatedQuestionContainers(entry.doc);

      for (let i = 0; i < containers.length; i++) {
        const container = containers[i]!;
        const qId = container.getAttribute('data') || container.id || `cx_q_${i + 1}`;
        const ans = answerMap.get(qId) ?? answers[i];
        if (!ans) continue;

        if (ans.selectedLabels && ans.selectedLabels.length > 0) {
          const extractedOpts = extractChaoxingOptionsFromContainer(container);
          const labelsToClick =
            ans.type === 'single_choice' || ans.type === 'true_false'
              ? ans.selectedLabels.slice(0, 1)
              : ans.selectedLabels;

          for (const label of labelsToClick) {
            const upper = label.trim().toUpperCase();
            const targetOpt = extractedOpts.find((opt) => opt.label === upper)?.element;
            if (targetOpt) {
              if (!this.isOptionAlreadySelected(targetOpt)) {
                const clickTarget =
                  targetOpt.querySelector('span.num_option, span.num_option_dx, input, a') ??
                  targetOpt;
                await humanClick(clickTarget);
                await sleep(120);
                // 若模拟鼠标序列未触发学习通内联 onclick/jQuery 绑定，使用原生 click 兜底
                if (!this.isOptionAlreadySelected(targetOpt)) {
                  (clickTarget as HTMLElement).click?.();
                  if (!this.isOptionAlreadySelected(targetOpt)) {
                    (targetOpt as HTMLElement).click?.();
                  }
                }
              }
              filledCount++;
            }
          }
        }

        if (ans.textAnswers && ans.textAnswers.length > 0) {
          const textInputs = Array.from(
            container.querySelectorAll('input[type="text"], textarea:not([style*="display: none"])'),
          ) as Array<HTMLInputElement | HTMLTextAreaElement>;

          for (let bIdx = 0; bIdx < ans.textAnswers.length; bIdx++) {
            const textVal = ans.textAnswers[bIdx] ?? '';
            const inputEl = textInputs[bIdx];
            if (inputEl) {
              await humanType(inputEl, textVal);
              filledCount++;
              continue;
            }
            const ueditorFrames = Array.from(container.querySelectorAll('iframe[id^="ueditor_"]'));
            const frame = ueditorFrames[bIdx] as HTMLIFrameElement | undefined;
            const body = frame?.contentDocument?.body;
            if (body) {
              await humanType(body, textVal);
              filledCount++;
            }
          }
        }
      }
    }

    if (filledCount === 0) {
      return {
        success: false,
        needsSelfHealing: false,
        message: '未能匹配并填写任何题目答案（页面可能尚未加载完成），准备重试',
      };
    }

    if (options.dryRun) {
      return {
        success: true,
        message: `调试模式已开启：已完成 ${filledCount} 处填写，未点击提交`,
      };
    }

    const submitHit =
      (await queryWithHotPatch('chaoxing.quizSubmitButton', [
        'a[onclick*="btnBlueSubmit"]',
        'a.jb_btn[onclick*="submit"]',
        '.subBtn a.jb_btn',
        'a.Btn_blue_1',
        'button.submit-btn',
      ])) ??
      findVisibleElementByText(docsWithQuiz, 'a, button', [/^提交$/, /^提交作业$/, /^交卷$/]);

    if (!submitHit) {
      return {
        success: false,
        needsSelfHealing: true,
        failedSelectorKey: 'chaoxing.quizSubmitButton',
        message: '答案已填写，但未找到学习通提交按钮',
      };
    }

    await humanClick(submitHit.element);
    await sleep(500);

    // 确认弹窗可能在当前帧或父帧弹出，慢网下最多等待 5 秒并兜底一次原生 click
    const findConfirm = (): ReturnType<typeof findVisibleElementByText> =>
      findVisibleElementByText(
        getSameOriginDocuments(document, 5),
        'a[onclick*="submitWork"], #submitTest a.jb_btn, #popok, a.jb_btn, button',
        [/^确定$/, /^确认$/, /^确认提交$/],
      );

    let nativeRetried = false;
    const confirmStartAt = Date.now();
    const confirmHit = await waitForCondition(
      () => {
        const hit = findConfirm();
        if (hit) return hit;
        if (!nativeRetried && Date.now() - confirmStartAt >= 1200) {
          nativeRetried = true;
          (submitHit.element as HTMLElement).click?.();
        }
        return null;
      },
      5000,
      350,
    );

    if (confirmHit) {
      await humanClick(confirmHit.element);
      await sleep(800);
    }

    // 验证测验提交已在服务端生效（提交按钮消失 / 出现成绩页 / 所属任务点变为已完成）
    const verified = await waitForCondition(
      () => {
        const frames = getSameOriginDocuments(document, 5);
        if (hasSubmittedScoreIndicator(frames)) return true;

        const owningDone = docsWithQuiz.some((entry) => {
          const att = getOwningAttachmentContainer(entry.doc);
          return att !== null && evaluateAttachmentElement(att) === 'completed';
        });
        if (owningDone) return true;

        if (evaluateChaoxingBadgeElements(getScopedBadgeDocs()) === 'completed') {
          return true;
        }

        if (
          (!submitHit.element.isConnected || !isElementVisible(submitHit.element)) &&
          isSubmitElementVisible(frames) === null
        ) {
          return true;
        }
        return null;
      },
      10000,
      400,
    );

    if (!verified) {
      return {
        success: false,
        needsSelfHealing: false,
        message: '提交测验后未检测到完成状态（可能网络延迟或有未作答题目），准备重试',
      };
    }

    return {
      success: true,
      message: `已完成学习通测验作答并提交（填写 ${filledCount} 处）`,
    };
  }

  async hasRemainingTasksOnCurrentPage(): Promise<boolean> {
    const slots = collectChaoxingVideoSlots(document);
    for (const slot of slots) {
      const status = evaluateVideoSlotCompletion(slot, {
        totalSlots: slots.length,
        completedVideos: this.completedVideoElements,
        skippedVideos: this.skippedVideoElements,
      });
      if (status === 'unfinished') return true;
      if (status === 'unknown') {
        if (slots.length > 1) return true;
        if (!slot.videoDoc || !(await this.isVideoTaskCompleted(slot.videoDoc, slot, slots.length))) {
          return true;
        }
      }
    }

    const quizDocs = this.getQuestionContainers();
    if (quizDocs.length > 0 && isSubmitElementVisible(quizDocs) !== null) {
      const hasUnfinishedQuiz = quizDocs.some((entry) => {
        const att = getOwningAttachmentContainer(entry.doc);
        return !att || evaluateAttachmentElement(att) !== 'completed';
      });
      if (hasUnfinishedQuiz) return true;
    }

    return false;
  }
}
