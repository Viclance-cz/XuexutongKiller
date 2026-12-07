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

const logger = createLogger('UnipusAdapter', { platform: 'unipus' });

function inferUnipusTaskTypeFromTitle(title: string): TaskType {
  if (
    /^(?:Discussion|Group discussion|Role-play|Speaking|Read aloud|Retell|Learning objectives|Wrapping up|Reading|Listening skills)\b|讨论|口语|朗读/i.test(
      title,
    )
  ) {
    return 'READING';
  }
  if (/Unit test|Quiz|Check|Test|Exercise|News report|Conversation|Passage|测验|练习/i.test(title)) {
    return 'QUIZ';
  }
  if (/Viewing|Watching|Video|Course preview|视听|视频/i.test(title)) {
    return 'VIDEO';
  }
  return 'UNKNOWN';
}

export function isUnipusDiscussionText(text: string): boolean {
  return /全部评论|暂无任何评论|我来评论/.test(text);
}

export function isUnipusStudyUrl(url: string): boolean {
  let hostname = '';
  let pathname = url;
  let hash = '';
  try {
    const parsed = new URL(url);
    hostname = parsed.hostname.toLowerCase();
    pathname = parsed.pathname.toLowerCase();
    hash = parsed.hash.toLowerCase();
  } catch {
    const lower = url.toLowerCase();
    pathname = lower;
    hash = lower;
  }

  if (
    hostname === 'sso.unipus.cn' ||
    hostname === 'ucloud.unipus.cn' ||
    /\/sso\/|\/cas-auth\/|\/login\b|\/portal\/|\/app\/cmgt\/|\/home\b/i.test(pathname)
  ) {
    return false;
  }

  if (hostname === 'ucontent.unipus.cn' || hostname.endsWith('.unipus.cn')) {
    return (
      /\/_pc_default\/|\/_explorationpc_default\/|\/pc\.html/i.test(pathname) ||
      /#\/course|\/courseware\//i.test(hash)
    );
  }

  return false;
}

const UNIPUS_QUIZ_CONTROL_SELECTOR = [
  '.question-wrap .ant-radio-wrapper',
  '.question-wrap .ant-checkbox-wrapper',
  '.question-abs-question .ant-radio-wrapper',
  '.question-abs-question .ant-checkbox-wrapper',
  '.question-item .ant-radio-wrapper',
  '.question-item .ant-checkbox-wrapper',
  '.question-input-box input',
  '.question-wrap input.ant-input',
  '.question-wrap textarea.ant-input',
  '.question-abs-question input',
  '.question-abs-question textarea',
  '.question-item input',
  '.question-item textarea',
  'textarea[placeholder*="请输入答案"]',
  'input[placeholder*="请输入答案"]',
  '[class*="option-item"]',
  '[class*="choice-item"]',
  '[class*="optionItem"]',
  'label.option-item',
].join(', ');

const UNIPUS_OPTION_SELECTOR = [
  '.ant-radio-wrapper',
  '.ant-checkbox-wrapper',
  'label.option-item',
  '[class*="option-item"]',
  '[class*="choice-item"]',
  '[class*="optionItem"]',
].join(', ');

function isCommentControl(el: Element): boolean {
  const placeholder = el.getAttribute('placeholder') ?? '';
  if (/评论|说点什么/.test(placeholder)) return true;
  return Boolean(el.closest?.('[class*="comment"], [class*="discuss"]'));
}

function getVisibleQuizControls(docs: FrameDocEntry[]): Element[] {
  const controls: Element[] = [];
  for (const entry of docs) {
    const raw = Array.from(entry.doc.querySelectorAll(UNIPUS_QUIZ_CONTROL_SELECTOR));
    for (const el of raw) {
      if (!isElementVisible(el) || isCommentControl(el)) continue;
      controls.push(el);
    }

    // 兜底识别无常规类名的手写单选题选项行（以独立 A/B/C/D 开头）
    if (controls.length === 0) {
      const textareas = Array.from(entry.doc.querySelectorAll('textarea')).filter(
        (ta) => isElementVisible(ta) && !isCommentControl(ta),
      );
      controls.push(...textareas);

      const radioInputs = Array.from(
        entry.doc.querySelectorAll('input[type="radio"], input[type="checkbox"]'),
      ).filter((inp) => isElementVisible(inp) && !isCommentControl(inp));
      controls.push(...radioInputs);
    }
  }
  return controls;
}

function findFallbackOptionContainers(doc: Document): Element[] {
  const candidates = Array.from(
    doc.querySelectorAll('div, li, label, p'),
  ).filter((el) => {
    if (!isElementVisible(el) || el.closest?.('[class*="menu"], [class*="header"]')) return false;
    const text = normalizeText(el.textContent);
    if (!/^[A-F](?:[\s.、:：)]|$)/.test(text) || text.length > 260) return false;
    // 确保不是包含多个选项的大容器
    const childMatches = Array.from(el.children).filter((ch) =>
      /^[A-F](?:[\s.、:：)]|$)/.test(normalizeText(ch.textContent)),
    );
    return childMatches.length <= 1;
  });

  // 过滤掉被更内层选项包含的外层包装
  return candidates.filter(
    (el) => !candidates.some((other) => other !== el && el.contains(other)),
  );
}

function isMediaControlFilled(el: Element): boolean {
  if (el instanceof HTMLInputElement && (el.type === 'radio' || el.type === 'checkbox')) {
    return el.checked;
  }
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    return el.value.trim().length > 0;
  }
  const innerInput = el.querySelector('input') as HTMLInputElement | null;
  if (innerInput?.checked) return true;
  if (
    /checked|selected|active/i.test(el.className) ||
    el.getAttribute('aria-checked') === 'true'
  ) {
    return true;
  }
  return false;
}

