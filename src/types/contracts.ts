/**
 * Viclance的无敌学习助手 — 全局类型契约 (Single Source of Truth)
 * 所有 Worker（Phase 1 ~ Phase 5）必须严格遵守本文件定义的接口、消息协议与数据结构。
 */

// ============================================================================
// 1. 全局常量与预设配置
// ============================================================================

export const XCZ_ANCHOR_ATTR = 'data-xcz-id' as const;
export const BRIDGE_NAMESPACE = '__XCZ_LEARNING_ASSISTANT__' as const;

export const STORAGE_KEYS = {
  CONFIG: 'xcz_config',
  RUNTIME_STATUS: 'xcz_runtime_status',
  DYNAMIC_SELECTORS: 'xcz_dynamic_selectors',
  QUIZ_CACHE: 'xcz_quiz_cache',
} as const;

export type ProviderPresetId = 'deepseek' | 'gemini' | 'glm' | 'custom';

export interface ProviderPresetMeta {
  readonly id: ProviderPresetId;
  readonly label: string;
  readonly baseUrl: string;
  readonly defaultModel: string;
  readonly supportsVision: boolean;
  readonly description: string;
}

export const PROVIDER_PRESETS: Readonly<Record<ProviderPresetId, ProviderPresetMeta>> = {
  deepseek: {
    id: 'deepseek',
    label: 'DeepSeek 官方预设',
    baseUrl: 'https://api.deepseek.com',
    defaultModel: 'deepseek-chat',
    supportsVision: false,
    description: '高性价比纯文本答题与口语文本生成（视觉自愈将自动路由至 Vision 通道）',
  },
  gemini: {
    id: 'gemini',
    label: 'Gemini 官方预设',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    defaultModel: 'gemini-3.5-flash-lite',
    supportsVision: true,
    description: '原生多模态，单 Key 同时胜任文本答题与双模态视觉自愈',
  },
  glm: {
    id: 'glm',
    label: 'GLM (火山方舟预设)',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3/responses',
    defaultModel: 'glm-5-3-flash-260828',
    supportsVision: true,
    description: '火山方舟 GLM 多模态预设（默认 glm-5-3-flash-260828，支持 Responses API 文本与视觉自愈）',
  },
  custom: {
    id: 'custom',
    label: '自定义 OpenAI 兼容端点',
    baseUrl: '',
    defaultModel: '',
    supportsVision: false,
    description: '兼容任意 OpenAI Chat Completions 协议的自建或第三方中转服务',
  },
};

// ============================================================================
// 2. 配置与通道策略契约
// ============================================================================

export interface ChannelConfig {
  preset: ProviderPresetId;
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
}

export interface VisionChannelConfig extends ChannelConfig {
  /** 是否启用视觉通道；关闭或未填 Key 时自愈自动降级为仅发送精简 DOM 给 textLLM */
  enabled: boolean;
  /** 为 true 时直接复用 textLLM 的配置与密钥（适用于 Gemini 等多模态主通道） */
  reuseTextChannel: boolean;
}

export type TtsProviderType = 'edge' | 'custom';

export interface TtsConfig {
  provider: TtsProviderType;
  edgeVoice: string;
  edgeRate: string;
  customBaseUrl?: string;
  customApiKey?: string;
  customModel?: string;
  customVoice?: string;
}

export interface AutomationSwitches {
  /** 一键全自动托管总开关 */
  masterEnabled: boolean;
  /** 调试模式：只填写答案或预览口语，不执行最终提交 */
  debugDryRun: boolean;
  /** 模块化开关：视频学习 */
  enableVideo: boolean;
  /** 模块化开关：客观题作答 */
  enableQuiz: boolean;
  /** 模块化开关：口语虚拟麦克风辅助 */
  enableVoice: boolean;
  /** 模块化开关：双模态异常自愈 */
  enableSelfHealing: boolean;
  /** 是否允许用户在检测到原生倍速控件可用时手动开启安全倍速（默认 false，强制 1x） */
  allowSafePlaybackRate: boolean;
  /** 用户在安全范围内选择的目标倍速（仅 allowSafePlaybackRate=true 且原生控件支持时生效） */
  preferredPlaybackRate: number;
}

export interface SelfHealingLimits {
  /** 单次连续自愈最大尝试次数（防死循环与 Token 耗尽） */
  maxConsecutiveRetries: number;
  /** 单个节点累计自愈上限 */
  maxPerNodeRetries: number;
  /** FSM 状态看门狗超时阈值（毫秒） */
  watchdogTimeoutMs: number;
}

export interface ExtensionConfig {
  version: 1;
  onboardingCompleted: boolean;
  textLLM: ChannelConfig;
  visionLLM: VisionChannelConfig;
  tts: TtsConfig;
  switches: AutomationSwitches;
  healing: SelfHealingLimits;
}

