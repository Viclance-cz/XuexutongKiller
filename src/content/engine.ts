import {
  createVoiceSynthesizer,
  solveQuizDetailed,
  type QuizSolveResult,
} from '@/content/aiSolver';
import { pushEngineStatus } from '@/content/runtimeRpc';
import { executeDualModalHealing, type DualModalHealingParams } from '@/content/selfHealing';
import type {
  CourseNode,
  EngineRuntimeStatus,
  ExtensionConfig,
  FsmState,
  HealingOutcome,
  ILearningAdapter,
  PlatformId,
  QuizAnswer,
  QuizQuestion,
  SelectorKey,
  TaskType,
  VideoProgressInfo,
  VoiceSynthesizerFn,
} from '@/types/contracts';
import { clearDistilledAnchors } from '@/utils/domDistiller';
import { sleep } from '@/utils/humanize';
import { createLogger } from '@/utils/logger';
import { getConfig, subscribeConfigChanges } from '@/utils/storage';

export interface EngineDependencies {
  getConfigFn?: () => Promise<ExtensionConfig>;
  subscribeConfigFn?: (listener: (config: ExtensionConfig) => void) => () => void;
  healingFn?: (params: DualModalHealingParams) => Promise<HealingOutcome>;
  quizSolverFn?: (questions: QuizQuestion[], platform: PlatformId) => Promise<QuizAnswer[]>;
  quizSolverDetailedFn?: (
    questions: QuizQuestion[],
    platform: PlatformId,
  ) => Promise<QuizSolveResult>;
  voiceSynthFactory?: (language: 'en' | 'zh') => VoiceSynthesizerFn;
  pushStatusFn?: (status: EngineRuntimeStatus) => Promise<void>;
  clearAnchorsFn?: () => void;
  /** 可覆盖步进间隔，便于单元测试加速 */
  stepDelayMs?: number;
  watchdogPollMs?: number;
}

interface PendingRecovery {
  failedStep: string;
  errorMessage: string;
  expectedSelectorKey?: SelectorKey;
}

export class LearningEngine {
  private readonly adapter: ILearningAdapter;
  private readonly deps: Required<EngineDependencies>;
  private readonly logger;

  private state: FsmState = 'IDLE';
  private running = false;
  private paused = false;
  private loopPromise: Promise<void> | null = null;
  private activeAbortController: AbortController | null = null;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private unsubscribeConfig: (() => void) | null = null;

  private config: ExtensionConfig | null = null;
  private currentNode: CourseNode | undefined;
  private completedNodes = 0;
  private totalNodes = 0;
  private currentTaskType: TaskType | undefined;
  private videoProgress: VideoProgressInfo | undefined;
  private runEpoch = 0;
  private consecutiveHealingCount = 0;
  private currentNodeHealingCount = 0;
  private nonHealingRetryCount = 0;
  private sameCardSubtaskCount = 0;
  private lastHeartbeatAt = Date.now();
  private lastAction = '引擎已就绪';
  private lastError: string | undefined;
  private watchdogTriggeredReason: string | null = null;
  private apiCallInFlight = false;

  constructor(adapter: ILearningAdapter, deps: EngineDependencies = {}) {
    this.adapter = adapter;
    this.deps = {
      getConfigFn: deps.getConfigFn ?? getConfig,
      subscribeConfigFn: deps.subscribeConfigFn ?? subscribeConfigChanges,
      healingFn: deps.healingFn ?? executeDualModalHealing,
      quizSolverFn: deps.quizSolverFn ?? (async (qs, p) => (await solveQuizDetailed(qs, p)).answers),
      quizSolverDetailedFn:
        deps.quizSolverDetailedFn ??
        (deps.quizSolverFn
          ? async (qs, p) => ({
              answers: await deps.quizSolverFn!(qs, p),
              degradedOnEncryptedFont: false,
              routeUsed: 'text',
            })
          : solveQuizDetailed),
      voiceSynthFactory: deps.voiceSynthFactory ?? createVoiceSynthesizer,
      pushStatusFn: deps.pushStatusFn ?? pushEngineStatus,
      clearAnchorsFn: deps.clearAnchorsFn ?? (() => clearDistilledAnchors()),
      stepDelayMs: deps.stepDelayMs ?? 1000,
      watchdogPollMs: deps.watchdogPollMs ?? 5000,
    };

    this.logger = createLogger('FsmEngine', {
      platform: adapter.platform,
      getFsmState: () => this.state,
    });

    try {
      this.unsubscribeConfig = this.deps.subscribeConfigFn((nextCfg) => {
        this.config = nextCfg;
        if (!nextCfg.switches.masterEnabled && this.running) {
          this.logger.info('检测到主控开关已关闭，停止托管引擎');
          this.stop('主控开关已关闭');
        }
      });
    } catch {
      // Ignore in environments without chrome.storage.onChanged
    }
  }

