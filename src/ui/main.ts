import {
  MAX_CONCURRENT_TABS,
  PROVIDER_PRESETS,
  STORAGE_KEYS,
  type ChannelConfig,
  type EngineCommand,
  type EngineRuntimeStatus,
  type ExtensionConfig,
  type LogEntry,
  type LogLevel,
  type ProviderPresetId,
  type RuntimeMessage,
  type RuntimeResponseMap,
  type TabStatusMap,
} from '@/types/contracts';
import {
  applyPresetToTextChannel,
  applyPresetToVisionChannel,
  computeProgressPercent,
  escapeHtml,
  extractOriginPattern,
  formatDurationClock,
  getFsmStateMeta,
  getPlatformLabel,
  shouldAutoRenderOnStatusUpdate,
  type TelemetryTone,
} from '@/ui/stateHelpers';
import { clearSelectorOverrides, getDynamicSelectors } from '@/utils/selectorStore';
import {
  createDefaultConfig,
  createDefaultRuntimeStatus,
  getConfig,
  getRuntimeStatus,
  saveConfig,
} from '@/utils/storage';

type ActiveTab = 'dashboard' | 'settings' | 'logs';

interface TestBannerState {
  ok: boolean;
  text: string;
}

interface UiState {
  config: ExtensionConfig;
  draftConfig: ExtensionConfig;
  runtimeStatus: EngineRuntimeStatus;
  allTabStatuses: EngineRuntimeStatus[];
  activeTabId?: number;
  maxConcurrentTabs: number;
  logs: LogEntry[];
  hotPatchCount: number;
  activeTab: ActiveTab;
  logFilter: 'ALL' | LogLevel;
  showTextKey: boolean;
  showVisionKey: boolean;
  testingChannel: 'text' | 'vision' | null;
  testResult: TestBannerState | null;
  toast: { ok: boolean; text: string } | null;
}

const isPopupMode = document.body.dataset.mode === 'popup';
const appEl = document.getElementById('app');

const state: UiState = {
  config: createDefaultConfig(),
  draftConfig: createDefaultConfig(),
  runtimeStatus: createDefaultRuntimeStatus(),
  allTabStatuses: [],
  activeTabId: undefined,
  maxConcurrentTabs: MAX_CONCURRENT_TABS,
  logs: [],
  hotPatchCount: 0,
  activeTab: 'dashboard',
  logFilter: 'ALL',
  showTextKey: false,
  showVisionKey: false,
  testingChannel: null,
  testResult: null,
  toast: null,
};

let toastTimer: ReturnType<typeof setTimeout> | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let currentWindowId: number | undefined;

async function sendMessage<T extends RuntimeMessage['type']>(
  message: Extract<RuntimeMessage, { type: T }>,
): Promise<RuntimeResponseMap[T]> {
  return await chrome.runtime.sendMessage(message);
}

function isEditingFormControl(): boolean {
  const el = document.activeElement;
  if (!el) return false;
  const tag = el.tagName.toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

function renderToastOnly(): void {
  let root = document.getElementById('xcz-toast-root');
  if (!root) {
    root = document.createElement('div');
    root.id = 'xcz-toast-root';
    document.body.appendChild(root);
  }
  root.innerHTML = state.toast
    ? `
      <div class="pointer-events-none fixed bottom-3 left-3 right-3 z-50 flex justify-center">
        <div class="rounded-lg border px-3 py-1.5 text-xs font-medium shadow-sm ${
          state.toast.ok
            ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
            : 'border-rose-200 bg-rose-50 text-rose-800'
        }">${escapeHtml(state.toast.text)}</div>
      </div>
    `
    : '';
}

function showToast(text: string, ok = true): void {
  state.toast = { ok, text };
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    state.toast = null;
    renderToastOnly();
  }, 2600);
  renderToastOnly();
}

function toneBadgeClass(tone: TelemetryTone): string {
  switch (tone) {
    case 'blue':
      return 'bg-blue-50 text-blue-700 border-blue-200';
    case 'emerald':
      return 'bg-emerald-50 text-emerald-700 border-emerald-200';
    case 'amber':
      return 'bg-amber-50 text-amber-800 border-amber-200';
    case 'rose':
      return 'bg-rose-50 text-rose-700 border-rose-200';
    default:
      return 'bg-slate-100 text-slate-700 border-slate-200';
  }
}

function logLevelClass(level: LogLevel): string {
  switch (level) {
    case 'ERROR':
      return 'bg-rose-50 text-rose-700 border-rose-200';
    case 'WARN':
      return 'bg-amber-50 text-amber-800 border-amber-200';
    case 'DEBUG':
      return 'bg-slate-100 text-slate-500 border-slate-200';
    default:
      return 'bg-blue-50 text-blue-700 border-blue-200';
  }
}

