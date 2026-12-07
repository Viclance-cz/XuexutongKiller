import { describe, expect, test } from 'bun:test';
import { generateRandomQuizAnswer, parseQuizAnswersJson } from '../src/content/aiSolver';
import { LearningEngine } from '../src/content/engine';
import { parseHealingAction } from '../src/content/selfHealing';
import type {
  CourseNode,
  EngineRuntimeStatus,
  ExtensionConfig,
  ILearningAdapter,
  QuizQuestion,
  TaskType,
} from '../src/types/contracts';
import { createDefaultConfig } from '../src/utils/storage';

function makeTestConfig(overrides?: Partial<ExtensionConfig['switches']>): ExtensionConfig {
  const cfg = createDefaultConfig();
  cfg.onboardingCompleted = true;
  cfg.switches = {
    ...cfg.switches,
    masterEnabled: true,
    ...overrides,
  };
  cfg.healing = {
    maxConsecutiveRetries: 2,
    maxPerNodeRetries: 3,
    watchdogTimeoutMs: 10000,
  };
  return cfg;
}

describe('parseHealingAction', () => {
  test('parses fenced markdown JSON and hotPatch payload', () => {
    const raw = `以下是恢复建议：
\`\`\`json
{
  "action": "click",
  "xczId": 12,
  "reason": "关闭遮挡弹窗并更新定位器",
  "hotPatch": {
    "selectorKey": "chaoxing.nextButton",
    "newSelector": "#new-next-btn",
    "framePath": [0]
  }
}
\`\`\``;
    const parsed = parseHealingAction(raw);
    expect(parsed).not.toBeNull();
    expect(parsed?.action).toBe('click');
    expect(parsed?.xczId).toBe(12);
    expect(parsed?.hotPatch?.selectorKey).toBe('chaoxing.nextButton');
    expect(parsed?.hotPatch?.newSelector).toBe('#new-next-btn');
    expect(parsed?.hotPatch?.framePath).toEqual([0]);
  });

  test('rejects invalid action names and missing xczId for click/input', () => {
    expect(parseHealingAction('{"action":"eval","reason":"bad"}')).toBeNull();
    expect(parseHealingAction('{"action":"click","reason":"missing id"}')).toBeNull();
    expect(parseHealingAction('{"action":"input","xczId":3,"reason":"missing text"}')).toBeNull();
    expect(parseHealingAction('{"action":"scroll","reason":"ok"}')?.scrollDeltaY).toBe(400);
  });
});

describe('parseQuizAnswersJson', () => {
  test('parses fenced answers object and normalizes uppercase labels', () => {
    const questions: QuizQuestion[] = [
      {
        id: 'q1',
        index: 1,
        type: 'single_choice',
        stem: '1+1=?',
        options: [
          { label: 'A', text: 'A. 1' },
          { label: 'B', text: 'B. 2' },
        ],
      },
      {
        id: 'q2',
        index: 2,
        type: 'fill_blank',
        stem: 'Capital of China?',
        options: [],
        blankCount: 1,
      },
    ];
    const raw = `\`\`\`json
{
  "answers": [
    { "questionId": "q1", "selectedLabels": ["b"] },
    { "questionId": "q2", "textAnswers": [" Beijing "] }
  ]
}
\`\`\``;
    const parsed = parseQuizAnswersJson(raw, questions);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]?.selectedLabels).toEqual(['B']);
    expect(parsed[1]?.textAnswers).toEqual(['Beijing']);

    const verboseRaw = '{"answers":[{"questionId":"q1","selectedLabels":["C. 國","D"]}]}';
    const verboseParsed = parseQuizAnswersJson(verboseRaw, questions);
    expect(verboseParsed[0]?.selectedLabels).toEqual(['C']);

    const compactRaw = '{"a":[{"id":"q1","s":["b"]},{"id":"q2","t":[" 北京 "]}]}';
    const compactParsed = parseQuizAnswersJson(compactRaw, questions);
    expect(compactParsed[0]?.selectedLabels).toEqual(['B']);
    expect(compactParsed[1]?.textAnswers).toEqual(['北京']);

    expect(() => parseQuizAnswersJson('', questions)).toThrow();
  });
});