  getStatus(): EngineRuntimeStatus {
    return {
      state: this.state,
      platform: this.adapter.platform,
      pageUrl: typeof window !== 'undefined' ? window.location.href : undefined,
      progress: {
        completedNodes: this.completedNodes,
        totalNodes: this.totalNodes,
        currentNodeId: this.currentNode?.id,
        currentNodeTitle: this.currentNode?.title,
        currentTaskType: this.currentTaskType,
        videoProgress: this.videoProgress,
      },
      consecutiveHealingCount: this.consecutiveHealingCount,
      lastError: this.lastError,
      lastAction: this.lastAction,
      updatedAt: Date.now(),
    };
  }

  private async emitStatus(action?: string, error?: string): Promise<void> {
    if (action !== undefined) this.lastAction = action;
    if (error !== undefined) this.lastError = error;
    await this.deps.pushStatusFn(this.getStatus());
  }

  private transitionTo(nextState: FsmState, action?: string): void {
    this.state = nextState;
    if (nextState !== 'VIDEO_PLAYING') {
      this.videoProgress = undefined;
    }
    this.touchHeartbeat();
    if (action) this.lastAction = action;
    void this.deps.pushStatusFn(this.getStatus());
  }

  private touchHeartbeat(): void {
    this.lastHeartbeatAt = Date.now();
  }

  private startWatchdog(): void {
    this.stopWatchdog();
    this.touchHeartbeat();
    this.watchdogTimer = setInterval(() => {
      if (!this.running || this.paused) return;
      if (this.state === 'IDLE' || this.state === 'COMPLETED' || this.state === 'RECOVERING') {
        return;
      }
      const baseTimeoutMs = this.config?.healing.watchdogTimeoutMs ?? 45000;
      const timeoutMs = this.apiCallInFlight ? Math.max(baseTimeoutMs, 95_000) : baseTimeoutMs;
      const elapsed = Date.now() - this.lastHeartbeatAt;
      if (elapsed > timeoutMs) {
        this.watchdogTriggeredReason = `状态 ${this.state} 看门狗超时 (${Math.round(elapsed / 1000)}s 无心跳)`;
        this.logger.warn(this.watchdogTriggeredReason);
        this.activeAbortController?.abort();
      }
    }, this.deps.watchdogPollMs);
  }