function formatClock(timestamp: number): string {
  const d = new Date(timestamp);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function cloneConfig(cfg: ExtensionConfig): ExtensionConfig {
  return JSON.parse(JSON.stringify(cfg)) as ExtensionConfig;
}

function requestOptionalOriginSync(baseUrl: string): Promise<boolean> | null {
  const origin = extractOriginPattern(baseUrl);
  if (!origin || !chrome.permissions?.request) return null;
  if (
    origin === 'https://api.deepseek.com/*' ||
    origin === 'https://generativelanguage.googleapis.com/*' ||
    origin === 'https://ark.cn-beijing.volces.com/*' ||
    origin === 'https://open.bigmodel.cn/*' ||
    origin === 'https://speech.platform.bing.com/*'
  ) {
    return null;
  }
  return chrome.permissions.request({ origins: [origin] }).catch(() => false);
}

function renderToggleSwitch(
  id: string,
  checked: boolean,
  accent: 'blue' | 'amber' | 'emerald' = 'blue',
  disabled = false,
): string {
  const bg = checked
    ? accent === 'amber'
      ? 'bg-amber-500'
      : accent === 'emerald'
        ? 'bg-emerald-600'
        : 'bg-blue-600'
    : 'bg-slate-300';
  const knob = checked ? 'translate-x-4' : 'translate-x-0.5';
  return `
    <button
      id="${id}"
      type="button"
      role="switch"
      aria-checked="${String(checked)}"
      ${disabled ? 'disabled' : ''}
      class="relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${bg} ${
        disabled ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'
      }"
    >
      <span class="inline-block h-4 w-4 transform rounded-full bg-white shadow-xs transition-transform ${knob}"></span>
    </button>
  `;
}

function renderPresetSection(cfg: ExtensionConfig, isOnboarding: boolean): string {
  const activePreset = cfg.textLLM.preset;
  const presets: Array<{ id: ProviderPresetId; title: string; badge: string }> = [
    { id: 'gemini', title: 'Gemini', badge: '多模态推荐' },
    { id: 'deepseek', title: 'DeepSeek', badge: '文本高性价比' },
    { id: 'glm', title: 'GLM', badge: '火山方舟多模态' },
    { id: 'custom', title: '自定义', badge: 'OpenAI 兼容' },
  ];

  const presetButtons = presets
    .map((p) => {
      const selected = activePreset === p.id;
      return `
        <button
          type="button"
          data-preset="${p.id}"
          class="rounded-lg border px-2.5 py-2 text-left transition cursor-pointer ${
            selected
              ? 'border-blue-600 bg-blue-50/80 text-blue-900'
              : 'border-slate-200 bg-white text-slate-700 hover:border-slate-300'
          }"
        >
          <div class="text-xs font-semibold">${p.title}</div>
          <div class="text-[10px] ${selected ? 'text-blue-700' : 'text-slate-500'}">${p.badge}</div>
        </button>
      `;
    })
    .join('');

  const showIndependentVision = !cfg.visionLLM.reuseTextChannel && cfg.visionLLM.enabled;

  return `
    <div class="space-y-3">
      <div class="grid grid-cols-2 gap-2">${presetButtons}</div>

      <p class="text-[11px] leading-relaxed text-slate-500">
        ${escapeHtml(PROVIDER_PRESETS[activePreset].description)}
      </p>

      <div class="space-y-2">
        <div>
          <label class="block text-[11px] font-medium text-slate-700 mb-1">BaseURL (OpenAI 兼容协议)</label>
          <input
            id="cfg-text-baseurl"
            type="url"
            autocomplete="off"
            spellcheck="false"
            value="${escapeHtml(cfg.textLLM.baseUrl)}"
            placeholder="https://generativelanguage.googleapis.com/v1beta/openai/"
            class="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-900 focus:border-blue-500 focus:outline-none"
          />
        </div>

        <div class="grid grid-cols-2 gap-2">
          <div>
            <label class="block text-[11px] font-medium text-slate-700 mb-1">主通道模型</label>
            <input
              id="cfg-text-model"
              type="text"
              autocomplete="off"
              spellcheck="false"
              value="${escapeHtml(cfg.textLLM.model)}"
              placeholder="gemini-3.5-flash-lite"
              class="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-900 focus:border-blue-500 focus:outline-none"
            />
          </div>

          <div>
            <label class="block text-[11px] font-medium text-slate-700 mb-1">API Key (仅存本地)</label>
            <div class="relative">
              <input
                id="cfg-text-key"
                type="${state.showTextKey ? 'text' : 'password'}"
                autocomplete="off"
                spellcheck="false"
                value="${escapeHtml(cfg.textLLM.apiKey)}"
                placeholder="sk-..."
                class="w-full rounded-lg border border-slate-200 bg-white pl-2.5 pr-10 py-1.5 text-xs text-slate-900 focus:border-blue-500 focus:outline-none"
              />
              <button
                id="toggle-text-key"
                type="button"
                class="absolute right-2 top-1/2 -translate-y-1/2 text-[10px] font-medium text-slate-500 hover:text-slate-800 cursor-pointer"
              >
                ${state.showTextKey ? '隐藏' : '显示'}
              </button>
            </div>
          </div>
        </div>
      </div>

      <div class="rounded-lg border border-slate-200 bg-slate-50/70 p-2.5 space-y-2">
        <div class="flex items-center justify-between">
          <div>
            <div class="text-xs font-medium text-slate-800">双模态视觉自愈通道 (visionLLM)</div>
            <div class="text-[11px] text-slate-500">用于卡死截图自愈与加密字体识图</div>
          </div>
          ${renderToggleSwitch('cfg-vision-enabled', cfg.visionLLM.enabled)}
        </div>

        ${
          cfg.visionLLM.enabled
            ? `
          <label class="flex items-center gap-2 text-xs text-slate-700 cursor-pointer select-none">
            <input
              id="cfg-vision-reuse"
              type="checkbox"
              ${cfg.visionLLM.reuseTextChannel ? 'checked' : ''}
              class="h-3.5 w-3.5 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
            />
            <span>同时用于视觉自愈（复用主通道配置与密钥）</span>
          </label>
        `
            : `<div class="text-[11px] text-amber-700">视觉通道已关闭：自愈将降级为仅发送精简 DOM 给主文本通道。</div>`
        }

        ${
          showIndependentVision
            ? `
          <div class="pt-1.5 border-t border-slate-200 space-y-2">
            <div class="flex items-center justify-between gap-2">
              <span class="text-[11px] font-medium text-slate-600">视觉通道快速填入：</span>
              <div class="flex gap-1.5">
                <button
                  type="button"
                  data-vision-preset="glm"
                  class="rounded border border-slate-200 bg-white px-2 py-0.5 text-[10px] font-medium text-slate-700 hover:border-blue-400 hover:text-blue-700 cursor-pointer"
                >填入 GLM 视觉</button>
                <button
                  type="button"
                  data-vision-preset="gemini"
                  class="rounded border border-slate-200 bg-white px-2 py-0.5 text-[10px] font-medium text-slate-700 hover:border-blue-400 hover:text-blue-700 cursor-pointer"
                >填入 Gemini 视觉</button>
              </div>
            </div>
            <div>
              <label class="block text-[11px] font-medium text-slate-700 mb-1">视觉通道 BaseURL</label>
              <input
                id="cfg-vision-baseurl"
                type="url"
                autocomplete="off"
                spellcheck="false"
                value="${escapeHtml(cfg.visionLLM.baseUrl)}"
                class="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-900 focus:border-blue-500 focus:outline-none"
              />
            </div>
            <div class="grid grid-cols-2 gap-2">
              <div>
                <label class="block text-[11px] font-medium text-slate-700 mb-1">视觉模型</label>
                <input
                  id="cfg-vision-model"
                  type="text"
                  autocomplete="off"
                  spellcheck="false"
                  value="${escapeHtml(cfg.visionLLM.model)}"
                  class="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-900 focus:border-blue-500 focus:outline-none"
                />
              </div>
              <div>
                <label class="block text-[11px] font-medium text-slate-700 mb-1">视觉 API Key</label>
                <div class="relative">
                  <input
                    id="cfg-vision-key"
                    type="${state.showVisionKey ? 'text' : 'password'}"
                    autocomplete="off"
                    spellcheck="false"
                    value="${escapeHtml(cfg.visionLLM.apiKey)}"
                    placeholder="留空则降级纯DOM"
                    class="w-full rounded-lg border border-slate-200 bg-white pl-2.5 pr-10 py-1.5 text-xs text-slate-900 focus:border-blue-500 focus:outline-none"
                  />
                  <button
                    id="toggle-vision-key"
                    type="button"
                    class="absolute right-2 top-1/2 -translate-y-1/2 text-[10px] font-medium text-slate-500 hover:text-slate-800 cursor-pointer"
                  >
                    ${state.showVisionKey ? '隐藏' : '显示'}
                  </button>
                </div>
              </div>
            </div>
          </div>
        `
            : ''
        }
      </div>

      <div class="flex items-center gap-2">
        <button
          id="btn-test-text"
          type="button"
          ${state.testingChannel !== null ? 'disabled' : ''}
          class="flex-1 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
        >
          ${state.testingChannel === 'text' ? '测试中...' : '一键连通性测试'}
        </button>
        ${
          !isOnboarding && showIndependentVision
            ? `
          <button
            id="btn-test-vision"
            type="button"
            ${state.testingChannel !== null ? 'disabled' : ''}
            class="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
          >
            ${state.testingChannel === 'vision' ? '视觉测试中...' : '测试视觉通道'}
          </button>
        `
            : ''
        }
      </div>

      ${
        state.testResult
          ? `
        <div class="rounded-lg border px-2.5 py-2 text-xs break-all ${
          state.testResult.ok
            ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
            : 'border-rose-200 bg-rose-50 text-rose-800'
        }">
          ${escapeHtml(state.testResult.text)}
        </div>
      `
          : ''
      }
    </div>
  `;
}

