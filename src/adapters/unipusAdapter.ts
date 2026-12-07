import {
  detectEncryptedFont,
  driveVideoPlayback,
  findVisibleElementByText,
  getSameOriginDocuments,
  isElementVisible,
  normalizeText,
  queryWithHotPatch,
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
  VoiceSynthesizerFn,
} from '@/types/contracts';
import { gaussianDelay, humanClick, humanType, sleep } from '@/utils/humanize';
import { createLogger } from '@/utils/logger';
import {
  clearVirtualMic,
  pushAudioToVirtualMic,
  waitForVirtualMicPlaybackEnd,
} from '@/utils/virtualMicBridge';

const logger = createLogger('UnipusAdapter', { platform: 'unipus' });

function inferUnipusTaskTypeFromTitle(title: string): TaskType {
  if (/Role-play|Group discussion|Speaking|Read aloud|Retell|口语|朗读|对话配音/i.test(title)) {
    return 'VOICE';
  }
  if (/Unit test|Quiz|Check|Test|Exercise|测验|练习/i.test(title)) {
    return 'QUIZ';
  }
  if (/Viewing|Watching|Video|Course preview|News reports|Conversation|Passage|视听|视频/i.test(title)) {
    return 'VIDEO';
  }
  if (/Learning objectives|Wrapping up|Reading/i.test(title)) {
    return 'READING';
  }
  return 'UNKNOWN';
}

export class UnipusAdapter implements ILearningAdapter {
  readonly platform = 'unipus' as const;
  private lastKnownRoute = typeof window !== 'undefined' ? window.location.href : '';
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

    for (const entry of docs) {
      const modals = Array.from(entry.doc.querySelectorAll('.ant-modal-wrap, .ant-modal-confirm'));
      for (const modal of modals) {
        if (!isElementVisible(modal)) continue;
        const btn = Array.from(modal.querySelectorAll('button, .ant-modal-close')).find((el) => {
          if (!isElementVisible(el)) return false;
          if (el.classList.contains('ant-modal-close')) return true;
          return /^(知道了|确定|继续|OK|Confirm|Got it)$/i.test(normalizeText(el.textContent));
        });
        if (btn) {
          await humanClick(btn, { scrollIntoView: false, preDelayMeanMs: 100 });
          await gaussianDelay(200, 50, 100, 350);
          dismissed = true;
        }
      }
    }

    return dismissed;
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
    const menuNodes = Array.from(
      menuDoc.querySelectorAll('span.pc-menu-node-name'),
    );

    const activeHeaderTitle = normalizeText(
      document.querySelector('.pc-task.pc-header-task-activity')?.textContent,
    );