// ============================================================================
// 3. FSM 状态机、平台与任务契约
// ============================================================================

export type PlatformId = 'chaoxing' | 'unipus' | 'unknown';

export type FsmState =
  | 'IDLE'
  | 'NAVIGATING'
  | 'VIDEO_PLAYING'
  | 'QUIZ_SOLVING'
  | 'VOICE_SOLVING'
  | 'RECOVERING'
  | 'COMPLETED';

export type TaskType = 'VIDEO' | 'QUIZ' | 'VOICE' | 'READING' | 'UNKNOWN';

export type NodeStatus = 'pending' | 'in_progress' | 'completed' | 'skipped' | 'failed';

export interface CourseNode {
  id: string;
  title: string;
  platform: PlatformId;
  taskType: TaskType;
  status: NodeStatus;
  url?: string;
  selectorHint?: string;
  chapterIndex?: number;
  nodeIndex?: number;
}

export interface VideoProgressInfo {
  currentTimeSec: number;
  durationSec: number;
  percent: number;
  playbackRate: number;
  paused: boolean;
}

export interface RuntimeProgress {
  completedNodes: number;
  totalNodes: number;
  currentNodeId?: string;
  currentNodeTitle?: string;
  currentTaskType?: TaskType;
  videoProgress?: VideoProgressInfo;
}

export interface EngineRuntimeStatus {
  state: FsmState;
  platform: PlatformId;
  tabId?: number;
  pageUrl?: string;
  progress: RuntimeProgress;
  consecutiveHealingCount: number;
  lastError?: string;
  lastAction?: string;
  updatedAt: number;
}

// ============================================================================
// 4. 答题与口语任务契约
// ============================================================================

export type QuizQuestionType =
  | 'single_choice'
  | 'multiple_choice'
  | 'true_false'
  | 'fill_blank'
  | 'short_answer'
  | 'unknown';

export interface QuizOption {
  label: string;
  text: string;
  xczId?: number;
  selector?: string;
}

export interface QuizQuestion {
  id: string;
  index: number;
  type: QuizQuestionType;
  stem: string;
  options: QuizOption[];
  blankCount?: number;
  /** 若检测到疑似加密字体乱码，标记为 true 以触发双模态视觉识图 */
  hasEncryptedFontSuspect?: boolean;
  rawContainerSelector?: string;
}

export interface QuizAnswer {
  questionId: string;
  type: QuizQuestionType;
  /** 选择题/判断题选中的 option label 或索引；填空/简答为对应文本数组 */
  selectedLabels?: string[];
  textAnswers?: string[];
  confidence?: number;
  reasoning?: string;
}

export interface VoiceTaskPayload {
  taskId: string;
  promptText: string;
  referenceText?: string;
  minDurationSec?: number;
  maxDurationSec?: number;
  recordButtonSelector?: string;
  stopButtonSelector?: string;
}

// ============================================================================
// 5. DOM 蒸馏与双模态自愈契约
// ============================================================================

export interface ElementRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DistilledElement {
  xczId: number;
  tag: string;
  role?: string;
  type?: string;
  text: string;
  placeholder?: string;
  ariaLabel?: string;
  href?: string;
  value?: string;
  disabled?: boolean;
  checked?: boolean;
  inViewport: boolean;
  frameDepth: number;
  framePath: number[];
  rect: ElementRect;
  suggestedSelector: string;
}

export interface DistilledDomOptions {
  /** 根文档，默认 window.document */
  rootDocument?: Document;
  /** 最大递归同源 iframe 深度，默认 5 */
  maxDepth?: number;
  /** 输出骨架最大字符数，默认 12000 */
  maxChars?: number;
  /** 是否包含视口外元素，默认 false（仅采样当前视口可见交互元素） */
  includeOffscreen?: boolean;
  /** 是否包含不可见元素，默认 false */
  includeHidden?: boolean;
}

export interface DistilledDomResult {
  url: string;
  title: string;
  viewport: { width: number; height: number };
  totalElements: number;
  truncated: boolean;
  /** 高密度纯文本 DOM 骨架，供 LLM/VLM 阅读 */
  skeleton: string;
  elements: DistilledElement[];
  timestamp: number;
}

export type HealingActionType = 'click' | 'input' | 'scroll' | 'refresh' | 'skip';

export type KnownSelectorKey =
  | 'chaoxing.chapterNode'
  | 'chaoxing.nextButton'
  | 'chaoxing.taskStatusBadge'
  | 'chaoxing.videoPlayer'
  | 'chaoxing.videoPlayButton'
  | 'chaoxing.popupCloseButton'
  | 'chaoxing.quizSubmitButton'
  | 'unipus.nextButton'
  | 'unipus.nodeListItem'
  | 'unipus.videoPlayer'
  | 'unipus.quizSubmitButton'
  | 'unipus.voiceRecordButton'
  | 'unipus.voiceStopButton';