function renderOnboardingView(): string {
  return `
    <div class="flex-1 overflow-y-auto xcz-scroll p-3.5 space-y-3">
      <div class="rounded-xl border border-blue-200 bg-white p-3.5 space-y-1.5">
        <div class="text-sm font-semibold text-slate-900">首次使用引导 · 配置安全 AI 通道</div>
        <p class="text-xs leading-relaxed text-slate-600">
          密钥仅保存在本地 <code class="rounded bg-slate-100 px-1 py-0.5 text-[11px]">chrome.storage.local</code>，所有大模型与 TTS 请求均通过扩展 Service Worker 安全代理发出。
        </p>
      </div>

      <div class="rounded-xl border border-slate-200 bg-white p-3.5 space-y-3">
        ${renderPresetSection(state.draftConfig, true)}

        <button
          id="btn-onboarding-save"
          type="button"
          class="w-full rounded-lg bg-blue-600 px-3 py-2 text-xs font-semibold text-white hover:bg-blue-700 transition cursor-pointer"
        >
          保存配置并进入控制台
        </button>
      </div>
    </div>
  `;
}

function renderDashboardView(): string {
  const { config, runtimeStatus, logs, hotPatchCount } = state;
  const sw = config.switches;
  const fsmMeta = getFsmStateMeta(runtimeStatus.state);
  const pct = computeProgressPercent(
    runtimeStatus.progress.completedNodes,
    runtimeStatus.progress.totalNodes,
  );
  const isActiveState =
    runtimeStatus.state !== 'IDLE' && runtimeStatus.state !== 'COMPLETED';
  const vp = runtimeStatus.progress.videoProgress;
  const latestLogs = logs.slice(-5).reverse();
  const runningTabsCount = state.allTabStatuses.filter(
    (t) => t.state !== 'IDLE' && t.state !== 'COMPLETED',
  ).length;

  const multiTabSectionHtml =
    state.allTabStatuses.length > 0
      ? `
      <!-- 2.5 多课程并行队列 -->
      <section class="rounded-xl border border-slate-200 bg-white p-3 space-y-2">
        <div class="flex items-center justify-between gap-2">
          <span class="text-xs font-semibold text-slate-800">
            多课程并行队列 (运行中 ${runningTabsCount} / ${state.maxConcurrentTabs})
          </span>
          <div class="flex items-center gap-1.5">
            <button id="btn-start-all-tabs" type="button" class="rounded border border-blue-200 bg-blue-50 px-2 py-0.5 text-[10px] font-medium text-blue-700 hover:bg-blue-100 cursor-pointer">全部启动</button>
            ${
              runningTabsCount > 0
                ? '<button id="btn-stop-all-tabs" type="button" class="rounded border border-rose-200 bg-rose-50 px-2 py-0.5 text-[10px] font-medium text-rose-700 hover:bg-rose-100 cursor-pointer">全部停止</button>'
                : ''
            }
          </div>
        </div>
        <div class="space-y-1.5">
          ${state.allTabStatuses
            .map((tab) => {
              const tabId = tab.tabId;
              const isCur = tabId !== undefined && tabId === state.activeTabId;
              const tabRunning = tab.state !== 'IDLE' && tab.state !== 'COMPLETED';
              const meta = getFsmStateMeta(tab.state);
              const tabVp = tab.progress.videoProgress;
              const titleText =
                tab.tabTitle || tab.progress.currentNodeTitle || tab.pageUrl || '课程页面';
              return `
                <div class="flex items-center justify-between gap-2 rounded-lg border px-2 py-1.5 ${
                  isCur ? 'border-blue-300 bg-blue-50/40' : 'border-slate-100 bg-slate-50/60'
                }">
                  <div class="min-w-0 flex-1 space-y-0.5">
                    <div class="flex items-center gap-1.5">
                      <span class="rounded border border-slate-200 bg-white px-1 text-[10px] text-slate-600 shrink-0">${escapeHtml(getPlatformLabel(tab.platform))}</span>
                      <span class="text-[11px] font-medium text-slate-800 truncate">${escapeHtml(titleText)}</span>
                    </div>
                    <div class="flex items-center gap-1.5 text-[10px] text-slate-500">
                      <span class="rounded border px-1 ${toneBadgeClass(meta.tone)}">${escapeHtml(meta.label)}</span>
                      ${tabVp ? `<span class="tabular-nums text-emerald-700">${tabVp.percent}%</span>` : ''}
                      ${isCur ? '<span class="text-blue-600 font-medium">当前页</span>' : ''}
                    </div>
                  </div>
                  ${
                    tabId !== undefined
                      ? `
                    <div class="flex items-center gap-1 shrink-0">
                      <button type="button" data-focus-tab="${tabId}" class="rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] text-slate-600 hover:bg-slate-100 cursor-pointer">切页</button>
                      ${
                        tabRunning
                          ? `<button type="button" data-stop-tab="${tabId}" class="rounded border border-rose-200 bg-rose-50 px-1.5 py-0.5 text-[10px] font-medium text-rose-700 hover:bg-rose-100 cursor-pointer">停止</button>`
                          : `<button type="button" data-start-tab="${tabId}" class="rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 hover:bg-emerald-100 cursor-pointer">启动</button>`
                      }
                    </div>
                  `
                      : ''
                  }
                </div>
              `;
            })
            .join('')}
        </div>
      </section>
    `
      : '';

  return `
    <div class="flex-1 overflow-y-auto xcz-scroll p-3 space-y-2.5">
      <!-- 1. 主托管控制卡 -->
      <section class="rounded-xl border border-slate-200 bg-white p-3 space-y-2.5">
        <div class="flex items-center justify-between">
          <div>
            <div class="text-sm font-semibold text-slate-900">一键全自动托管</div>
            <div class="text-[11px] text-slate-500">开启后自动识别任务点并无人值守推进</div>
          </div>
          ${renderToggleSwitch('sw-master', sw.masterEnabled, 'emerald')}
        </div>

        <div class="flex items-center justify-between pt-2 border-t border-slate-100">
          <div class="flex items-center gap-1.5">
            <span class="text-xs font-medium text-slate-700">调试模式（只填不交）</span>
            ${
              sw.debugDryRun
                ? '<span class="rounded bg-amber-50 border border-amber-200 px-1.5 py-0.5 text-[10px] font-medium text-amber-800">不自动提交</span>'
                : ''
            }
          </div>
          ${renderToggleSwitch('sw-dryrun', sw.debugDryRun, 'amber')}
        </div>

        ${
          isActiveState || sw.masterEnabled
            ? `
          <div class="flex gap-2 pt-1">
            <button id="btn-engine-pause" type="button" class="flex-1 rounded-lg border border-slate-200 bg-slate-50 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 cursor-pointer">暂停</button>
            <button id="btn-engine-resume" type="button" class="flex-1 rounded-lg border border-slate-200 bg-slate-50 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 cursor-pointer">恢复</button>
            <button id="btn-engine-stop" type="button" class="flex-1 rounded-lg border border-rose-200 bg-rose-50 py-1.5 text-xs font-medium text-rose-700 hover:bg-rose-100 cursor-pointer">停止</button>
          </div>
        `
            : ''
        }
      </section>

      <!-- 2. FSM 状态与节点进度 -->
      <section class="rounded-xl border border-slate-200 bg-white p-3 space-y-2">
        <div class="flex items-center justify-between gap-2">
          <span class="inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${toneBadgeClass(fsmMeta.tone)}">
            ${escapeHtml(fsmMeta.label)}
          </span>
          <span class="text-xs font-semibold text-slate-700 tabular-nums">
            ${runtimeStatus.progress.completedNodes} / ${runtimeStatus.progress.totalNodes} 节点 (${pct}%)
          </span>
        </div>

        <div class="h-1.5 w-full overflow-hidden rounded-full bg-slate-100">
          <div class="h-full rounded-full bg-blue-600 transition-all duration-300" style="width: ${pct}%"></div>
        </div>

        ${
          vp
            ? `
          <div class="rounded-lg border border-emerald-200/80 bg-emerald-50/70 p-2 space-y-1.5">
            <div class="flex items-center justify-between text-[11px]">
              <span class="font-medium text-emerald-900 flex items-center gap-1.5">
                <span class="inline-block h-2 w-2 rounded-full ${vp.paused ? 'bg-amber-500' : 'bg-emerald-500 animate-pulse'}"></span>
                ${vp.paused ? '视频已暂停' : '当前视频播放进度'} · ${vp.playbackRate.toFixed(2).replace(/\.00$/, '.0')}x
              </span>
              <span class="font-semibold text-emerald-800 tabular-nums">
                ${formatDurationClock(vp.currentTimeSec)} / ${formatDurationClock(vp.durationSec)} (${vp.percent}%)
              </span>
            </div>
            <div class="h-1.5 w-full overflow-hidden rounded-full bg-emerald-100">
              <div class="h-full rounded-full bg-emerald-600 transition-all duration-300" style="width: ${vp.percent}%"></div>
            </div>
          </div>
        `
            : ''
        }

        <div class="text-xs text-slate-700 truncate">
          当前节点：${escapeHtml(runtimeStatus.progress.currentNodeTitle ?? '等待扫描课程目录')}
        </div>
        <div class="text-[11px] text-slate-500 truncate">
          动态：${escapeHtml(runtimeStatus.lastAction ?? '待命中')}
          ${
            runtimeStatus.consecutiveHealingCount > 0
              ? ` · 连续自愈 ${runtimeStatus.consecutiveHealingCount} 次`
              : ''
          }
        </div>

        ${
          runtimeStatus.lastError
            ? `<div class="rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11px] text-rose-700">${escapeHtml(runtimeStatus.lastError)}</div>`
            : ''
        }
      </section>

      ${multiTabSectionHtml}

      <!-- 3. 模块化独立开关 -->
      <section class="rounded-xl border border-slate-200 bg-white p-3 space-y-2.5">
        <div class="text-xs font-semibold text-slate-800">模块化任务开关</div>

        <div class="space-y-2 text-xs">
          <div class="flex items-center justify-between">
            <span class="text-slate-700">自动刷视频</span>
            ${renderToggleSwitch('sw-video', sw.enableVideo)}
          </div>

          ${
            sw.enableVideo
              ? `
            <div class="rounded-lg bg-slate-50 border border-slate-100 p-2 space-y-1.5">
              <div class="flex items-center justify-between">
                <span class="text-[11px] text-slate-600">仅原生控件可用时开启安全倍速 (U校园自动最高)</span>
                ${renderToggleSwitch('sw-safe-rate', sw.allowSafePlaybackRate)}
              </div>
              <div class="flex items-center justify-between text-[11px] text-slate-600">
                <span>目标播放倍率（不支持则锁定 1x）</span>
                <select id="sel-playback-rate" ${!sw.allowSafePlaybackRate ? 'disabled' : ''} class="rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[11px] text-slate-800 disabled:opacity-50">
                  <option value="1" ${sw.preferredPlaybackRate === 1 ? 'selected' : ''}>1.0x (最安全)</option>
                  <option value="1.25" ${sw.preferredPlaybackRate === 1.25 ? 'selected' : ''}>1.25x</option>
                  <option value="1.5" ${sw.preferredPlaybackRate === 1.5 ? 'selected' : ''}>1.5x</option>
                  <option value="2" ${sw.preferredPlaybackRate === 2 ? 'selected' : ''}>2.0x</option>
                </select>
              </div>
            </div>
          `
              : ''
          }

          <div class="flex items-center justify-between">
            <span class="text-slate-700">自动客观题 / 填空作答</span>
            ${renderToggleSwitch('sw-quiz', sw.enableQuiz)}
          </div>

          <div class="flex items-center justify-between">
            <div>
              <div class="text-slate-700">双模态视觉自愈</div>
              <div class="text-[10px] text-slate-500">已缓存热修复选择器：${hotPatchCount} 条</div>
            </div>
            <div class="flex items-center gap-2">
              ${
                hotPatchCount > 0
                  ? '<button id="btn-clear-hotpatch" type="button" class="rounded border border-slate-200 px-1.5 py-0.5 text-[10px] text-slate-600 hover:bg-slate-100 cursor-pointer">重置</button>'
                  : ''
              }
              ${renderToggleSwitch('sw-healing', sw.enableSelfHealing)}
            </div>
          </div>
        </div>
      </section>

      <!-- 4. 实时日志简览 -->
      <section class="rounded-xl border border-slate-200 bg-white p-3 space-y-2">
        <div class="flex items-center justify-between">
          <span class="text-xs font-semibold text-slate-800">最近日志</span>
          <div class="flex items-center gap-2">
            <button id="btn-quick-export-log" type="button" class="text-[11px] font-medium text-slate-600 hover:text-slate-900 cursor-pointer">导出 .log</button>
            <button id="btn-jump-logs" type="button" class="text-[11px] font-medium text-blue-600 hover:text-blue-700 cursor-pointer">查看全部</button>
          </div>
        </div>
        ${
          latestLogs.length === 0
            ? '<div class="text-[11px] text-slate-400 py-1">暂无运行日志</div>'
            : `<div class="space-y-1">${latestLogs
                .map(
                  (entry) => `
                <div class="flex items-start gap-1.5 text-[11px]">
                  <span class="tabular-nums text-slate-400 shrink-0">${formatClock(entry.timestamp)}</span>
                  <span class="rounded border px-1 text-[10px] shrink-0 ${logLevelClass(entry.level)}">${entry.level}</span>
                  <span class="text-slate-700 truncate">${escapeHtml(entry.message)}</span>
                </div>
              `,
                )
                .join('')}</div>`
        }
      </section>
    </div>
  `;
}