export class UnipusAdapter implements ILearningAdapter {
  readonly platform = 'unipus' as const;
  private lastKnownRoute = typeof window !== 'undefined' ? window.location.href : '';
  private lastMenuIndex = -1;
  private routeChangeListeners: Array<() => void> = [];

  private readonly onRouteChange = (): void => {
    if (typeof window === 'undefined') return;
    const current = window.location.href;
    if (current !== this.lastKnownRoute) {
      this.lastKnownRoute = current;
      logger.debug('检测到 U校园 SPA 路由变更', { url: current });
      for (const cb of this.routeChangeListeners) {
        cb();
      }
    }
  };

  constructor() {
    if (typeof window !== 'undefined') {
      window.addEventListener('popstate', this.onRouteChange);
      window.addEventListener('hashchange', this.onRouteChange);
    }
  }

  matches(url: string): boolean {
    try {
      const hostname = new URL(url).hostname.toLowerCase();
      return hostname === 'unipus.cn' || hostname.endsWith('.unipus.cn');
    } catch {
      return /unipus\.cn/i.test(url);
    }
  }

  isAutoStartPage(url: string): boolean {
    return isUnipusStudyUrl(url);
  }

  dispose(): void {
    if (typeof window !== 'undefined') {
      window.removeEventListener('popstate', this.onRouteChange);
      window.removeEventListener('hashchange', this.onRouteChange);
    }
    this.routeChangeListeners = [];
  }

  async dismissPopups(): Promise<boolean> {
    let dismissed = false;
    const docs = getSameOriginDocuments(document, 3);
    const confirmRegex =
      /^(我知道了|知道了|确定|确认|继续|继续学习|进入学习|开始学习|OK|Confirm|Got it)$/i;

    for (const entry of docs) {
      const modals = Array.from(
        entry.doc.querySelectorAll(
          '[role="dialog"], .ant-modal-wrap, .ant-modal, .ant-modal-confirm, [class*="modal"], [class*="dialog"], [class*="popup"]',
        ),
      );
      for (const modal of modals) {
        if (!isElementVisible(modal)) continue;
        const buttons = Array.from(
          modal.querySelectorAll('button, a, div[role="button"], span[role="button"], .ant-modal-close'),
        );
        const primaryBtn = buttons.find((el) => {
          if (!isElementVisible(el)) return false;
          return confirmRegex.test(normalizeText(el.textContent));
        });
        const closeBtn =
          primaryBtn ??
          buttons.find((el) => isElementVisible(el) && el.classList.contains('ant-modal-close'));
        if (closeBtn) {
          await humanClick(closeBtn, { scrollIntoView: false, preDelayMeanMs: 80 });
          await gaussianDelay(180, 40, 80, 300);
          dismissed = true;
        }
      }
    }

    // 兜底：部分 U校园新版浮层不使用常规 dialog 类名，直接匹配可见的「我知道了 / 知道了」按钮
    const directKnownHit = findVisibleElementByText(
      docs,
      'button, a, div[role="button"], span[role="button"]',
      [/^(我知道了|知道了)$/],
    );
    if (directKnownHit) {
      await humanClick(directKnownHit.element, { scrollIntoView: false, preDelayMeanMs: 80 });
      await gaussianDelay(180, 40, 80, 300);
      dismissed = true;
    }

    return dismissed;
  }

  private async waitForUnipusContentReady(
    options: {
      timeoutMs?: number;
      previousHash?: string;
      previousTitle?: string;
    } = {},
  ): Promise<boolean> {
    const timeoutMs = options.timeoutMs ?? 12000;
    const startAt = Date.now();

    if (options.previousHash || options.previousTitle) {
      await waitForCondition(
        () => {
          const curHash = typeof window !== 'undefined' ? window.location.hash : '';
          const curTitle = normalizeText(
            document.querySelector('.pc-task.pc-header-task-activity')?.textContent,
          );
          const hashChanged = Boolean(options.previousHash) && curHash !== options.previousHash;
          const titleChanged =
            Boolean(options.previousTitle) &&
            Boolean(curTitle) &&
            curTitle !== options.previousTitle;
          return hashChanged || titleChanged ? true : null;
        },
        Math.min(timeoutMs, 4000),
        250,
      );
    }

    const remainingMs = Math.max(1500, timeoutMs - (Date.now() - startAt));
    const ready = await waitForCondition(
      () => {
        const blockingMask = document.querySelector('.ant-spin-spinning, .ant-skeleton');
        if (blockingMask && isElementVisible(blockingMask)) {
          return null;
        }
        const docs = getSameOriginDocuments(document, 4);
        for (const entry of docs) {
          const el = entry.doc.querySelector(
            '.question-video-player video, video, .question-wrap, .question-abs-question, .pc-header-tasks-container .pc-task, .pc-menu-node-name, textarea, audio',
          );
          if (el && isElementVisible(el)) {
            return true;
          }
        }
        return null;
      },
      remainingMs,
      300,
    );

    return ready === true;
  }