  private stopWatchdog(): void {
    if (this.watchdogTimer !== null) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  async start(): Promise<void> {
    if (this.running) {
      if (this.paused) this.resume();
      return;
    }

    if (
      typeof window !== 'undefined' &&
      this.adapter.isAutoStartPage &&
      !this.adapter.isAutoStartPage(window.location.href)
    ) {
      const msg = '当前为登录或课程目录页，请先进入具体课程学习页后再开启托管';
      this.logger.info(msg, {
        platform: this.adapter.platform,
        url: window.location.href,
      });
      this.transitionTo('IDLE', msg);
      return;
    }

    this.config = await this.deps.getConfigFn();
    const myEpoch = ++this.runEpoch;
    this.running = true;
    this.paused = false;
    this.lastError = undefined;
    this.videoProgress = undefined;
    this.consecutiveHealingCount = 0;
    this.currentNodeHealingCount = 0;
    this.nonHealingRetryCount = 0;
    this.sameCardSubtaskCount = 0;
    this.watchdogTriggeredReason = null;
    this.apiCallInFlight = false;

    this.logger.info('启动学习托管状态机', { platform: this.adapter.platform });
    this.startWatchdog();
    this.transitionTo('NAVIGATING', '正在扫描课程节点...');

    this.loopPromise = this.runLoop(myEpoch).finally(() => {
      if (this.runEpoch === myEpoch) {
        this.stopWatchdog();
        this.running = false;
        this.activeAbortController = null;
      }
    });

    await this.loopPromise;
  }

  pause(): void {
    if (!this.running || this.paused) return;
    this.paused = true;
    this.activeAbortController?.abort();
    this.logger.info('已暂停学习托管状态机');
    void this.emitStatus('已暂停托管');
  }

  resume(): void {
    if (!this.running || !this.paused) return;
    this.paused = false;
    this.touchHeartbeat();
    this.logger.info('恢复学习托管状态机');
    void this.emitStatus('恢复托管执行');
  }

  stop(reason = '用户手动停止'): void {
    this.runEpoch++;
    this.running = false;
    this.paused = false;
    this.videoProgress = undefined;
    this.watchdogTriggeredReason = null;
    this.nonHealingRetryCount = 0;
    this.sameCardSubtaskCount = 0;
    this.apiCallInFlight = false;
    this.activeAbortController?.abort();
    this.stopWatchdog();
    this.deps.clearAnchorsFn();
    this.transitionTo('IDLE', reason);
    this.logger.info('学习托管状态机已停止', { reason });
  }

  dispose(): void {
    this.stop('页面卸载，释放引擎资源');
    this.unsubscribeConfig?.();
    this.unsubscribeConfig = null;
    this.adapter.dispose?.();
  }

  private async waitWhilePaused(): Promise<boolean> {
    while (this.running && this.paused) {
      this.touchHeartbeat();
      await sleep(500);
    }
    return this.running;
  }

  private async runLoop(myEpoch: number): Promise<void> {
    const isAlive = (): boolean => this.running && this.runEpoch === myEpoch;
    try {
      const scanned = await this.adapter.scanNodes();
      if (!isAlive()) return;
      if (scanned.length > 0) {
        this.totalNodes = scanned.length;
        this.completedNodes = scanned.filter((n) => n.status === 'completed').length;
        this.currentNode = scanned.find((n) => n.status === 'in_progress') ?? scanned[0];
        await this.emitStatus(`已扫描 ${scanned.length} 个课程节点`);
      }

      while (isAlive()) {
        if (!(await this.waitWhilePaused()) || !isAlive()) break;
        this.config = await this.deps.getConfigFn();
        const cfg = this.config;

        await this.adapter.dismissPopups?.();
        const taskType = await this.adapter.detectTaskType();
        if (!isAlive()) break;
        this.currentTaskType = taskType;
        this.touchHeartbeat();

        let pendingRecovery: PendingRecovery | null = null;
        let advanceToNext = false;

        // 优先检测当前任务点是否已经完成；已完成则直接跳过前往下一节点
        const alreadyCompleted =
          taskType !== 'UNKNOWN' && ((await this.adapter.isCurrentTaskCompleted?.()) ?? false);
        if (!isAlive()) break;

        if (alreadyCompleted) {
          this.logger.info('检测到当前任务点已完成，自动跳过并进入下一节点', { taskType });
          await this.emitStatus('当前任务点已完成，自动跳过');
          advanceToNext = true;
        } else if (taskType === 'VIDEO') {
          if (!cfg.switches.enableVideo) {
            this.logger.info('视频模块开关已关闭，跳过当前视频节点');
            advanceToNext = true;
          } else {
            this.transitionTo('VIDEO_PLAYING', '正在学习视频任务');
            this.activeAbortController = new AbortController();
            const videoRes = await this.adapter.handleVideo({
              allowSafePlaybackRate: cfg.switches.allowSafePlaybackRate,
              preferredPlaybackRate: cfg.switches.preferredPlaybackRate,
              signal: this.activeAbortController.signal,
              onHeartbeat: (ratio, info) => {
                if (!isAlive()) return;
                this.touchHeartbeat();
                this.videoProgress = info ?? {
                  currentTimeSec: 0,
                  durationSec: 0,
                  percent: Math.round(ratio * 100),
                  playbackRate: 1,
                  paused: false,
                };
                this.lastAction = info
                  ? `视频播放 ${info.percent}% (${Math.floor(info.currentTimeSec)}s / ${Math.floor(info.durationSec)}s)`
                  : `视频播放进度 ${Math.round(ratio * 100)}%`;
                void this.deps.pushStatusFn(this.getStatus());
              },
            });
            this.activeAbortController = null;
            this.videoProgress = undefined;

            if (!isAlive()) break;
            if (this.paused) continue;

            if (this.watchdogTriggeredReason) {
              pendingRecovery = {
                failedStep: 'handleVideo',
                errorMessage: this.watchdogTriggeredReason,
                expectedSelectorKey: `${this.adapter.platform}.videoPlayer`,
              };
              this.watchdogTriggeredReason = null;
            } else if (videoRes.success) {
              this.consecutiveHealingCount = 0;
              this.nonHealingRetryCount = 0;
              const hasMoreOnPage = (await this.adapter.hasRemainingTasksOnCurrentPage?.()) ?? false;
              if (hasMoreOnPage && this.sameCardSubtaskCount < 10) {
                this.sameCardSubtaskCount++;
                this.logger.info('当前页面仍有未完成的任务点，继续处理本页剩余任务');
                await sleep(this.deps.stepDelayMs);
                continue;
              }
              advanceToNext = true;
            } else if (videoRes.needsSelfHealing) {
              pendingRecovery = {
                failedStep: 'handleVideo',
                errorMessage: videoRes.message,
                expectedSelectorKey: videoRes.failedSelectorKey,
              };
            } else {
              pendingRecovery = {
                failedStep: 'handleVideo',
                errorMessage: videoRes.message,
              };
            }
          }
        } else if (taskType === 'QUIZ') {
          if (!cfg.switches.enableQuiz) {
            this.logger.info('答题模块开关已关闭，跳过当前测验节点');
            advanceToNext = true;
          } else {
            this.transitionTo('QUIZ_SOLVING', '正在提取并解答测验题');
            try {
              const questions = await this.adapter.extractQuiz();
              if (!isAlive()) break;
              if (questions.length === 0) {
                pendingRecovery = {
                  failedStep: 'extractQuiz',
                  errorMessage: '检测到测验页面但未提取到有效题目',
                };
              } else {
                let solved: QuizSolveResult;
                this.apiCallInFlight = true;
                try {
                  solved = await this.deps.quizSolverDetailedFn(questions, this.adapter.platform);
                } finally {
                  this.apiCallInFlight = false;
                }
                if (!isAlive()) break;
                this.touchHeartbeat();

                const effectiveDryRun = cfg.switches.debugDryRun || solved.degradedOnEncryptedFont;
                if (solved.degradedOnEncryptedFont) {
                  this.logger.warn(
                    '检测到学习通加密字体 (.font-cxsecret)，但当前未配置可用的视觉模型，已自动转为【仅填写不交】以防止乱码误提交！请在 API 配置中补充视觉模型（如 Qwen-VL / GLM-4V / Gemini）。',
                  );
                }

                const fillRes = await this.adapter.fillQuiz(solved.answers, {
                  dryRun: effectiveDryRun,
                });

                if (fillRes.success) {
                  this.consecutiveHealingCount = 0;
                  this.nonHealingRetryCount = 0;
                  if (effectiveDryRun) {
                    const msg = solved.degradedOnEncryptedFont
                      ? '检测到加密字体且无可用视觉模型：已暂停自动提交，请核对或补充视觉通道'
                      : fillRes.message;
                    this.logger.info('测验已填写但未提交，等待人工核对或恢复', {
                      degradedOnEncryptedFont: solved.degradedOnEncryptedFont,
                    });
                    this.pause();
                    await this.emitStatus(msg);
                    continue;
                  }
                  const hasMoreOnPage =
                    (await this.adapter.hasRemainingTasksOnCurrentPage?.()) ?? false;
                  if (hasMoreOnPage && this.sameCardSubtaskCount < 10) {
                    this.sameCardSubtaskCount++;
                    this.logger.info('当前页面仍有未完成的任务点，继续处理本页剩余任务');
                    await sleep(this.deps.stepDelayMs);
                    continue;
                  }
                  advanceToNext = true;
                } else if (fillRes.needsSelfHealing) {
                  pendingRecovery = {
                    failedStep: 'fillQuiz',
                    errorMessage: fillRes.message,
                    expectedSelectorKey: fillRes.failedSelectorKey,
                  };
                } else {
                  pendingRecovery = {
                    failedStep: 'fillQuiz',
                    errorMessage: fillRes.message,
                  };
                }
              }
            } catch (err) {
              if (!isAlive()) break;
              pendingRecovery = {
                failedStep: 'QUIZ_SOLVING',
                errorMessage: err instanceof Error ? err.message : String(err),
              };
            }
          }
        } else if (taskType === 'VOICE') {
          if (!cfg.switches.enableVoice) {
            this.logger.info('口语模块开关已关闭，跳过当前口语节点');
            advanceToNext = true;
          } else {
            this.transitionTo('VOICE_SOLVING', '正在生成口语语音并注入虚拟麦克风');
            try {
              const synthesizer = this.deps.voiceSynthFactory('en');
              let voiceRes: Awaited<ReturnType<ILearningAdapter['handleVoiceTask']>>;
              this.apiCallInFlight = true;
              try {
                voiceRes = await this.adapter.handleVoiceTask(synthesizer, {
                  dryRun: cfg.switches.debugDryRun,
                });
              } finally {
                this.apiCallInFlight = false;
              }
              if (!isAlive()) break;
              this.touchHeartbeat();

              if (voiceRes.success) {
                this.consecutiveHealingCount = 0;
                this.nonHealingRetryCount = 0;
                if (cfg.switches.debugDryRun) {
                  this.pause();
                  await this.emitStatus(voiceRes.message);
                  continue;
                }
                advanceToNext = true;
              } else if (voiceRes.needsSelfHealing) {
                pendingRecovery = {
                  failedStep: 'handleVoiceTask',
                  errorMessage: voiceRes.message,
                  expectedSelectorKey: voiceRes.failedSelectorKey,
                };
              } else {
                advanceToNext = true;
              }
            } catch (err) {
              if (!isAlive()) break;
              pendingRecovery = {
                failedStep: 'VOICE_SOLVING',
                errorMessage: err instanceof Error ? err.message : String(err),
              };
            }
          }
        } else if (taskType === 'READING') {
          this.logger.info('当前为阅读/非交互任务节点，短暂停留后进入下一节');
          await sleep(Math.min(this.deps.stepDelayMs, 1200));
          advanceToNext = true;
        } else {
          pendingRecovery = {
            failedStep: 'detectTaskType',
            errorMessage: '未能识别当前页面的学习任务类型 (UNKNOWN)',
          };
        }

        // 执行双模态自愈及熔断控制
        if (pendingRecovery && isAlive()) {
          const recoveryResult = await this.handleRecovery(pendingRecovery, cfg);
          if (!isAlive() || recoveryResult === 'HALT') {
            break;
          }
          if (recoveryResult === 'SKIP') {
            advanceToNext = true;
          } else {
            // 'RETRY_CURRENT'
            await sleep(this.deps.stepDelayMs);
            continue;
          }
        }

        // 切换至下一课程节点
        if (advanceToNext && isAlive()) {
          this.transitionTo('NAVIGATING', '正在进入下一个学习节点');
          const nextNode = await this.adapter.enterNextNode(this.currentNode);
          if (!isAlive()) break;
          if (!nextNode) {
            this.completedNodes = Math.max(this.completedNodes, this.totalNodes);
            this.transitionTo('COMPLETED', '全部可识别学习任务已完成');
            this.logger.info('全部课程节点处理完成');
            break;
          }
          this.currentNode = nextNode;
          this.completedNodes++;
          if (this.totalNodes < this.completedNodes) {
            this.totalNodes = this.completedNodes;
          }
          this.consecutiveHealingCount = 0;
          this.currentNodeHealingCount = 0;
          this.nonHealingRetryCount = 0;
          this.sameCardSubtaskCount = 0;
          await this.emitStatus(`已进入节点：${nextNode.title}`);
          await sleep(this.deps.stepDelayMs);
        }
      }
    } catch (err) {
      if (!isAlive()) return;
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error('FSM 主循环发生未捕获异常', { error: msg });
      this.lastError = msg;
      this.transitionTo('IDLE', '引擎因异常安全停止');
    }
  }

  private async handleRecovery(
    pending: PendingRecovery,
    cfg: ExtensionConfig,
  ): Promise<'RETRY_CURRENT' | 'SKIP' | 'HALT'> {
    this.transitionTo('RECOVERING', `自愈诊断中: ${pending.failedStep}`);

    if (!cfg.switches.enableSelfHealing) {
      this.nonHealingRetryCount++;
      const maxRetries = Math.max(1, cfg.healing.maxConsecutiveRetries);
      if (this.nonHealingRetryCount <= maxRetries) {
        this.logger.warn('任务加载或执行异常（自愈已关闭），等待后重试当前节点', {
          attempt: this.nonHealingRetryCount,
          maxRetries,
          failedStep: pending.failedStep,
          error: pending.errorMessage,
        });
        this.lastError = pending.errorMessage;
        await sleep(Math.min(this.deps.stepDelayMs * 3, 4000));
        return 'RETRY_CURRENT';
      }

      this.logger.error(
        '当前节点多次加载或执行失败（双模态自愈已关闭），已安全停止以防跳过未完成任务点',
        {
          failedStep: pending.failedStep,
          error: pending.errorMessage,
        },
      );
      this.lastError = pending.errorMessage;
      this.transitionTo('IDLE', '任务加载/执行失败，已安全停止（未跳过任务点）');
      return 'HALT';
    }

    this.consecutiveHealingCount++;
    this.currentNodeHealingCount++;

    if (this.consecutiveHealingCount > cfg.healing.maxConsecutiveRetries) {
      const haltMsg = `达到最大连续自愈次数上限 (${cfg.healing.maxConsecutiveRetries})，安全停止以防死循环与 Token 耗尽`;
      this.logger.error(haltMsg, { lastFailure: pending.errorMessage });
      this.lastError = haltMsg;
      this.transitionTo('IDLE', haltMsg);
      return 'HALT';
    }

    if (this.currentNodeHealingCount > cfg.healing.maxPerNodeRetries) {
      this.logger.error('单节点自愈次数超限，已安全停止以防跳过未完成任务点', {
        node: this.currentNode?.title,
        limit: cfg.healing.maxPerNodeRetries,
      });
      this.lastError = pending.errorMessage;
      this.transitionTo('IDLE', '单节点重试超限，已安全停止（未跳过任务点）');
      return 'HALT';
    }

    const outcome = await this.deps.healingFn({
      platform: this.adapter.platform,
      fsmState: 'RECOVERING',
      failedStep: pending.failedStep,
      errorMessage: pending.errorMessage,
      expectedSelectorKey: pending.expectedSelectorKey,
      attempt: this.consecutiveHealingCount,
    });

    if (!outcome.recovered) {
      this.lastError = outcome.error ?? pending.errorMessage;
      this.logger.warn('本次双模态自愈未成功恢复', {
        attempt: this.consecutiveHealingCount,
        error: this.lastError,
      });
      return 'RETRY_CURRENT';
    }

    if (outcome.actionTaken?.action === 'skip') {
      return 'SKIP';
    }

    return 'RETRY_CURRENT';
  }
}