    menuNodes.forEach((nodeEl, idx) => {
      const title = normalizeText(nodeEl.textContent);
      if (!title) return;
      const parentLi = nodeEl.closest('li, .pc-menu-node, [class*="active"]');
      const isActive =
        Boolean(parentLi && /active|selected/i.test(parentLi.className)) ||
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

    // 1. 优先在顶部任务条 (.pc-header-tasks-container .pc-task) 切换到下一项
    const headerTasks = Array.from(
      document.querySelectorAll('.pc-header-tasks-container .pc-task'),
    );
    const activeHeaderIdx = headerTasks.findIndex((el) =>
      el.classList.contains('pc-header-task-activity'),
    );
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
      logger.info('切换 U校园顶部任务 Tab', { title });
      await humanClick(nextTaskEl);
      await sleep(1200);
      return {
        id: `unipus_header_${activeHeaderIdx + 1}`,
        title,
        platform: 'unipus',
        taskType: await this.detectTaskType(),
        status: 'in_progress',
        nodeIndex: activeHeaderIdx + 1,
      };
    }

    // 2. 在左侧课程菜单 (span.pc-menu-node-name) 查找下一个节点
    let menuNodes = Array.from(document.querySelectorAll('span.pc-menu-node-name'));
    if (menuNodes.length > 0 && !isElementVisible(menuNodes[0]!)) {
      const sliderTrigger = document.querySelector('span.pc-slider-triggerButton');
      if (sliderTrigger && isElementVisible(sliderTrigger)) {
        await humanClick(sliderTrigger, { scrollIntoView: false, preDelayMeanMs: 90 });
        await sleep(500);
        menuNodes = Array.from(document.querySelectorAll('span.pc-menu-node-name'));
      }
    }

    const activeHeaderTitle = normalizeText(
      document.querySelector('.pc-task.pc-header-task-activity')?.textContent,
    );
    const activeMenuIdx = menuNodes.findIndex((el) => {
      const parent = el.closest('li, div');
      if (parent && /active|selected/i.test(parent.className)) return true;
      return activeHeaderTitle.length > 0 && normalizeText(el.textContent) === activeHeaderTitle;
    });

    if (activeMenuIdx >= 0 && activeMenuIdx + 1 < menuNodes.length) {
      const nextMenu = menuNodes[activeMenuIdx + 1]!;
      const title = normalizeText(nextMenu.textContent);
      logger.info('切换 U校园目录树下一节点', { title });
      await humanClick(nextMenu);
      await sleep(1400);
      return {
        id: `unipus_menu_${activeMenuIdx + 1}`,
        title,
        platform: 'unipus',
        taskType: await this.detectTaskType(),
        status: 'in_progress',
        chapterIndex: activeMenuIdx + 1,
      };
    }

    // 3. 兜底查找热修复或通用「下一节 / Next」按钮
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
      logger.info('未找到 U校园下一节点按钮，可能已完成全部课程');
      return null;
    }

    await humanClick(nextBtnHit.element);
    await sleep(1400);
    await this.dismissPopups();