  private hasUnipusMedia(docs: FrameDocEntry[]): {
    hasVideo: boolean;
    hasUnfinishedVideo: boolean;
    hasAudio: boolean;
  } {
    let hasVideo = false;
    let hasUnfinishedVideo = false;
    let hasAudio = false;

    for (const entry of docs) {
      const videos = Array.from(
        entry.doc.querySelectorAll('.question-video-player video, video.vjs-tech, video[id$="_html5_api"], video'),
      );
      for (const v of videos) {
        if (!isElementVisible(v)) continue;
        hasVideo = true;
        const vid = v as HTMLVideoElement;
        const ended =
          vid.ended ||
          (Number.isFinite(vid.duration) && vid.duration > 0 && vid.currentTime >= vid.duration - 1);
        if (!ended) {
          hasUnfinishedVideo = true;
        }
      }

      const audioEl = entry.doc.querySelector(
        'audio, [class*="audio-player"], [class*="audioPlayer"], .audio-wrap',
      );
      if (audioEl) {
        hasAudio = true;
      } else {
        const bodyText = entry.doc.body?.textContent ?? '';
        if (/\b\d{2}:\d{2}\s*(?:\/|\s)\s*\d{2}:\d{2}\b/.test(bodyText) && !hasVideo) {
          hasAudio = true;
        }
      }
    }

    return { hasVideo, hasUnfinishedVideo, hasAudio };
  }

  private isDiscussionOrSkipPage(docs: FrameDocEntry[], activeTitle: string): boolean {
    if (
      /^(?:Discussion|Group discussion|Role-play|Speaking|Read aloud|Retell)\b|讨论|口语|朗读/i.test(
        activeTitle,
      )
    ) {
      return true;
    }

    const media = this.hasUnipusMedia(docs);
    const quizControls = getVisibleQuizControls(docs);
    const hasMcq = quizControls.some(
      (el) => !(el instanceof HTMLTextAreaElement || el.tagName === 'TEXTAREA'),
    );
    if (media.hasVideo || media.hasAudio || hasMcq) {
      return false;
    }

    for (const entry of docs) {
      const commentBox = entry.doc.querySelector(
        'textarea[placeholder*="我来评论"], textarea[placeholder*="评论"]',
      );
      if (commentBox && isElementVisible(commentBox)) {
        return true;
      }
      const bodyText = entry.doc.body?.textContent ?? '';
      if (isUnipusDiscussionText(bodyText)) {
        return true;
      }
    }

    return false;
  }

  private getActiveHeaderAndBreadcrumbTitle(): string {
    const activeHeader = normalizeText(
      document.querySelector(
        '.pc-task.pc-header-task-activity, .pc-header-tasks-container [class*="active"]',
      )?.textContent,
    );
    if (activeHeader) return activeHeader;

    const subActive = normalizeText(
      document.querySelector(
        '.pc-sub-task[class*="active"], .ant-tabs-tab-active, [role="tab"][aria-selected="true"]',
      )?.textContent,
    );
    return subActive;
  }

  private findVisibleSubTabs(): Element[] {
    const directCandidates = Array.from(
      document.querySelectorAll(
        '.pc-sub-task, .ant-tabs-tab, [role="tab"], [class*="sub-tab"], [class*="tabs-item"]',
      ),
    ).filter(
      (el) =>
        isElementVisible(el) &&
        !el.closest?.('.pc-header-tasks-container, [class*="menu"], [class*="sidebar"]') &&
        normalizeText(el.textContent).length > 0,
    );
    if (directCandidates.length >= 2) {
      return directCandidates;
    }

    // 兜底：识别内容区顶部的横向胶囊 Tab 栏（如 Discussion 1 | Discussion 2、Exercise 1..4、News report | Conversation | Passage）
    const allContainers = Array.from(document.querySelectorAll('div, ul, nav'));
    for (const box of allContainers) {
      if (
        !isElementVisible(box) ||
        box.closest?.('.pc-header-tasks-container, [class*="menu"], [class*="sidebar"]')
      ) {
        continue;
      }
      const children = Array.from(box.children).filter(
        (ch) => isElementVisible(ch) && normalizeText(ch.textContent).length > 0,
      );
      if (children.length < 2 || children.length > 15) continue;

      const looksLikeSubTabs = children.every((ch) => {
        const txt = normalizeText(ch.textContent);
        const rect = ch.getBoundingClientRect?.();
        const reasonableSize = !rect || (rect.height > 18 && rect.height < 64 && rect.width < 260);
        return (
          reasonableSize &&
          txt.length <= 40 &&
          !/^(提交|确定|取消|我知道了|发布|下一节)$/.test(txt)
        );
      });
      if (!looksLikeSubTabs) continue;

      const hasActiveChild = children.some((ch) => {
        const cls = typeof ch.className === 'string' ? ch.className : '';
        return (
          /active|selected|current|activity|checked/i.test(cls) ||
          ch.getAttribute('aria-selected') === 'true' ||
          /^(?:Exercise|Discussion|Part|News report|Conversation|Passage|Listening)\b/i.test(
            normalizeText(ch.textContent),
          )
        );
      });
      if (hasActiveChild) {
        return children;
      }
    }

    return [];
  }