function renderSettingsView(): string {
  const cfg = state.draftConfig;

  return `
    <div class="flex-1 overflow-y-auto xcz-scroll p-3 space-y-3">
      <section class="rounded-xl border border-slate-200 bg-white p-3 space-y-3">
        <div class="text-xs font-semibold text-slate-900">大模型与视觉通道</div>
        ${renderPresetSection(cfg, false)}
      </section>

      <section class="rounded-xl border border-slate-200 bg-white p-3 space-y-2">
        <div class="text-xs font-semibold text-slate-900">自愈熔断与看门狗阈值</div>
        <div class="grid grid-cols-2 gap-2">
          <div>
            <label class="block text-[11px] text-slate-600 mb-1">最大连续自愈次数</label>
            <input id="cfg-heal-max" type="number" min="1" max="10" value="${cfg.healing.maxConsecutiveRetries}" class="w-full rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs tabular-nums" />
          </div>
          <div>
            <label class="block text-[11px] text-slate-600 mb-1">看门狗超时 (秒)</label>
            <input id="cfg-heal-watchdog" type="number" min="15" max="300" value="${Math.round(cfg.healing.watchdogTimeoutMs / 1000)}" class="w-full rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs tabular-nums" />
          </div>
        </div>
      </section>

      <button
        id="btn-save-settings"
        type="button"
        class="w-full rounded-lg bg-blue-600 px-3 py-2 text-xs font-semibold text-white hover:bg-blue-700 transition cursor-pointer"
      >保存全部设置</button>
    </div>
  `;
}