export type SelectorKey = KnownSelectorKey | (string & {});

export interface DynamicSelectorEntry {
  key: SelectorKey;
  platform: PlatformId;
  selector: string;
  framePath?: number[];
  reason?: string;
  updatedAt: number;
  hitCount: number;
}

export type DynamicSelectorMap = Record<string, DynamicSelectorEntry>;

export interface HealingHotPatch {
  selectorKey: SelectorKey;
  newSelector: string;
  framePath?: number[];
}

export interface HealingAction {
  action: HealingActionType;
  xczId?: number;
  text?: string;
  scrollDeltaY?: number;
  reason: string;
  /** 若大模型识别到因网站改版而变化的新定位器，可附带热修复补丁 */
  hotPatch?: HealingHotPatch;
}

export interface HealingContext {
  platform: PlatformId;
  fsmState: FsmState;
  failedStep: string;
  errorMessage: string;
  expectedSelectorKey?: SelectorKey;
  distilledDom: DistilledDomResult;
  screenshotDataUrl?: string;
  attempt: number;
}

export interface HealingOutcome {
  recovered: boolean;
  actionTaken?: HealingAction;
  degradedToTextOnly: boolean;
  hotPatchedKey?: SelectorKey;
  error?: string;
}

// ============================================================================
// 6. LLM / VLM / TTS 安全代理契约
// ============================================================================

export type ChatMessageRole = 'system' | 'user' | 'assistant';

export type ChatContentPart =
  | { type: 'text'; text: string }
  | {
      type: 'image_url';
      image_url: {
        url: string;
        detail?: 'auto' | 'low' | 'high';
      };
    };

export interface ChatMessage {
  role: ChatMessageRole;
  content: string | ChatContentPart[];
}

export type LlmRouteTarget = 'text' | 'vision';

export interface LlmProxyRequest {
  route: LlmRouteTarget;
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  jsonMode?: boolean;
  disableThinking?: boolean;
  /** 仅用于 UI 保存前测试连通性，正常调用留空以从 chrome.storage.local 读取 */
  overrideConfig?: ExtensionConfig;
}

export interface LlmProxyResponse {
  ok: boolean;
  content: string;
  modelUsed: string;
  routeUsed: LlmRouteTarget;
  degradedToText: boolean;
  latencyMs: number;
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
  };
  error?: string;
}

export interface TtsProxyRequest {
  text: string;
  voice?: string;
  rate?: string;
  language?: 'en' | 'zh';
}

export interface TtsProxyResponse {
  ok: boolean;
  /** Base64 编码音频数据，保障 MV3 runtime.sendMessage JSON 序列化安全 */
  audioBase64?: string;
  mimeType?: string;
  durationMs?: number;
  error?: string;
}

// ============================================================================
// 7. 平台适配器统一接口 (Worker C & Worker D)
// ============================================================================

export interface VideoHandleOptions {
  allowSafePlaybackRate: boolean;
  preferredPlaybackRate: number;
  /** 视频学习期间定时回调，用于更新看门狗心跳与进度 */
  onHeartbeat?: (progressRatio: number, info?: VideoProgressInfo) => void;
  signal?: AbortSignal;
}

export interface AdapterTaskResult {
  success: boolean;
  message: string;
  needsSelfHealing?: boolean;
  failedSelectorKey?: SelectorKey;
  data?: Record<string, unknown>;
}

export type VoiceSynthesizerFn = (spokenText: string) => Promise<ArrayBuffer>;

export interface ILearningAdapter {
  readonly platform: PlatformId;
  matches(url: string): boolean;
  scanNodes(): Promise<CourseNode[]>;
  enterNextNode(currentNode?: CourseNode): Promise<CourseNode | null>;
  detectTaskType(): Promise<TaskType>;
  handleVideo(options: VideoHandleOptions): Promise<AdapterTaskResult>;
  extractQuiz(): Promise<QuizQuestion[]>;
  fillQuiz(answers: QuizAnswer[], options: { dryRun: boolean }): Promise<AdapterTaskResult>;
  handleVoiceTask(
    synthesizer: VoiceSynthesizerFn,
    options: { dryRun: boolean },
  ): Promise<AdapterTaskResult>;
  isCurrentTaskCompleted?(): Promise<boolean>;
  hasRemainingTasksOnCurrentPage?(): Promise<boolean>;
  isAutoStartPage?(url: string): boolean;
  dismissPopups?(): Promise<boolean>;
  dispose?(): void;
}

// ============================================================================
// 8. 拟人化操作与结构化日志契约
// ============================================================================