  private isTabElementActive(el: Element): boolean {
    const cls = typeof el.className === 'string' ? el.className : '';
    if (
      /activity|active|selected|current|checked/i.test(cls) ||
      el.getAttribute('aria-selected') === 'true' ||
      el.getAttribute('aria-current') === 'page'
    ) {
      return true;
    }
    try {
      const win = el.ownerDocument?.defaultView ?? window;
      const style = win.getComputedStyle?.(el);
      if (style) {
        const border = style.borderColor ?? '';
        const color = style.color ?? '';
        const bg = style.backgroundColor ?? '';
        // U校园激活胶囊通常是蓝色文字+蓝色边框或高亮蓝底白字
        if (
          /rgb\(\s*0,\s*1|rgb\(\s*2[0-9],\s*1|rgb\(\s*50,\s*100,\s*250/i.test(color) ||
          /rgb\(\s*50,\s*100,\s*250|rgb\(\s*24,\s*144,\s*255/i.test(border) ||
          (/rgb\(\s*50,\s*100,\s*250|rgb\(\s*24,\s*144,\s*255/i.test(bg) &&
            /rgb\(\s*255,\s*255,\s*255/i.test(color))
        ) {
          return true;
        }
      }
    } catch {
      // Ignore computedStyle errors
    }
    return false;
  }

  async scanNodes(): Promise<CourseNode[]> {
    const nodes: CourseNode[] = [];

    // 1. 顶部活动任务栏 (.pc-header-tasks-container .pc-task)
    const headerTasks = Array.from(
      document.querySelectorAll('.pc-header-tasks-container .pc-task'),
    );
    headerTasks.forEach((taskEl, idx) => {
      const title = normalizeText(taskEl.textContent);
      if (!title) return;
      const isActive = taskEl.classList.contains('pc-header-task-activity');
      nodes.push({
        id: `unipus_header_${idx}`,
        title,
        platform: 'unipus',
        taskType: inferUnipusTaskTypeFromTitle(title),
        status: isActive ? 'in_progress' : 'pending',
        nodeIndex: idx,
      });
    });

    // 2. 侧边课程节点树 (span.pc-menu-node-name，支持热修复覆盖)
    const menuHit = await queryWithHotPatch(
      'unipus.nodeListItem',
      ['span.pc-menu-node-name', '.pc-menu-node-name'],
      { visibleOnly: false },
    );
    const menuDoc = menuHit?.doc ?? document;
    const menuNodes = Array.from(menuDoc.querySelectorAll('span.pc-menu-node-name, .pc-menu-node-name'));

    const activeHeaderTitle = this.getActiveHeaderAndBreadcrumbTitle();

    menuNodes.forEach((nodeEl, idx) => {
      const title = normalizeText(nodeEl.textContent);
      if (!title) return;
      const parentLi = nodeEl.closest('li, .pc-menu-node, [class*="active"]');
      const isActive =
        Boolean(parentLi && /active|selected|current/i.test(parentLi.className)) ||
        (activeHeaderTitle.length > 0 && title === activeHeaderTitle);

      nodes.push({
        id: `unipus_menu_${idx}`,
        title,
        platform: 'unipus',
        taskType: inferUnipusTaskTypeFromTitle(title),
        status: isActive ? 'in_progress' : 'pending',
        chapterIndex: idx,
      });
    });

    return nodes;
  }

  async enterNextNode(_currentNode?: CourseNode): Promise<CourseNode | null> {
    await this.dismissPopups();
    const prevHash = typeof window !== 'undefined' ? window.location.hash : '';
    const prevTitle = this.getActiveHeaderAndBreadcrumbTitle();

    // 1. 最优先：二级胶囊子标签（如 Discussion 1 -> Discussion 2 -> Listening skills / Exercise 1..4 / News report -> Conversation -> Passage）
    const subTabs = this.findVisibleSubTabs();
    if (subTabs.length >= 2) {
      const activeSubIdx = subTabs.findIndex((el) => this.isTabElementActive(el));
      if (activeSubIdx >= 0 && activeSubIdx + 1 < subTabs.length) {
        const nextSub = subTabs[activeSubIdx + 1]!;
        const subTitle = normalizeText(nextSub.textContent);
        logger.info('切换 U校园二级子任务 Tab', { title: subTitle });
        await humanClick(nextSub);
        await sleep(600);
        await this.dismissPopups();
        await this.waitForUnipusContentReady({
          timeoutMs: 12000,
          previousHash: prevHash,
          previousTitle: subTitle !== prevTitle ? prevTitle : undefined,
        });
        await this.dismissPopups();
        return {
          id: `unipus_sub_${activeSubIdx + 1}_${Date.now()}`,
          title: subTitle || _currentNode?.title || 'Subtask',
          platform: 'unipus',
          taskType: await this.detectTaskType(),
          status: 'in_progress',
          nodeIndex: activeSubIdx + 1,
        };
      }
    }

    // 2. 顶部主任务栏 (.pc-header-tasks-container .pc-task，如 Before you listen -> While you listen -> After you listen)
    const headerTasks = Array.from(
      document.querySelectorAll('.pc-header-tasks-container .pc-task'),
    );
    const activeHeaderIdx = headerTasks.findIndex((el) => this.isTabElementActive(el));
    if (activeHeaderIdx >= 0 && activeHeaderIdx + 1 < headerTasks.length) {
      const nextTaskEl = headerTasks[activeHeaderIdx + 1]!;
      if (!isElementVisible(nextTaskEl)) {
        const rightMoveBtn = document.querySelector('button.pc-header-task-right-move');
        if (rightMoveBtn && isElementVisible(rightMoveBtn)) {
          await humanClick(rightMoveBtn, { scrollIntoView: false, preDelayMeanMs: 80 });
          await sleep(300);
        }
      }
      const title = normalizeText(nextTaskEl.textContent);
      logger.info('切换 U校园顶部主任务 Tab', { title });
      await humanClick(nextTaskEl);
      await sleep(700);
      await this.dismissPopups();
      await this.waitForUnipusContentReady({
        timeoutMs: 12000,
        previousHash: prevHash,
        previousTitle: prevTitle,
      });
      await this.dismissPopups();
      return {
        id: `unipus_header_${activeHeaderIdx + 1}`,
        title,
        platform: 'unipus',
        taskType: await this.detectTaskType(),
        status: 'in_progress',
        nodeIndex: activeHeaderIdx + 1,
      };
    }

    // 3. 左侧课程菜单树 (span.pc-menu-node-name)
    let menuNodes = Array.from(document.querySelectorAll('span.pc-menu-node-name, .pc-menu-node-name'));
    if (menuNodes.length > 0 && !isElementVisible(menuNodes[0]!)) {
      const sliderTrigger = document.querySelector(
        'span.pc-slider-triggerButton, [class*="slider-trigger"], [class*="menu-trigger"]',
      );
      if (sliderTrigger && isElementVisible(sliderTrigger)) {
        await humanClick(sliderTrigger, { scrollIntoView: false, preDelayMeanMs: 90 });
        await sleep(600);
        menuNodes = Array.from(document.querySelectorAll('span.pc-menu-node-name, .pc-menu-node-name'));
      }
    }

    const breadcrumbSegments = Array.from(
      document.querySelectorAll('[class*="breadcrumb"] span, [class*="breadcrumb"] a'),
    )
      .map((el) => normalizeText(el.textContent))
      .filter(Boolean);
    const lastBreadcrumb = breadcrumbSegments[breadcrumbSegments.length - 1] ?? '';

    let activeMenuIdx = menuNodes.findIndex((el) => {
      let cur: Element | null = el;
      for (let hop = 0; hop < 4 && cur; hop++) {
        const cls = typeof cur.className === 'string' ? cur.className : '';
        if (
          /active|selected|current/i.test(cls) ||
          cur.getAttribute('aria-selected') === 'true' ||
          cur.getAttribute('aria-current') === 'page'
        ) {
          return true;
        }
        cur = cur.parentElement;
      }
      return false;
    });

    if (activeMenuIdx < 0) {
      const matchTitles = [prevTitle, lastBreadcrumb, _currentNode?.title ?? ''].filter(Boolean);
      activeMenuIdx = menuNodes.findIndex((el) => {
        const t = normalizeText(el.textContent);
        return matchTitles.some((cand) => cand === t || (t.length >= 4 && cand.includes(t)));
      });
    }

    if (activeMenuIdx < 0 && this.lastMenuIndex >= 0 && this.lastMenuIndex < menuNodes.length) {
      activeMenuIdx = this.lastMenuIndex;
    }

    if (activeMenuIdx < 0 && menuNodes.length > 0) {
      activeMenuIdx = 0;
    }

    if (activeMenuIdx >= 0 && activeMenuIdx + 1 < menuNodes.length) {
      let targetIdx = activeMenuIdx + 1;
      for (let hop = 0; hop < 3 && targetIdx < menuNodes.length; hop++) {
        const candidateEl = menuNodes[targetIdx]!;
        const title = normalizeText(candidateEl.textContent);
        logger.info('切换 U校园目录树下一节点', { title, index: targetIdx });
        const clickEl = candidateEl.closest('.pc-menu-node, li') ?? candidateEl;
        await humanClick(clickEl);
        await sleep(900);
        await this.dismissPopups();

        const curHash = typeof window !== 'undefined' ? window.location.hash : '';
        const curTitle = this.getActiveHeaderAndBreadcrumbTitle();
        const navigated =
          (Boolean(prevHash) && curHash !== prevHash) ||
          (Boolean(curTitle) && curTitle !== prevTitle);

        if (navigated) {
          this.lastMenuIndex = targetIdx;
          break;
        }

        // 若点击展开了折叠章节（列表长度增加或内容未跳转），继续向下一项点击进入具体小节
        const refreshed = Array.from(
          document.querySelectorAll('span.pc-menu-node-name, .pc-menu-node-name'),
        );
        const curPos = refreshed.indexOf(candidateEl);
        menuNodes = refreshed;
        targetIdx = curPos >= 0 ? curPos + 1 : targetIdx + 1;
        this.lastMenuIndex = targetIdx - 1;
      }

      await this.waitForUnipusContentReady({
        timeoutMs: 12000,
        previousHash: prevHash,
        previousTitle: prevTitle,
      });
      await this.dismissPopups();
      const finalTitle =
        this.getActiveHeaderAndBreadcrumbTitle() ||
        normalizeText(menuNodes[this.lastMenuIndex]?.textContent) ||
        `Unipus Node`;
      return {
        id: `unipus_menu_${Math.max(0, this.lastMenuIndex)}_${Date.now()}`,
        title: finalTitle,
        platform: 'unipus',
        taskType: await this.detectTaskType(),
        status: 'in_progress',
        chapterIndex: Math.max(0, this.lastMenuIndex),
      };
    }

    // 4. 兜底查找热修复或通用「下一节 / Next」按钮
    const nextBtnHit =
      (await queryWithHotPatch('unipus.nextButton', [
        '.pc-next-btn',
        'button.next-btn',
        '.next-page-btn',
      ])) ??
      findVisibleElementByText(
        getSameOriginDocuments(document, 3),
        'button, a',
        [/^(下一节|下一题|下一页|Next)$/i],
      );

    if (!nextBtnHit) {
      logger.info('未找到 U校园下一节点按钮，当前可识别任务已全部完成');
      return null;
    }

    await humanClick(nextBtnHit.element);
    await sleep(700);
    await this.dismissPopups();
    await this.waitForUnipusContentReady({
      timeoutMs: 12000,
      previousHash: prevHash,
      previousTitle: prevTitle,
    });
    await this.dismissPopups();

    const newTitle =
      this.getActiveHeaderAndBreadcrumbTitle() || `Unipus Node (${Date.now()})`;
    return {
      id: `unipus_node_${Date.now()}`,
      title: newTitle,
      platform: 'unipus',
      taskType: await this.detectTaskType(),
      status: 'in_progress',
    };
  }

  async detectTaskType(): Promise<TaskType> {
    await this.dismissPopups();

    if (typeof window !== 'undefined' && !isUnipusStudyUrl(window.location.href)) {
      return 'UNKNOWN';
    }

    const scanCoursewareDom = () => {
      const docs = getSameOriginDocuments(document, 4);
      const media = this.hasUnipusMedia(docs);
      const quizControls = getVisibleQuizControls(docs);
      const hasQuiz = quizControls.length > 0;
      const hasWrap = docs.some((entry) => {
        const w = entry.doc.querySelector('.question-wrap, .question-abs-question');
        return Boolean(w && isElementVisible(w));
      });
      return { docs, media, hasQuiz, hasWrap };
    };

    let { docs, media, hasQuiz, hasWrap } = scanCoursewareDom();
    if (!media.hasVideo && !media.hasAudio && !hasQuiz && !hasWrap) {
      await this.waitForUnipusContentReady({ timeoutMs: 12000 });
      await this.dismissPopups();
      ({ docs, media, hasQuiz, hasWrap } = scanCoursewareDom());
    }

    const activeTitle = this.getActiveHeaderAndBreadcrumbTitle();

    // 1. 评论/讨论/纯口语跟读页直接识别为 READING 以便跳过
    if (this.isDiscussionOrSkipPage(docs, activeTitle)) {
      return 'READING';
    }

    // 2. 存在未播放完成的视频 -> 先以最高倍速播完视频
    if (media.hasUnfinishedVideo) {
      return 'VIDEO';
    }

    // 3. 存在题目标题/选项/输入框（包含音频+选择题、视频已播完+开放题）-> 走 QUIZ
    if (hasQuiz) {
      return 'QUIZ';
    }

    // 4. 若页面只有已完成的视频且无题目，视为已完成/阅读节点跳过
    if (media.hasVideo) {
      return 'VIDEO';
    }

    // 5. 根据标题或通用阅读包装兜底
    if (activeTitle) {
      const inferred = inferUnipusTaskTypeFromTitle(activeTitle);
      if (inferred !== 'UNKNOWN' && inferred !== 'QUIZ') return inferred;
    }

    if (hasWrap) {
      return 'READING';
    }

    return 'UNKNOWN';
  }

  async isCurrentTaskCompleted(): Promise<boolean> {
    await this.dismissPopups();
    const docs = getSameOriginDocuments(document, 4);
    const media = this.hasUnipusMedia(docs);
    if (media.hasUnfinishedVideo) return false;

    const controls = getVisibleQuizControls(docs);
    if (controls.length > 0) {
      const hasSubmit = this.findQuizSubmitButton(docs) !== null;
      const allFilled = controls.every(isMediaControlFilled);
      if (hasSubmit || !allFilled) return false;
    }

    if (media.hasVideo && controls.length === 0) {
      return true;
    }
    return false;
  }

  async hasRemainingTasksOnCurrentPage(): Promise<boolean> {
    const docs = getSameOriginDocuments(document, 4);
    const media = this.hasUnipusMedia(docs);
    if (media.hasUnfinishedVideo) return true;

    const controls = getVisibleQuizControls(docs);
    if (controls.length > 0) {
      const anyUnfilled = controls.some((ctrl) => !isMediaControlFilled(ctrl));
      if (anyUnfilled || this.findQuizSubmitButton(docs) !== null) {
        return true;
      }
    }
    return false;
  }

  private async maximizeUnipusPlaybackRate(
    video: HTMLVideoElement,
    videoDoc: Document,
  ): Promise<number> {
    let appliedRate = 2;

    try {
      const speedTrigger =
        videoDoc.querySelector(
          'button.vjs-playback-rate, [class*="playback-rate"], [class*="speed-btn"], [class*="rate-btn"]',
        ) ??
        findVisibleElementByText(
          [{ doc: videoDoc, framePath: [] }],
          'button, div, span',
          [/^倍速$/, /^\d+(?:\.\d+)?x$/i],
        )?.element;

      if (speedTrigger && isElementVisible(speedTrigger)) {
        await humanClick(speedTrigger, { scrollIntoView: false, preDelayMeanMs: 60 });
        await sleep(220);

        const rateItems = Array.from(
          videoDoc.querySelectorAll('li, button, div, span'),
        )
          .map((el) => {
            if (!isElementVisible(el)) return null;
            const txt = normalizeText(el.textContent);
            const m = /^(\d+(?:\.\d+)?)\s*x$/i.exec(txt);
            if (!m?.[1]) return null;
            const rate = Number.parseFloat(m[1]);
            if (Number.isNaN(rate) || rate <= 1 || rate > 4) return null;
            return { el, rate };
          })
          .filter((item): item is { el: Element; rate: number } => item !== null)
          .sort((a, b) => b.rate - a.rate);

        if (rateItems[0]) {
          await humanClick(rateItems[0].el, { scrollIntoView: false, preDelayMeanMs: 60 });
          appliedRate = Math.max(appliedRate, rateItems[0].rate);
        }
      }

      if (video.playbackRate < appliedRate) {
        video.playbackRate = appliedRate;
      }
      logger.info('U校园视频已自动切换至最高倍速', { rate: video.playbackRate || appliedRate });
    } catch {
      try {
        video.playbackRate = 2;
      } catch {
        // Ignore playbackRate assignment restrictions
      }
    }

    return Math.max(appliedRate, video.playbackRate || 2);
  }

  async handleVideo(options: VideoHandleOptions): Promise<AdapterTaskResult> {
    await this.dismissPopups();

    const videoHit = await waitForCondition(
      () =>
        queryWithHotPatch('unipus.videoPlayer', [
          '.question-video-player video.vjs-tech',
          'video[id$="_html5_api"]',
          'video.vjs-tech',
          'video',
        ]),
      10000,
      350,
    );

    if (!videoHit) {
      return {
        success: false,
        needsSelfHealing: true,
        failedSelectorKey: 'unipus.videoPlayer',
        message: '未找到 U校园视频播放器',
      };
    }

    const video = videoHit.element as HTMLVideoElement;
    const videoDoc = videoHit.doc;

    const maxRate = await this.maximizeUnipusPlaybackRate(video, videoDoc);

    const playTrigger =
      videoDoc.querySelector('button.vjs-big-play-button') ??
      videoDoc.querySelector('button.vjs-play-control') ??
      videoDoc.querySelector('span.anticon-play.iconbtn');
    const muteTrigger = videoDoc.querySelector('button.vjs-mute-control');

    return await driveVideoPlayback({
      video,
      videoDoc,
      playTrigger,
      muteTrigger,
      options,
      forceMaxPlaybackRate: true,
      isAlreadyCompleted: () =>
        Boolean(
          video.ended ||
            (Number.isFinite(video.duration) &&
              video.duration > 0 &&
              video.currentTime >= video.duration - 0.8),
        ),
      onTick: async () => {
        await this.dismissPopups();
        if (video.playbackRate < maxRate) {
          try {
            video.playbackRate = maxRate;
          } catch {
            // Ignore player override restrictions
          }
        }
      },
      logger,
    });
  }

  private getQuizBlocks(docs: FrameDocEntry[]): Element[] {
    for (const entry of docs) {
      const blocks = Array.from(
        entry.doc.querySelectorAll('.question-abs-question, .question-item, .ant-form-item'),
      ).filter(
        (el) =>
          !isCommentControl(el) &&
          (el.querySelector(UNIPUS_OPTION_SELECTOR) !== null ||
            el.querySelector('input, textarea') !== null),
      );
      if (blocks.length > 0) return blocks;

      const wrapBlocks = Array.from(entry.doc.querySelectorAll('.question-wrap')).filter(
        (el) =>
          !isCommentControl(el) &&
          (el.querySelector(UNIPUS_OPTION_SELECTOR) !== null ||
            el.querySelector('input, textarea') !== null),
      );
      if (wrapBlocks.length > 0) return wrapBlocks;

      // 兜底：如图 2 / 图 3 的开放题文本域或独立选项列表
      const textareas = Array.from(entry.doc.querySelectorAll('textarea')).filter(
        (ta) => isElementVisible(ta) && !isCommentControl(ta),
      );
      if (textareas.length > 0) {
        return textareas.map((ta) => ta.parentElement ?? ta);
      }

      const fallbackOpts = findFallbackOptionContainers(entry.doc);
      if (fallbackOpts.length > 0) {
        return [entry.doc.body];
      }
    }
    return [];
  }

  async extractQuiz(): Promise<QuizQuestion[]> {
    await this.dismissPopups();

    const docs =
      (await waitForCondition(
        () => {
          const curDocs = getSameOriginDocuments(document, 4);
          return getVisibleQuizControls(curDocs).length > 0 ? curDocs : null;
        },
        10000,
        350,
      )) ?? [];

    if (docs.length === 0) return [];

    const media = this.hasUnipusMedia(docs);
    const isMediaQuiz = media.hasVideo || media.hasAudio;
    const blocks = this.getQuizBlocks(docs);
    const questions: QuizQuestion[] = [];

    blocks.forEach((block, idx) => {
      let optionEls = Array.from(block.querySelectorAll(UNIPUS_OPTION_SELECTOR)).filter(
        (el) => isElementVisible(el) && !isCommentControl(el),
      );
      if (optionEls.length === 0) {
        optionEls = Array.from(
          block.querySelectorAll('input[type="radio"], input[type="checkbox"]'),
        ).filter((el) => isElementVisible(el) && !isCommentControl(el));
      }
      if (optionEls.length === 0 && block === block.ownerDocument?.body) {
        optionEls = findFallbackOptionContainers(block.ownerDocument);
      }

      const textInputs = Array.from(
        block.querySelectorAll('input.ant-input, textarea.ant-input, .question-input-box input, input[type="text"], textarea'),
      ).filter((el) => isElementVisible(el) && !isCommentControl(el));

      if (optionEls.length === 0 && textInputs.length === 0) return;

      const stemEl =
        block.querySelector('.question-title, .question-stem, .stem, p, h3, h4') ?? block;
      const stem = normalizeText(stemEl.textContent) || `Question ${idx + 1}`;

      const options: QuizOption[] = [];
      optionEls.forEach((optEl, optIdx) => {
        const text = normalizeText(optEl.textContent);
        const m = /^([A-F])(?:[\s.、:：)]|$)/.exec(text.toUpperCase());
        const label = m?.[1] ?? String.fromCharCode(65 + optIdx);
        options.push({
          label,
          text: text || label,
        });
      });

      let type: QuizQuestionType = 'single_choice';
      if (
        block.querySelector('.ant-checkbox-wrapper, input[type="checkbox"]') !== null ||
        /多选|choose.*correct|select all/i.test(stem)
      ) {
        type = 'multiple_choice';
      } else if (options.length === 0 && textInputs.length > 0) {
        type = block.querySelector('textarea') ? 'short_answer' : 'fill_blank';
      } else if (
        options.length === 2 &&
        /True|False|正确|错误/i.test(options.map((o) => o.text).join(' '))
      ) {
        type = 'true_false';
      }

      questions.push({
        id: `unipus_q_${questions.length + 1}`,
        index: idx + 1,
        type,
        stem,
        options,
        blankCount: textInputs.length > 0 ? textInputs.length : undefined,
        hasEncryptedFontSuspect: detectEncryptedFont(block),
        preferRandomFill: isMediaQuiz,
      });
    });

    return questions;
  }

  private findQuizSubmitButton(docs: FrameDocEntry[]) {
    for (const entry of docs) {
      const candidates = Array.from(
        entry.doc.querySelectorAll('button.ant-btn-primary, .submit-btn, button, a'),
      );
      for (const el of candidates) {
        if (!isElementVisible(el)) continue;
        if (
          el.closest?.(
            '[role="dialog"], .ant-modal-wrap, .ant-modal, [class*="modal"], [class*="comment"]',
          )
        ) {
          continue;
        }
        const txt = normalizeText(el.textContent);
        if (/^(发布|我知道了|知道了|取消)$/.test(txt)) continue;
        if (
          /^(提交|Submit|保存|完成)$/i.test(txt) ||
          el.matches('button.ant-btn-primary, .submit-btn')
        ) {
          return { element: el, doc: entry.doc, framePath: entry.framePath, fromHotPatch: false };
        }
      }
    }
    return null;
  }

  async fillQuiz(
    answers: QuizAnswer[],
    options: { dryRun: boolean },
  ): Promise<AdapterTaskResult> {
    await this.dismissPopups();
    const docs = getSameOriginDocuments(document, 4);
    const blocks = this.getQuizBlocks(docs);

    if (blocks.length === 0) {
      return {
        success: false,
        needsSelfHealing: true,
        message: '未找到可填写的 U校园题目控件',
      };
    }

    const answerMap = new Map(answers.map((a) => [a.questionId, a]));
    let filledCount = 0;

    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i]!;
      const ans = answerMap.get(`unipus_q_${i + 1}`) ?? answers[i];
      if (!ans) continue;

      if (ans.selectedLabels && ans.selectedLabels.length > 0) {
        let optionEls = Array.from(block.querySelectorAll(UNIPUS_OPTION_SELECTOR)).filter(
          (el) => isElementVisible(el) && !isCommentControl(el),
        );
        if (optionEls.length === 0) {
          optionEls = Array.from(
            block.querySelectorAll('input[type="radio"], input[type="checkbox"]'),
          ).filter((el) => isElementVisible(el) && !isCommentControl(el));
        }
        if (optionEls.length === 0 && block === block.ownerDocument?.body) {
          optionEls = findFallbackOptionContainers(block.ownerDocument);
        }

        for (const label of ans.selectedLabels) {
          const upper = label.trim().toUpperCase();
          const targetOpt = optionEls.find((el, optIdx) => {
            const txt = normalizeText(el.textContent).toUpperCase();
            return (
              new RegExp(`^${upper}(?:[\\s.、:：)]|$)`).test(txt) ||
              String.fromCharCode(65 + optIdx) === upper
            );
          });
          if (targetOpt) {
            if (!isMediaControlFilled(targetOpt)) {
              await humanClick(targetOpt);
              await sleep(100);
              if (!isMediaControlFilled(targetOpt)) {
                (targetOpt as HTMLElement).click?.();
              }
            }
            filledCount++;
          }
        }
      }

      if (ans.textAnswers && ans.textAnswers.length > 0) {
        const inputs = Array.from(
          block.querySelectorAll(
            'input.ant-input, textarea.ant-input, .question-input-box input, input[type="text"], textarea',
          ),
        ).filter(
          (el) => isElementVisible(el) && !isCommentControl(el),
        ) as Array<HTMLInputElement | HTMLTextAreaElement>;
        for (let bIdx = 0; bIdx < ans.textAnswers.length; bIdx++) {
          const inputEl = inputs[bIdx];
          const val = ans.textAnswers[bIdx] ?? '';
          if (inputEl && val) {
            await humanType(inputEl, val, { charDelayMeanMs: 14, blurAfter: true });
            filledCount++;
          }
        }
      }
    }

    if (filledCount === 0) {
      return {
        success: false,
        needsSelfHealing: false,
        message: '未能匹配并填写任何 U校园题目答案（页面可能未就绪），准备重试',
      };
    }

    if (options.dryRun) {
      return {
        success: true,
        message: `调试模式已开启：U校园已填写 ${filledCount} 处，未提交`,
      };
    }

    const submitHit =
      (await queryWithHotPatch('unipus.quizSubmitButton', [
        'button.ant-btn-primary',
        '.submit-btn',
      ])) ?? this.findQuizSubmitButton(docs);

    if (
      submitHit &&
      !submitHit.element.closest?.('[role="dialog"], .ant-modal-wrap, [class*="comment"]') &&
      !/^(发布|我知道了|知道了)$/.test(normalizeText(submitHit.element.textContent))
    ) {
      await humanClick(submitHit.element);
      await sleep(900);
      await this.dismissPopups();
      return {
        success: true,
        message: `已完成 U校园作答并提交（填写 ${filledCount} 处）`,
      };
    }

    await sleep(500);
    return {
      success: true,
      message: `已完成 U校园作答（填写 ${filledCount} 处，当前页无需显式提交）`,
    };
  }
}