describe('generateRandomQuizAnswer', () => {
  test('generates type-valid random answers for single, multi, fill-blank, and summary tasks', () => {
    const single = generateRandomQuizAnswer({
      id: 's1',
      index: 1,
      type: 'single_choice',
      stem: 'Pick one',
      options: [
        { label: 'A', text: 'A. One' },
        { label: 'B', text: 'B. Two' },
      ],
    });
    expect(single.selectedLabels).toHaveLength(1);
    expect(['A', 'B']).toContain(single.selectedLabels![0]!);

    const multi = generateRandomQuizAnswer({
      id: 'm1',
      index: 2,
      type: 'multiple_choice',
      stem: 'Pick many',
      options: [
        { label: 'A', text: 'A' },
        { label: 'B', text: 'B' },
        { label: 'C', text: 'C' },
        { label: 'D', text: 'D' },
      ],
    });
    expect(multi.selectedLabels!.length).toBeGreaterThanOrEqual(2);
    expect(multi.selectedLabels!.length).toBeLessThanOrEqual(3);

    const blank = generateRandomQuizAnswer({
      id: 'b1',
      index: 3,
      type: 'fill_blank',
      stem: 'Fill two',
      options: [],
      blankCount: 2,
    });
    expect(blank.textAnswers).toHaveLength(2);
    expect(blank.textAnswers!.every((t) => t.trim().length > 0)).toBe(true);

    const openEnded = generateRandomQuizAnswer({
      id: 'o1',
      index: 4,
      type: 'short_answer',
      stem: 'The general idea:',
      options: [],
      blankCount: 1,
    });
    expect(openEnded.textAnswers).toHaveLength(1);
    expect(openEnded.textAnswers![0]!.length).toBeGreaterThan(20);
  });
});