export interface HumanClickOptions {
  scrollIntoView?: boolean;
  /** 点击前随机等待均值 (ms) */
  preDelayMeanMs?: number;
  /** 点击按住时长范围 [min, max] (ms) */
  holdDurationRangeMs?: [number, number];
}

export interface HumanTypeOptions {
  clearFirst?: boolean;
  /** 单字符输入延迟均值 (ms) */
  charDelayMeanMs?: number;
  /** 单字符输入延迟标准差 (ms) */
  charDelayStdMs?: number;
  blurAfter?: boolean;
}

export interface HumanScrollOptions {
  steps?: number;
  stepDelayMeanMs?: number;
}

export type LogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';

export interface LogEntry {
  id?: number;
  timestamp: number;
  level: LogLevel;
  module: string;
  platform?: PlatformId;
  fsmState?: FsmState;
  message: string;
  details?: Record<string, unknown>;
}

export interface LogQueryOptions {
  level?: LogLevel;
  module?: string;
  limit?: number;
  sinceTimestamp?: number;
}

export interface ILogger {
  debug(message: string, details?: Record<string, unknown>): void;
  info(message: string, details?: Record<string, unknown>): void;
  warn(message: string, details?: Record<string, unknown>): void;
  error(message: string, details?: Record<string, unknown>): void;
}

// ============================================================================
// 9. MV3 运行时消息 & MAIN-ISOLATED 跨世界桥接协议
// ============================================================================

export type EngineCommand = 'START' | 'PAUSE' | 'RESUME' | 'STOP' | 'GET_STATUS';

export type RuntimeMessage =
  | { type: 'LLM_REQUEST'; payload: LlmProxyRequest }
  | {
      type: 'LLM_TEST_CONNECTION';
      payload: { channel: ChannelConfig; testVision?: boolean };
    }
  | { type: 'TTS_SYNTHESIZE'; payload: TtsProxyRequest }
  | {
      type: 'CAPTURE_VISIBLE_TAB';
      payload?: { format?: 'jpeg' | 'png'; quality?: number };
    }
  | {
      type: 'ENGINE_CONTROL';
      payload: { command: EngineCommand; tabId?: number };
    }
  | { type: 'ENGINE_STATUS_UPDATE'; payload: EngineRuntimeStatus }
  | { type: 'OPEN_SIDEPANEL'; payload?: { windowId?: number } }
  | { type: 'LOG_APPEND'; payload: Omit<LogEntry, 'id'> }
  | { type: 'LOG_QUERY'; payload?: LogQueryOptions }
  | { type: 'LOG_CLEAR' }
  | { type: 'LOG_EXPORT'; payload?: { format: 'json' | 'log' } };

export interface RuntimeResponseMap {
  LLM_REQUEST: LlmProxyResponse;
  LLM_TEST_CONNECTION: {
    ok: boolean;
    latencyMs: number;
    modelUsed: string;
    message: string;
  };
  TTS_SYNTHESIZE: TtsProxyResponse;
  CAPTURE_VISIBLE_TAB: {
    ok: boolean;
    dataUrl?: string;
    error?: string;
  };
  ENGINE_CONTROL: {
    ok: boolean;
    status?: EngineRuntimeStatus;
    error?: string;
  };
  ENGINE_STATUS_UPDATE: { ok: boolean };
  OPEN_SIDEPANEL: { ok: boolean; error?: string };
  LOG_APPEND: { ok: boolean };
  LOG_QUERY: { ok: boolean; entries: LogEntry[]; error?: string };
  LOG_CLEAR: { ok: boolean; error?: string };
  LOG_EXPORT: {
    ok: boolean;
    filename: string;
    mimeType: string;
    content: string;
    error?: string;
  };
}

export type MainBridgeMessage =
  | {
      namespace: typeof BRIDGE_NAMESPACE;
      kind: 'PUSH_VIRTUAL_MIC_AUDIO';
      requestId: string;
      audioBase64: string;
      mimeType: string;
    }
  | {
      namespace: typeof BRIDGE_NAMESPACE;
      kind: 'CLEAR_VIRTUAL_MIC_AUDIO';
      requestId: string;
    }
  | {
      namespace: typeof BRIDGE_NAMESPACE;
      kind: 'VIRTUAL_MIC_ACK';
      requestId: string;
      ok: boolean;
      durationMs?: number;
      error?: string;
    }
  | {
      namespace: typeof BRIDGE_NAMESPACE;
      kind: 'VIRTUAL_MIC_PLAYBACK_ENDED';
      requestId: string;
    }
  | {
      namespace: typeof BRIDGE_NAMESPACE;
      kind: 'ANTI_DETECT_SET_ENABLED';
      enabled: boolean;
    }
  | {
      namespace: typeof BRIDGE_NAMESPACE;
      kind: 'ANTI_DETECT_STATUS';
      active: boolean;
    };