    const newTitle =
      normalizeText(document.querySelector('.pc-task.pc-header-task-activity')?.textContent) ||
      `Unipus Node (${Date.now()})`;
    return {
      id: `unipus_node_${Date.now()}`,
      title: newTitle,
      platform: 'unipus',
      taskType: await this.detectTaskType(),
      status: 'in_progress',
    };
  }

  async detectTaskType(): Promise<TaskType> {
    const docs = getSameOriginDocuments(document, 4);

    // 1. 视频播放器（匹配真实样本 .question-video-player / video#vjs_video_3_html5_api / video.vjs-tech）
    for (const entry of docs) {
      const video = entry.doc.querySelector(
        '.question-video-player video, video.vjs-tech, video[id$="_html5_api"], video',
      );
      if (video && isElementVisible(video)) {
        return 'VIDEO';
      }
    }

    // 2. 口语录音控件
    const voiceHit =
      (await queryWithHotPatch('unipus.voiceRecordButton', [
        '.record-btn',
        'button[aria-label*="录音"]',
        'button[aria-label*="Record"]',
        '.anticon-audio',
      ])) ??
      findVisibleElementByText(docs, 'button, a, [role="button"]', [
        /开始录音|点击录音|录音|Record|Speak/i,
      ]);
    if (voiceHit) {
      return 'VOICE';
    }

    // 3. 客观题/填空题/简答题输入控件
    for (const entry of docs) {
      const quizInput = entry.doc.querySelector(
        '.ant-radio-wrapper, .ant-checkbox-wrapper, .question-input-box input, input.ant-input, textarea.ant-input, input[type="radio"], input[type="checkbox"]',
      );
      if (quizInput && isElementVisible(quizInput)) {
        return 'QUIZ';
      }
    }

    // 4. 根据当前激活标题兜底识别（如 Learning objectives / Wrapping up）
    const activeTitle = normalizeText(
      document.querySelector('.pc-task.pc-header-task-activity')?.textContent,
    );
    if (activeTitle) {
      const inferred = inferUnipusTaskTypeFromTitle(activeTitle);
      if (inferred !== 'UNKNOWN') return inferred;
    }

    if (document.querySelector('.question-wrap, .question-abs-question')) {
      return 'READING';
    }

    return 'UNKNOWN';
  }

  async handleVideo(options: VideoHandleOptions): Promise<AdapterTaskResult> {
    await this.dismissPopups();

    const videoHit = await queryWithHotPatch('unipus.videoPlayer', [
      '.question-video-player video.vjs-tech',
      'video[id$="_html5_api"]',
      'video.vjs-tech',
      'video',
    ]);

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
      isAlreadyCompleted: () => Boolean(video.ended),
      onTick: async () => {
        await this.dismissPopups();
      },
      logger,
    });
  }

  async extractQuiz(): Promise<QuizQuestion[]> {
    const docs = getSameOriginDocuments(document, 4);
    const questions: QuizQuestion[] = [];

    for (const entry of docs) {
      const blocks = Array.from(
        entry.doc.querySelectorAll('.question-abs-question, .question-item, .ant-form-item'),
      );
      const targets =
        blocks.length > 0
          ? blocks
          : Array.from(entry.doc.querySelectorAll('.question-wrap'));

      targets.forEach((block, idx) => {
        const optionEls = Array.from(
          block.querySelectorAll('.ant-radio-wrapper, .ant-checkbox-wrapper, label.option-item'),
        );
        const textInputs = Array.from(
          block.querySelectorAll('input.ant-input, textarea.ant-input, .question-input-box input'),
        );

        if (optionEls.length === 0 && textInputs.length === 0) return;

        const stemEl =
          block.querySelector('.question-title, .question-stem, .stem, p, h3, h4') ?? block;
        const stem = normalizeText(stemEl.textContent);
        if (!stem) return;

        const options: QuizOption[] = [];
        optionEls.forEach((optEl, optIdx) => {
          const text = normalizeText(optEl.textContent);
          if (!text) return;
          const m = /^([A-Z])[\s.、:：]/.exec(text);
          options.push({
            label: m?.[1] ?? String.fromCharCode(65 + optIdx),
            text,
          });
        });

        let type: QuizQuestionType = 'single_choice';
        if (block.querySelector('.ant-checkbox-wrapper, input[type="checkbox"]') !== null) {
          type = 'multiple_choice';
        } else if (options.length === 0 && textInputs.length > 0) {
          type = block.querySelector('textarea') ? 'short_answer' : 'fill_blank';
        } else if (options.length === 2 && /True|False|正确|错误/i.test(options.map((o) => o.text).join(' '))) {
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
        });
      });

      if (questions.length > 0) break;
    }

    return questions;
  }

  async fillQuiz(
    answers: QuizAnswer[],
    options: { dryRun: boolean },
  ): Promise<AdapterTaskResult> {
    const docs = getSameOriginDocuments(document, 4);
    let blocks: Element[] = [];
    for (const entry of docs) {
      const found = Array.from(
        entry.doc.querySelectorAll('.question-abs-question, .question-item, .ant-form-item'),
      ).filter(
        (el) =>
          el.querySelector(
            '.ant-radio-wrapper, .ant-checkbox-wrapper, input.ant-input, textarea.ant-input, .question-input-box input',
          ) !== null,
      );
      if (found.length > 0) {
        blocks = found;
        break;
      }
    }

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
        const optionEls = Array.from(
          block.querySelectorAll('.ant-radio-wrapper, .ant-checkbox-wrapper, label.option-item'),
        );
        for (const label of ans.selectedLabels) {
          const upper = label.trim().toUpperCase();
          const targetOpt = optionEls.find((el, optIdx) => {
            const txt = normalizeText(el.textContent).toUpperCase();
            return txt.startsWith(upper) || String.fromCharCode(65 + optIdx) === upper;
          });
          if (targetOpt) {
            await humanClick(targetOpt);
            filledCount++;
          }
        }
      }

      if (ans.textAnswers && ans.textAnswers.length > 0) {
        const inputs = Array.from(
          block.querySelectorAll('input.ant-input, textarea.ant-input, .question-input-box input'),
        ) as Array<HTMLInputElement | HTMLTextAreaElement>;
        for (let bIdx = 0; bIdx < ans.textAnswers.length; bIdx++) {
          const inputEl = inputs[bIdx];
          const val = ans.textAnswers[bIdx] ?? '';
          if (inputEl) {
            await humanType(inputEl, val);
            filledCount++;
          }
        }
      }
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
      ])) ??
      findVisibleElementByText(docs, 'button, a', [/^(提交|Submit)$/i]);

    if (!submitHit) {
      return {
        success: false,
        needsSelfHealing: true,
        failedSelectorKey: 'unipus.quizSubmitButton',
        message: '答案已填写，但未找到 U校园提交按钮',
      };
    }

    await humanClick(submitHit.element);
    await sleep(900);
    await this.dismissPopups();

    return {
      success: true,
      message: `已完成 U校园测验作答并提交（填写 ${filledCount} 处）`,
    };
  }

  async handleVoiceTask(
    synthesizer: VoiceSynthesizerFn,
    options: { dryRun: boolean },
  ): Promise<AdapterTaskResult> {
    await this.dismissPopups();
    const docs = getSameOriginDocuments(document, 4);

    // 1. 提取口语题目文本或参考朗读文本
    const promptContainer =
      document.querySelector('.question-abs-question, .question-wrap') ?? document.body;
    const promptText =
      normalizeText(
        promptContainer.querySelector('.question-title, .stem, .reference-text, p')?.textContent,
      ) ||
      normalizeText(promptContainer.textContent).slice(0, 300) ||
      'Hello, I would like to share my thoughts on this topic.';

    const recordHit =
      (await queryWithHotPatch('unipus.voiceRecordButton', [
        '.record-btn',
        'button[aria-label*="录音"]',
        'button[aria-label*="Record"]',
        '.anticon-audio',
      ])) ??
      findVisibleElementByText(docs, 'button, a, [role="button"]', [
        /开始录音|点击录音|录音|Record|Start/i,
      ]);

    if (!recordHit) {
      return {
        success: false,
        needsSelfHealing: true,
        failedSelectorKey: 'unipus.voiceRecordButton',
        message: '未找到 U校园口语录音按钮',
      };
    }

    try {
      logger.info('正在请求口语语音合成', { chars: promptText.length });
      const audioBuffer = await synthesizer(promptText);

      if (options.dryRun) {
        return {
          success: true,
          message: `调试模式：已合成 ${audioBuffer.byteLength} 字节口语音频，未触发录音提交`,
        };
      }

      // 2. 注入虚拟麦克风音频并触发页面录音
      const { requestId, durationMs } = await pushAudioToVirtualMic(audioBuffer, 'audio/mpeg');
      await humanClick(recordHit.element);

      // 3. 等待虚拟麦克风音频播放完毕 + 自然尾音缓冲
      const maxWaitMs = (durationMs ?? 15000) + 15000;
      await waitForVirtualMicPlaybackEnd(requestId, maxWaitMs);
      await sleep(600);

      // 4. 点击停止录音按钮
      const stopHit =
        (await queryWithHotPatch('unipus.voiceStopButton', [
          '.stop-record-btn',
          'button[aria-label*="停止"]',
          'button[aria-label*="Stop"]',
        ])) ??
        findVisibleElementByText(docs, 'button, a, [role="button"]', [
          /停止录音|结束录音|完成录音|Stop/i,
        ]);

      if (stopHit) {
        await humanClick(stopHit.element);
        await sleep(800);
      }

      // 5. 若存在提交按钮则提交
      const submitHit = findVisibleElementByText(docs, 'button.ant-btn-primary, button', [
        /^(提交|Submit)$/i,
      ]);
      if (submitHit) {
        await humanClick(submitHit.element);
        await sleep(800);
      }

      return {
        success: true,
        message: 'U校园口语虚拟麦克风录音与提交流程完成',
      };
    } finally {
      await clearVirtualMic().catch(() => undefined);
    }
  }
}