function renderLogsView(): string {
  const filters: Array<'ALL' | LogLevel> = ['ALL', 'INFO', 'WARN', 'ERROR'];
  const filtered = state.logs
    .filter((l) => state.logFilter === 'ALL' || l.level === state.logFilter)
    .slice()
    .reverse();

  return `
    <div class="flex-1 flex flex-col overflow-hidden p-3 space-y-2.5">
      <div class="flex items-center justify-between gap-2">
        <div class="flex gap-1">
          ${filters
            .map(
              (f) => `
            <button
              type="button"
              data-log-filter="${f}"
              class="rounded-md px-2 py-1 text-[11px] font-medium cursor-pointer ${
                state.logFilter === f
                  ? 'bg-slate-900 text-white'
                  : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-50'
              }"
            >${f === 'ALL' ? '全部' : f}</button>
          `,
            )
            .join('')}
        </div>

        <div class="flex gap-1.5">
          <button id="btn-export-json" type="button" class="rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 cursor-pointer">.json</button>
          <button id="btn-export-log" type="button" class="rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 cursor-pointer">.log</button>
          <button id="btn-clear-logs" type="button" class="rounded-md border border-rose-200 bg-rose-50 px-2 py-1 text-[11px] font-medium text-rose-700 hover:bg-rose-100 cursor-pointer">清空</button>
        </div>
      </div>

      <div class="flex-1 overflow-y-auto xcz-scroll rounded-xl border border-slate-200 bg-white p-2 space-y-1.5">
        ${
          filtered.length === 0
            ? '<div class="py-8 text-center text-xs text-slate-400">暂无匹配的日志记录</div>'
            : filtered
                .map(
                  (entry) => `
              <div class="rounded-lg border border-slate-100 bg-slate-50/70 p-2 space-y-1 text-[11px]">
                <div class="flex items-center justify-between gap-2">
                  <div class="flex items-center gap-1.5">
                    <span class="rounded border px-1 text-[10px] font-medium ${logLevelClass(entry.level)}">${entry.level}</span>
                    <span class="font-medium text-slate-800">${escapeHtml(entry.module)}</span>
                    ${
                      entry.fsmState
                        ? `<span class="text-[10px] text-slate-500">[${escapeHtml(entry.fsmState)}]</span>`
                        : ''
                    }
                  </div>
                  <span class="tabular-nums text-[10px] text-slate-400">${formatClock(entry.timestamp)}</span>
                </div>
                <div class="text-slate-700 leading-relaxed break-words">${escapeHtml(entry.message)}</div>
                ${
                  entry.details && Object.keys(entry.details).length > 0
                    ? `<div class="font-mono text-[10px] text-slate-500 break-all">${escapeHtml(JSON.stringify(entry.details))}</div>`
                    : ''
                }
              </div>
            `,
                )
                .join('')
        }
      </div>
    </div>
  `;
}