describe('LearningEngine FSM', () => {
  test('runs VIDEO -> NAVIGATING -> QUIZ -> COMPLETED happy path', async () => {
    const transitions: string[] = [];
    let currentStep = 0;
    const nodes: CourseNode[] = [
      { id: 'n1', title: '1.1 视频', platform: 'chaoxing', taskType: 'VIDEO', status: 'in_progress' },
      { id: 'n2', title: '1.2 测验', platform: 'chaoxing', taskType: 'QUIZ', status: 'pending' },
    ];
    const stepTypes: TaskType[] = ['VIDEO', 'QUIZ'];
    let fillDryRunObserved: boolean | undefined;

    const mockAdapter: ILearningAdapter = {
      platform: 'chaoxing',
      matches: () => true,
      scanNodes: async () => nodes,
      enterNextNode: async () => {
        currentStep++;
        return nodes[currentStep] ?? null;
      },
      detectTaskType: async () => stepTypes[currentStep] ?? 'UNKNOWN',
      handleVideo: async () => ({ success: true, message: '视频完成' }),
      extractQuiz: async () => [
        {
          id: 'q1',
          index: 1,
          type: 'single_choice',
          stem: 'Test?',
          options: [{ label: 'A', text: 'A. Yes' }],
        },
      ],
      fillQuiz: async (_answers, opts) => {
        fillDryRunObserved = opts.dryRun;
        return { success: true, message: '测验完成' };
      },
    };

    const engine = new LearningEngine(mockAdapter, {
      getConfigFn: async () => makeTestConfig({ debugDryRun: false }),
      subscribeConfigFn: () => () => undefined,
      quizSolverFn: async (qs) =>
        qs.map((q) => ({
          questionId: q.id,
          type: q.type,
          selectedLabels: ['A'],
        })),
      pushStatusFn: async (s: EngineRuntimeStatus) => {
        transitions.push(s.state);
      },
      clearAnchorsFn: () => undefined,
      stepDelayMs: 5,
      watchdogPollMs: 1000,
    });

    await engine.start();
    const finalStatus = engine.getStatus();
    expect(finalStatus.state).toBe('COMPLETED');
    expect(fillDryRunObserved).toBe(false);
    expect(transitions).toContain('VIDEO_PLAYING');
    expect(transitions).toContain('QUIZ_SOLVING');
    expect(transitions).toContain('NAVIGATING');
    expect(transitions[transitions.length - 1]).toBe('COMPLETED');
  });

  test('respects modular switches by skipping disabled video task', async () => {
    let handleVideoCalled = false;
    let enteredNext = false;

    const mockAdapter: ILearningAdapter = {
      platform: 'unipus',
      matches: () => true,
      scanNodes: async () => [],
      enterNextNode: async () => {
        enteredNext = true;
        return null;
      },
      detectTaskType: async () => 'VIDEO',
      handleVideo: async () => {
        handleVideoCalled = true;
        return { success: true, message: 'ok' };
      },
      extractQuiz: async () => [],
      fillQuiz: async () => ({ success: true, message: 'ok' }),
    };

    const engine = new LearningEngine(mockAdapter, {
      getConfigFn: async () => makeTestConfig({ enableVideo: false }),
      subscribeConfigFn: () => () => undefined,
      pushStatusFn: async () => undefined,
      clearAnchorsFn: () => undefined,
      stepDelayMs: 5,
    });

    await engine.start();
    expect(handleVideoCalled).toBe(false);
    expect(enteredNext).toBe(true);
    expect(engine.getStatus().state).toBe('COMPLETED');
  });

  test('triggers circuit breaker and halts cleanly in IDLE after maxConsecutiveRetries', async () => {
    let healingAttempts = 0;

    const mockAdapter: ILearningAdapter = {
      platform: 'chaoxing',
      matches: () => true,
      scanNodes: async () => [],
      enterNextNode: async () => null,
      detectTaskType: async () => 'VIDEO',
      handleVideo: async () => ({
        success: false,
        needsSelfHealing: true,
        failedSelectorKey: 'chaoxing.videoPlayer',
        message: '播放器未找到',
      }),
      extractQuiz: async () => [],
      fillQuiz: async () => ({ success: true, message: 'ok' }),
    };

    const engine = new LearningEngine(mockAdapter, {
      getConfigFn: async () => makeTestConfig(),
      subscribeConfigFn: () => () => undefined,
      healingFn: async () => {
        healingAttempts++;
        return {
          recovered: false,
          degradedToTextOnly: false,
          error: 'DOM未变化',
        };
      },
      pushStatusFn: async () => undefined,
      clearAnchorsFn: () => undefined,
      stepDelayMs: 5,
    });

    await engine.start();
    const status = engine.getStatus();
    expect(healingAttempts).toBe(2);
    expect(status.state).toBe('IDLE');
    expect(status.lastError).toContain('最大连续自愈次数上限');
  });

  test('skips already-completed task immediately and records live videoProgress', async () => {
    let handleVideoCalls = 0;
    let currentStep = 0;
    const observedVideoPercents: number[] = [];

    const mockAdapter: ILearningAdapter = {
      platform: 'chaoxing',
      matches: () => true,
      scanNodes: async () => [
        { id: 'n1', title: '视频1(已完成)', platform: 'chaoxing', taskType: 'VIDEO', status: 'in_progress' },
        { id: 'n2', title: '视频2(播放中)', platform: 'chaoxing', taskType: 'VIDEO', status: 'pending' },
      ],
      enterNextNode: async () => {
        currentStep++;
        return currentStep === 1
          ? { id: 'n2', title: '视频2(播放中)', platform: 'chaoxing', taskType: 'VIDEO', status: 'in_progress' }
          : null;
      },
      detectTaskType: async () => 'VIDEO',
      isCurrentTaskCompleted: async () => currentStep === 0,
      handleVideo: async (opts) => {
        handleVideoCalls++;
        opts.onHeartbeat?.(0.45, {
          currentTimeSec: 45,
          durationSec: 100,
          percent: 45,
          playbackRate: 1,
          paused: false,
        });
        return { success: true, message: 'done' };
      },
      extractQuiz: async () => [],
      fillQuiz: async () => ({ success: true, message: 'ok' }),
    };

    const engine = new LearningEngine(mockAdapter, {
      getConfigFn: async () => makeTestConfig(),
      subscribeConfigFn: () => () => undefined,
      pushStatusFn: async (s) => {
        if (s.progress.videoProgress) {
          observedVideoPercents.push(s.progress.videoProgress.percent);
        }
      },
      clearAnchorsFn: () => undefined,
      stepDelayMs: 5,
    });

    await engine.start();
    expect(handleVideoCalls).toBe(1);
    expect(observedVideoPercents).toContain(45);
    expect(engine.getStatus().state).toBe('COMPLETED');
    expect(engine.getStatus().progress.videoProgress).toBeUndefined();
  });

  test('forces dryRun and pauses safely when encrypted font degrades without Vision LLM', async () => {
    let observedDryRun: boolean | undefined;

    const mockAdapter: ILearningAdapter = {
      platform: 'chaoxing',
      matches: () => true,
      scanNodes: async () => [],
      enterNextNode: async () => null,
      detectTaskType: async () => 'QUIZ',
      isCurrentTaskCompleted: async () => false,
      handleVideo: async () => ({ success: true, message: 'ok' }),
      extractQuiz: async () => [
        {
          id: 'q1',
          index: 1,
          type: 'single_choice',
          stem: 'encrypted',
          options: [{ label: 'A', text: 'A. 團' }],
          hasEncryptedFontSuspect: true,
        },
      ],
      fillQuiz: async (_answers, opts) => {
        observedDryRun = opts.dryRun;
        return { success: true, message: 'filled only' };
      },
    };

    const engine = new LearningEngine(mockAdapter, {
      getConfigFn: async () => makeTestConfig({ debugDryRun: false }),
      subscribeConfigFn: () => () => undefined,
      quizSolverDetailedFn: async () => ({
        answers: [{ questionId: 'q1', type: 'single_choice', selectedLabels: ['A'] }],
        degradedOnEncryptedFont: true,
        routeUsed: 'text',
      }),
      pushStatusFn: async () => undefined,
      clearAnchorsFn: () => undefined,
      stepDelayMs: 5,
    });

    const startPromise = engine.start();
    // Wait briefly for pause state, then stop cleanly
    await new Promise((r) => setTimeout(r, 30));
    expect(observedDryRun).toBe(true);
    engine.stop('test end');
    await startPromise;
  });

  test('does not trigger watchdog during active LLM quizSolverDetailedFn call', async () => {
    let healingCalls = 0;

    const mockAdapter: ILearningAdapter = {
      platform: 'chaoxing',
      matches: () => true,
      scanNodes: async () => [],
      enterNextNode: async () => null,
      detectTaskType: async () => 'QUIZ',
      isCurrentTaskCompleted: async () => false,
      handleVideo: async () => ({ success: true, message: 'ok' }),
      extractQuiz: async () => [
        {
          id: 'q1',
          index: 1,
          type: 'single_choice',
          stem: 'Slow LLM test?',
          options: [{ label: 'A', text: 'A. Yes' }],
        },
      ],
      fillQuiz: async () => ({ success: true, message: 'done' }),
    };

    const cfg = makeTestConfig({ debugDryRun: false });
    cfg.healing.watchdogTimeoutMs = 40;

    const engine = new LearningEngine(mockAdapter, {
      getConfigFn: async () => cfg,
      subscribeConfigFn: () => () => undefined,
      quizSolverDetailedFn: async (qs) => {
        await new Promise((r) => setTimeout(r, 90));
        return {
          answers: qs.map((q) => ({
            questionId: q.id,
            type: q.type,
            selectedLabels: ['A'],
          })),
          degradedOnEncryptedFont: false,
          routeUsed: 'text',
        };
      },
      healingFn: async () => {
        healingCalls++;
        return { recovered: false, degradedToTextOnly: false, error: 'unexpected' };
      },
      pushStatusFn: async () => undefined,
      clearAnchorsFn: () => undefined,
      stepDelayMs: 5,
      watchdogPollMs: 15,
    });

    await engine.start();
    expect(healingCalls).toBe(0);
    expect(engine.getStatus().state).toBe('COMPLETED');
  });

  test('retries slow-loading quiz when enableSelfHealing is false and completes without skipping', async () => {
    let extractCalls = 0;
    let fillCalls = 0;

    const mockAdapter: ILearningAdapter = {
      platform: 'chaoxing',
      matches: () => true,
      scanNodes: async () => [],
      enterNextNode: async () => null,
      detectTaskType: async () => 'QUIZ',
      isCurrentTaskCompleted: async () => false,
      handleVideo: async () => ({ success: true, message: 'ok' }),
      extractQuiz: async () => {
        extractCalls++;
        if (extractCalls === 1) return [];
        return [
          {
            id: 'q1',
            index: 1,
            type: 'single_choice',
            stem: 'Slow network question',
            options: [{ label: 'A', text: 'A. Option' }],
          },
        ];
      },
      fillQuiz: async () => {
        fillCalls++;
        return { success: true, message: 'submitted' };
      },
    };

    const engine = new LearningEngine(mockAdapter, {
      getConfigFn: async () => makeTestConfig({ enableSelfHealing: false, debugDryRun: false }),
      subscribeConfigFn: () => () => undefined,
      quizSolverDetailedFn: async (qs) => ({
        answers: qs.map((q) => ({ questionId: q.id, type: q.type, selectedLabels: ['A'] })),
        degradedOnEncryptedFont: false,
        routeUsed: 'text',
      }),
      pushStatusFn: async () => undefined,
      clearAnchorsFn: () => undefined,
      stepDelayMs: 5,
    });

    await engine.start();
    expect(extractCalls).toBe(2);
    expect(fillCalls).toBe(1);
    expect(engine.getStatus().state).toBe('COMPLETED');
  });

  test('halts cleanly instead of skipping unfinished node when enableSelfHealing is false', async () => {
    let enterNextCalls = 0;
    let extractCalls = 0;

    const mockAdapter: ILearningAdapter = {
      platform: 'chaoxing',
      matches: () => true,
      scanNodes: async () => [],
      enterNextNode: async () => {
        enterNextCalls++;
        return null;
      },
      detectTaskType: async () => 'QUIZ',
      isCurrentTaskCompleted: async () => false,
      handleVideo: async () => ({ success: true, message: 'ok' }),
      extractQuiz: async () => {
        extractCalls++;
        return [];
      },
      fillQuiz: async () => ({ success: true, message: 'ok' }),
    };

    const engine = new LearningEngine(mockAdapter, {
      getConfigFn: async () => makeTestConfig({ enableSelfHealing: false, debugDryRun: false }),
      subscribeConfigFn: () => () => undefined,
      pushStatusFn: async () => undefined,
      clearAnchorsFn: () => undefined,
      stepDelayMs: 5,
    });

    await engine.start();
    expect(extractCalls).toBe(3); // 1 initial + 2 retries (maxConsecutiveRetries: 2)
    expect(enterNextCalls).toBe(0);
    expect(engine.getStatus().state).toBe('IDLE');
  });

  test('completes remaining tasks on same page before advancing to next node', async () => {
    let stepIndex = 0;
    let enterNextCalls = 0;

    const mockAdapter: ILearningAdapter = {
      platform: 'chaoxing',
      matches: () => true,
      scanNodes: async () => [],
      enterNextNode: async () => {
        enterNextCalls++;
        return null;
      },
      detectTaskType: async () => (stepIndex === 0 ? 'VIDEO' : 'QUIZ'),
      isCurrentTaskCompleted: async () => false,
      hasRemainingTasksOnCurrentPage: async () => stepIndex === 1,
      handleVideo: async () => {
        stepIndex = 1;
        return { success: true, message: 'video done' };
      },
      extractQuiz: async () => [
        {
          id: 'q1',
          index: 1,
          type: 'single_choice',
          stem: 'Same page quiz',
          options: [{ label: 'A', text: 'A. Yes' }],
        },
      ],
      fillQuiz: async () => {
        stepIndex = 2;
        return { success: true, message: 'quiz done' };
      },
    };

    const engine = new LearningEngine(mockAdapter, {
      getConfigFn: async () => makeTestConfig({ debugDryRun: false }),
      subscribeConfigFn: () => () => undefined,
      quizSolverDetailedFn: async (qs) => ({
        answers: qs.map((q) => ({ questionId: q.id, type: q.type, selectedLabels: ['A'] })),
        degradedOnEncryptedFont: false,
        routeUsed: 'text',
      }),
      pushStatusFn: async () => undefined,
      clearAnchorsFn: () => undefined,
      stepDelayMs: 5,
    });

    await engine.start();
    expect(stepIndex).toBe(2);
    expect(enterNextCalls).toBe(1);
    expect(engine.getStatus().state).toBe('COMPLETED');
  });
});