function render(): void {
  if (!appEl) return;
  if (!state.config.onboardingCompleted || state.activeTab === 'settings') {
    readDraftInputs(false);
  }
  const onboarded = state.config.onboardingCompleted;
  const platformLabel = getPlatformLabel(state.runtimeStatus.platform);

  const navTabs: Array<{ id: ActiveTab; label: string }> = [
    { id: 'dashboard', label: '托管台' },
    { id: 'settings', label: 'API 配置' },
    { id: 'logs', label: '日志' },
  ];

  const headerHtml = `
    <header class="shrink-0 border-b border-slate-200 bg-white px-3.5 py-2.5 space-y-2">
      <div class="flex items-center justify-between gap-2">
        <div class="flex items-center gap-2 min-w-0">
          <img src="/icons/icon-48.png" alt="" class="h-5 w-5 rounded" />
          <h1 class="text-sm font-semibold tracking-tight text-slate-900 truncate">Viclance的无敌学习助手</h1>
        </div>
        <div class="flex items-center gap-1.5 shrink-0">
          <span class="rounded-full border border-slate-200 bg-slate-50 px-2 py-0.5 text-[11px] font-medium text-slate-700">
            ${escapeHtml(platformLabel)}
          </span>
          ${
            isPopupMode
              ? '<button id="btn-open-sidepanel" type="button" class="rounded-md border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-slate-50 cursor-pointer">侧边栏</button>'
              : ''
          }
        </div>
      </div>

      ${
        onboarded
          ? `
        <nav class="grid grid-cols-3 gap-1 rounded-lg bg-slate-100 p-0.5">
          ${navTabs
            .map(
              (t) => `
            <button
              type="button"
              data-nav="${t.id}"
              class="rounded-md py-1 text-xs font-medium transition cursor-pointer ${
                state.activeTab === t.id
                  ? 'bg-white text-slate-900 shadow-2xs'
                  : 'text-slate-600 hover:text-slate-900'
              }"
            >${t.label}</button>
          `,
            )
            .join('')}
        </nav>
      `
          : ''
      }
    </header>
  `;

  let bodyHtml = '';
  if (!onboarded) {
    bodyHtml = renderOnboardingView();
  } else if (state.activeTab === 'dashboard') {
    bodyHtml = renderDashboardView();
  } else if (state.activeTab === 'settings') {
    bodyHtml = renderSettingsView();
  } else {
    bodyHtml = renderLogsView();
  }

  const prevScrollEl = appEl.querySelector('.xcz-scroll') as HTMLElement | null;
  const prevScrollTop = prevScrollEl?.scrollTop ?? 0;

  appEl.innerHTML = `${headerHtml}${bodyHtml}`;

  const nextScrollEl = appEl.querySelector('.xcz-scroll') as HTMLElement | null;
  if (nextScrollEl && prevScrollTop > 0) {
    nextScrollEl.scrollTop = prevScrollTop;
  }
  bindEvents();
  renderToastOnly();
}

function readDraftInputs(trimValues = true): void {
  const norm = (val: string): string => (trimValues ? val.trim() : val);
  const baseUrlEl = document.getElementById('cfg-text-baseurl') as HTMLInputElement | null;
  const modelEl = document.getElementById('cfg-text-model') as HTMLInputElement | null;
  const keyEl = document.getElementById('cfg-text-key') as HTMLInputElement | null;

  if (baseUrlEl) state.draftConfig.textLLM.baseUrl = norm(baseUrlEl.value);
  if (modelEl) state.draftConfig.textLLM.model = norm(modelEl.value);
  if (keyEl) state.draftConfig.textLLM.apiKey = norm(keyEl.value);

  const visionBaseEl = document.getElementById('cfg-vision-baseurl') as HTMLInputElement | null;
  const visionModelEl = document.getElementById('cfg-vision-model') as HTMLInputElement | null;
  const visionKeyEl = document.getElementById('cfg-vision-key') as HTMLInputElement | null;
  if (visionBaseEl) state.draftConfig.visionLLM.baseUrl = norm(visionBaseEl.value);
  if (visionModelEl) state.draftConfig.visionLLM.model = norm(visionModelEl.value);
  if (visionKeyEl) state.draftConfig.visionLLM.apiKey = norm(visionKeyEl.value);

  const healMaxEl = document.getElementById('cfg-heal-max') as HTMLInputElement | null;
  const healWatchdogEl = document.getElementById('cfg-heal-watchdog') as HTMLInputElement | null;
  if (healMaxEl) {
    const val = Number.parseInt(healMaxEl.value, 10);
    if (Number.isFinite(val) && val >= 1 && val <= 10) {
      state.draftConfig.healing.maxConsecutiveRetries = val;
    }
  }
  if (healWatchdogEl) {
    const sec = Number.parseInt(healWatchdogEl.value, 10);
    if (Number.isFinite(sec) && sec >= 15 && sec <= 300) {
      state.draftConfig.healing.watchdogTimeoutMs = sec * 1000;
    }
  }
}

async function runConnectivityTest(target: 'text' | 'vision'): Promise<void> {
  readDraftInputs();
  const channel: ChannelConfig =
    target === 'text' ? state.draftConfig.textLLM : state.draftConfig.visionLLM;
  const permPromise = requestOptionalOriginSync(channel.baseUrl);
  if (permPromise) {
    await permPromise;
  }

  state.testingChannel = target;
  state.testResult = null;
  render();

  const testVision =
    target === 'vision' ||
    (state.draftConfig.visionLLM.enabled && state.draftConfig.visionLLM.reuseTextChannel);

  try {
    const res = await sendMessage({
      type: 'LLM_TEST_CONNECTION',
      payload: { channel, testVision },
    });
    state.testResult = res.ok
      ? {
          ok: true,
          text: `连接成功 (${res.latencyMs}ms · ${res.modelUsed})：${res.message}`,
        }
      : { ok: false, text: `连接失败：${res.message}` };
  } catch (err) {
    state.testResult = {
      ok: false,
      text: `测试异常：${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    state.testingChannel = null;
    render();
  }
}

async function dispatchEngineCommand(
  command: EngineCommand,
  explicitTabId?: number,
): Promise<boolean> {
  let ok = false;
  try {
    const res = await sendMessage({
      type: 'ENGINE_CONTROL',
      payload: { command, tabId: explicitTabId },
    });
    ok = res.ok;
    if (res.status && (explicitTabId === undefined || explicitTabId === state.activeTabId)) {
      state.runtimeStatus = res.status;
    }
    if (!res.ok && res.error) {
      showToast(res.error, false);
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), false);
  }
  render();
  return ok;
}

async function exportLogs(format: 'json' | 'log'): Promise<void> {
  const res = await sendMessage({ type: 'LOG_EXPORT', payload: { format } });
  if (!res.ok) {
    showToast(res.error ?? '导出日志失败', false);
    return;
  }
  const blob = new Blob([res.content], { type: res.mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = res.filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  showToast(`已导出 ${res.filename}`);
}

function bindEvents(): void {
  document.getElementById('btn-open-sidepanel')?.addEventListener('click', () => {
    if (typeof currentWindowId !== 'number' || !chrome.sidePanel?.open) {
      showToast('当前环境不支持直接打开侧边栏，请在浏览器右上角侧边栏图标打开', false);
      return;
    }
    // 必须在同步点击栈中立即调用 chrome.sidePanel.open，不可在前面做任何 await，否则用户手势会丢失
    const openPromise = chrome.sidePanel.open({ windowId: currentWindowId });
    void (async () => {
      try {
        await openPromise;
        window.close();
      } catch (err) {
        showToast(
          `打开侧边栏失败：${err instanceof Error ? err.message : String(err)}`,
          false,
        );
      }
    })();
  });

  document.querySelectorAll<HTMLButtonElement>('[data-nav]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.nav as ActiveTab | undefined;
      if (!target) return;
      if (state.activeTab === 'settings') readDraftInputs();
      state.activeTab = target;
      if (target === 'settings') {
        state.draftConfig = cloneConfig(state.config);
        state.testResult = null;
      }
      render();
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const preset = btn.dataset.preset as ProviderPresetId | undefined;
      if (!preset) return;
      readDraftInputs();
      state.draftConfig = applyPresetToTextChannel(state.draftConfig, preset);
      state.testResult = null;
      render();
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-vision-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const preset = btn.dataset.visionPreset as 'glm' | 'gemini' | undefined;
      if (!preset) return;
      readDraftInputs();
      state.draftConfig = applyPresetToVisionChannel(state.draftConfig, preset);
      state.testResult = null;
      render();
    });
  });

  for (const inputId of [
    'cfg-text-baseurl',
    'cfg-text-model',
    'cfg-text-key',
    'cfg-vision-baseurl',
    'cfg-vision-model',
    'cfg-vision-key',
    'cfg-heal-max',
    'cfg-heal-watchdog',
  ]) {
    const inputEl = document.getElementById(inputId);
    inputEl?.addEventListener('input', () => {
      readDraftInputs(false);
    });
    inputEl?.addEventListener('change', () => {
      readDraftInputs(true);
    });
  }

  document.getElementById('toggle-text-key')?.addEventListener('click', () => {
    readDraftInputs();
    state.showTextKey = !state.showTextKey;
    render();
  });

  document.getElementById('toggle-vision-key')?.addEventListener('click', () => {
    readDraftInputs();
    state.showVisionKey = !state.showVisionKey;
    render();
  });

  document.getElementById('cfg-vision-enabled')?.addEventListener('click', () => {
    readDraftInputs();
    state.draftConfig.visionLLM.enabled = !state.draftConfig.visionLLM.enabled;
    render();
  });

  document.getElementById('cfg-vision-reuse')?.addEventListener('change', (evt) => {
    readDraftInputs();
    state.draftConfig.visionLLM.reuseTextChannel = (evt.target as HTMLInputElement).checked;
    render();
  });

  document.getElementById('btn-test-text')?.addEventListener('click', () => {
    void runConnectivityTest('text');
  });

  document.getElementById('btn-test-vision')?.addEventListener('click', () => {
    void runConnectivityTest('vision');
  });

  document.getElementById('btn-onboarding-save')?.addEventListener('click', () => {
    readDraftInputs();
    const permPromise = requestOptionalOriginSync(state.draftConfig.textLLM.baseUrl);
    void (async () => {
      if (permPromise) await permPromise;
      if (!state.draftConfig.textLLM.baseUrl || !state.draftConfig.textLLM.model || !state.draftConfig.textLLM.apiKey) {
        showToast('请完整填写 BaseURL、模型名称与 API Key', false);
        return;
      }
      state.draftConfig.onboardingCompleted = true;
      state.config = await saveConfig(state.draftConfig);
      state.draftConfig = cloneConfig(state.config);
      state.activeTab = 'dashboard';
      render();
      showToast('配置已保存，欢迎使用！');
    })();
  });

  // Dashboard switches
  document.getElementById('sw-master')?.addEventListener('click', () => {
    const nextVal = !state.config.switches.masterEnabled;
    void (async () => {
      state.config = await saveConfig({
        switches: { ...state.config.switches, masterEnabled: nextVal },
      });
      if (nextVal) {
        let ok = false;
        if (state.runtimeStatus.platform !== 'unknown') {
          ok = await dispatchEngineCommand(
            'START',
            state.runtimeStatus.tabId ?? state.activeTabId,
          );
        } else {
          const allRes = await sendMessage({ type: 'START_ALL_COURSE_TABS' });
          ok = allRes.ok;
          showToast(allRes.message, allRes.ok);
        }
        if (!ok) {
          state.config = await saveConfig({
            switches: { ...state.config.switches, masterEnabled: false },
          });
        }
      } else {
        await sendMessage({ type: 'STOP_ALL_COURSE_TABS' });
      }
      await refreshTelemetry();
      render();
    })();
  });

  document.getElementById('sw-dryrun')?.addEventListener('click', () => {
    void (async () => {
      state.config = await saveConfig({
        switches: { ...state.config.switches, debugDryRun: !state.config.switches.debugDryRun },
      });
      render();
    })();
  });

  document.getElementById('sw-video')?.addEventListener('click', () => {
    void (async () => {
      state.config = await saveConfig({
        switches: { ...state.config.switches, enableVideo: !state.config.switches.enableVideo },
      });
      render();
    })();
  });

  document.getElementById('sw-safe-rate')?.addEventListener('click', () => {
    void (async () => {
      const nextAllow = !state.config.switches.allowSafePlaybackRate;
      state.config = await saveConfig({
        switches: {
          ...state.config.switches,
          allowSafePlaybackRate: nextAllow,
          preferredPlaybackRate: nextAllow ? state.config.switches.preferredPlaybackRate : 1,
        },
      });
      render();
    })();
  });

  document.getElementById('sel-playback-rate')?.addEventListener('change', (evt) => {
    const rate = Number.parseFloat((evt.target as HTMLSelectElement).value) || 1;
    void (async () => {
      state.config = await saveConfig({
        switches: { ...state.config.switches, preferredPlaybackRate: rate },
      });
    })();
  });

  document.getElementById('sw-quiz')?.addEventListener('click', () => {
    void (async () => {
      state.config = await saveConfig({
        switches: { ...state.config.switches, enableQuiz: !state.config.switches.enableQuiz },
      });
      render();
    })();
  });

  document.getElementById('sw-healing')?.addEventListener('click', () => {
    void (async () => {
      state.config = await saveConfig({
        switches: {
          ...state.config.switches,
          enableSelfHealing: !state.config.switches.enableSelfHealing,
        },
      });
      render();
    })();
  });

  document.getElementById('btn-clear-hotpatch')?.addEventListener('click', () => {
    void (async () => {
      await clearSelectorOverrides();
      state.hotPatchCount = 0;
      render();
      showToast('已重置动态选择器热修复缓存');
    })();
  });

  document.getElementById('btn-engine-pause')?.addEventListener('click', () => {
    void dispatchEngineCommand('PAUSE', state.runtimeStatus.tabId ?? state.activeTabId);
  });
  document.getElementById('btn-engine-resume')?.addEventListener('click', () => {
    void dispatchEngineCommand('RESUME', state.runtimeStatus.tabId ?? state.activeTabId);
  });
  document.getElementById('btn-engine-stop')?.addEventListener('click', () => {
    void (async () => {
      await dispatchEngineCommand('STOP', state.runtimeStatus.tabId ?? state.activeTabId);
      await refreshTelemetry();
    })();
  });

  document.getElementById('btn-start-all-tabs')?.addEventListener('click', () => {
    void (async () => {
      const res = await sendMessage({ type: 'START_ALL_COURSE_TABS' });
      showToast(res.message, res.ok);
      await refreshTelemetry();
      render();
    })();
  });

  document.getElementById('btn-stop-all-tabs')?.addEventListener('click', () => {
    void (async () => {
      const res = await sendMessage({ type: 'STOP_ALL_COURSE_TABS' });
      showToast(`已停止 ${res.stoppedTabIds.length} 个托管课程页`);
      await refreshTelemetry();
      render();
    })();
  });

  document.querySelectorAll<HTMLButtonElement>('[data-focus-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tabId = Number(btn.dataset.focusTab);
      if (!Number.isFinite(tabId)) return;
      void (async () => {
        try {
          await chrome.tabs.update(tabId, { active: true });
          await refreshTelemetry();
        } catch {
          showToast('无法切换到目标标签页（可能已被关闭）', false);
        }
      })();
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-start-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tabId = Number(btn.dataset.startTab);
      if (!Number.isFinite(tabId)) return;
      void (async () => {
        await dispatchEngineCommand('START', tabId);
        await refreshTelemetry();
      })();
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-stop-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tabId = Number(btn.dataset.stopTab);
      if (!Number.isFinite(tabId)) return;
      void (async () => {
        await dispatchEngineCommand('STOP', tabId);
        await refreshTelemetry();
      })();
    });
  });

  document.getElementById('btn-jump-logs')?.addEventListener('click', () => {
    state.activeTab = 'logs';
    render();
  });
  document.getElementById('btn-quick-export-log')?.addEventListener('click', () => {
    void exportLogs('log');
  });

  // Settings tab
  document.getElementById('btn-save-settings')?.addEventListener('click', () => {
    readDraftInputs();
    const permText = requestOptionalOriginSync(state.draftConfig.textLLM.baseUrl);
    void (async () => {
      if (permText) await permText;
      state.config = await saveConfig(state.draftConfig);
      state.draftConfig = cloneConfig(state.config);
      showToast('设置已保存');
    })();
  });

  // Logs tab
  document.querySelectorAll<HTMLButtonElement>('[data-log-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const filter = btn.dataset.logFilter as 'ALL' | LogLevel | undefined;
      if (!filter) return;
      state.logFilter = filter;
      render();
    });
  });
  document.getElementById('btn-export-json')?.addEventListener('click', () => {
    void exportLogs('json');
  });
  document.getElementById('btn-export-log')?.addEventListener('click', () => {
    void exportLogs('log');
  });
  document.getElementById('btn-clear-logs')?.addEventListener('click', () => {
    void (async () => {
      await sendMessage({ type: 'LOG_CLEAR' });
      state.logs = [];
      render();
      showToast('已清空本地日志');
    })();
  });
}

async function refreshTelemetry(): Promise<void> {
  try {
    const [statusRes, allTabsRes, logRes, selectors] = await Promise.all([
      sendMessage({ type: 'ENGINE_CONTROL', payload: { command: 'GET_STATUS' } }),
      sendMessage({ type: 'GET_ALL_TAB_STATUSES' }),
      sendMessage({ type: 'LOG_QUERY', payload: { limit: 120 } }),
      getDynamicSelectors(),
    ]);
    if (allTabsRes.ok) {
      state.allTabStatuses = allTabsRes.tabs;
      state.activeTabId = allTabsRes.activeTabId;
      state.maxConcurrentTabs = allTabsRes.maxConcurrentTabs || MAX_CONCURRENT_TABS;
    }
    const activeTabEntry =
      state.activeTabId !== undefined
        ? state.allTabStatuses.find((t) => t.tabId === state.activeTabId)
        : undefined;
    if (activeTabEntry) {
      state.runtimeStatus = activeTabEntry;
    } else if (statusRes.ok && statusRes.status) {
      state.runtimeStatus = statusRes.status;
    }
    if (logRes.ok) {
      state.logs = logRes.entries;
    }
    state.hotPatchCount = Object.keys(selectors).length;
    if (
      shouldAutoRenderOnStatusUpdate({
        onboardingCompleted: state.config.onboardingCompleted,
        activeTab: state.activeTab,
        isEditingFormControl: isEditingFormControl(),
      }) ||
      (state.config.onboardingCompleted && state.activeTab === 'logs' && !isEditingFormControl())
    ) {
      render();
    }
  } catch {
    // Ignore transient polling failures
  }
}

async function bootstrap(): Promise<void> {
  if (chrome.windows?.getCurrent) {
    try {
      const win = await chrome.windows.getCurrent();
      currentWindowId = win.id;
    } catch {
      currentWindowId = undefined;
    }
  }
  state.config = await getConfig();
  state.draftConfig = cloneConfig(state.config);
  state.runtimeStatus = await getRuntimeStatus();
  render();
  await refreshTelemetry();

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    let shouldRefreshUi = false;

    const tabStatusesChange = changes[STORAGE_KEYS.TAB_STATUSES];
    if (tabStatusesChange?.newValue) {
      const tabMap = tabStatusesChange.newValue as TabStatusMap;
      if (state.allTabStatuses.length > 0) {
        state.allTabStatuses = state.allTabStatuses.map((existing) =>
          existing.tabId !== undefined && tabMap[String(existing.tabId)]
            ? tabMap[String(existing.tabId)]!
            : existing,
        );
      }
      if (state.activeTabId !== undefined && tabMap[String(state.activeTabId)]) {
        state.runtimeStatus = tabMap[String(state.activeTabId)]!;
      }
      shouldRefreshUi = true;
    }

    const statusChange = changes[STORAGE_KEYS.RUNTIME_STATUS];
    if (statusChange?.newValue && state.activeTabId === undefined) {
      state.runtimeStatus = statusChange.newValue as EngineRuntimeStatus;
      shouldRefreshUi = true;
    }

    if (
      shouldRefreshUi &&
      shouldAutoRenderOnStatusUpdate({
        onboardingCompleted: state.config.onboardingCompleted,
        activeTab: state.activeTab,
        isEditingFormControl: isEditingFormControl(),
      })
    ) {
      render();
    }
  });

  const onTabActivated = (): void => {
    void refreshTelemetry();
  };
  chrome.tabs?.onActivated?.addListener(onTabActivated);

  pollTimer = setInterval(() => {
    void refreshTelemetry();
  }, 2500);

  window.addEventListener('unload', () => {
    if (pollTimer) clearInterval(pollTimer);
    chrome.tabs?.onActivated?.removeListener(onTabActivated);
  });
}

void bootstrap();
