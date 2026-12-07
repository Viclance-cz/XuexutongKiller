import type { PlatformId, RuntimeMessage, RuntimeResponseMap } from '@/types/contracts';
import { callLlmProxy, testChannelConnection } from '@/background/apiProxy';
import { synthesizeSpeech } from '@/background/ttsService';
import { arrayBufferToBase64 } from '@/utils/audioCodec';
import { sleep } from '@/utils/humanize';
import {
  appendLogToIdb,
  clearLogsInIdb,
  createLogger,
  formatLogsAsJson,
  formatLogsAsText,
  queryLogsFromIdb,
} from '@/utils/logger';
import {
  createDefaultRuntimeStatus,
  ensureDefaultConfigInitialized,
  getRuntimeStatus,
  saveRuntimeStatus,
} from '@/utils/storage';

const logger = createLogger('ServiceWorker');
let lastCaptureAt = 0;

export function detectPlatformFromUrl(url?: string): PlatformId {
  if (!url) return 'unknown';
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    if (hostname === 'chaoxing.com' || hostname.endsWith('.chaoxing.com')) {
      return 'chaoxing';
    }
    if (hostname === 'unipus.cn' || hostname.endsWith('.unipus.cn')) {
      return 'unipus';
    }
  } catch {
    if (/chaoxing\.com/i.test(url)) return 'chaoxing';
    if (/unipus\.cn/i.test(url)) return 'unipus';
  }
  return 'unknown';
}

async function ensureContentScriptsInjected(tabId: number, tabUrl?: string): Promise<boolean> {
  if (detectPlatformFromUrl(tabUrl) === 'unknown') return false;
  const manifest = chrome.runtime.getManifest();
  const entries = manifest.content_scripts ?? [];
  let injectedAny = false;

  for (const entry of entries) {
    const files = entry.js ?? [];
    if (files.length === 0) continue;
    const world: `${chrome.scripting.ExecutionWorld}` =
      (entry as { world?: string }).world === 'MAIN' ? 'MAIN' : 'ISOLATED';
    try {
      await chrome.scripting.executeScript({
        target: { tabId, allFrames: Boolean(entry.all_frames) },
        files,
        world,
      });
      injectedAny = true;
    } catch (err) {
      logger.warn('动态注入内容脚本失败', {
        tabId,
        world,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return injectedAny;
}

async function sendControlWithAutoInject(
  tab: chrome.tabs.Tab,
  message: Extract<RuntimeMessage, { type: 'ENGINE_CONTROL' }>,
): Promise<RuntimeResponseMap['ENGINE_CONTROL'] | null> {
  if (typeof tab.id !== 'number') return null;

  try {
    const res = (await chrome.tabs.sendMessage(tab.id, message)) as
      | RuntimeResponseMap['ENGINE_CONTROL']
      | undefined;
    return res ?? null;
  } catch {
    const injected = await ensureContentScriptsInjected(tab.id, tab.url);
    if (!injected) return null;
    await sleep(500);
    try {
      const retryRes = (await chrome.tabs.sendMessage(tab.id, message)) as
        | RuntimeResponseMap['ENGINE_CONTROL']
        | undefined;
      return retryRes ?? null;
    } catch {
      return null;
    }
  }
}

chrome.runtime.onInstalled.addListener((details) => {
  void (async () => {
    try {
      await ensureDefaultConfigInitialized();
      if (chrome.sidePanel?.setOptions) {
        await chrome.sidePanel.setOptions({
          path: 'src/ui/sidepanel.html',
          enabled: true,
        });
      }
      // 扩展安装/刷新后，主动向已打开的学习通/U校园标签页补注脚本
      const openCourseTabs = await chrome.tabs.query({
        url: ['https://*.chaoxing.com/*', 'https://*.unipus.cn/*'],
      });
      for (const tab of openCourseTabs) {
        if (typeof tab.id === 'number') {
          await ensureContentScriptsInjected(tab.id, tab.url);
        }
      }
      logger.info('扩展安装/更新完成，配置已初始化', {
        reason: details.reason,
        activatedTabs: openCourseTabs.length,
      });
    } catch (err) {
      logger.error('初始化默认配置失败', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  })();
});

async function resolveActiveTab(explicitTabId?: number): Promise<chrome.tabs.Tab | undefined> {
  if (typeof explicitTabId === 'number') {
    try {
      return await chrome.tabs.get(explicitTabId);
    } catch {
      return undefined;
    }
  }
  const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return activeTab;
}

async function handleRuntimeMessage(
  message: RuntimeMessage,
  sender: chrome.runtime.MessageSender,
): Promise<RuntimeResponseMap[RuntimeMessage['type']]> {
  switch (message.type) {
    case 'LLM_REQUEST': {
      return await callLlmProxy(message.payload);
    }

    case 'LLM_TEST_CONNECTION': {
      return await testChannelConnection(message.payload.channel, message.payload.testVision);
    }

    case 'TTS_SYNTHESIZE': {
      try {
        const result = await synthesizeSpeech(message.payload);
        return {
          ok: true,
          audioBase64: arrayBufferToBase64(result.buffer),
          mimeType: result.mimeType,
          durationMs: result.durationMs,
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        logger.error('TTS 语音合成失败', { error: errMsg });
        return {
          ok: false,
          error: errMsg,
        };
      }
    }

    case 'CAPTURE_VISIBLE_TAB': {
      try {
        const now = Date.now();
        if (now - lastCaptureAt < 1200) {
          return { ok: false, error: '截图频率受限，本次降级为纯 DOM 自愈' };
        }
        lastCaptureAt = now;
        const windowId = sender.tab?.windowId ?? chrome.windows.WINDOW_ID_CURRENT;
        const format = message.payload?.format ?? 'jpeg';
        const quality = message.payload?.quality ?? 60;
        const dataUrl = await chrome.tabs.captureVisibleTab(windowId, {
          format,
          quality: format === 'jpeg' ? quality : undefined,
        });
        return { ok: true, dataUrl };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        logger.warn('可见标签页截图失败', { error: errMsg });
        return { ok: false, error: errMsg };
      }
    }

    case 'OPEN_SIDEPANEL': {
      try {
        const explicitWindowId = message.payload?.windowId ?? sender.tab?.windowId;
        if (typeof explicitWindowId === 'number') {
          await chrome.sidePanel.open({ windowId: explicitWindowId });
          return { ok: true };
        }
        const currentWindow = await chrome.windows.getLastFocused();
        if (typeof currentWindow.id !== 'number') {
          throw new Error('无法定位目标浏览器窗口');
        }
        await chrome.sidePanel.open({ windowId: currentWindow.id });
        return { ok: true };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    case 'ENGINE_STATUS_UPDATE': {
      await saveRuntimeStatus({
        ...message.payload,
        tabId: sender.tab?.id ?? message.payload.tabId,
        pageUrl: sender.tab?.url ?? message.payload.pageUrl,
      });
      return { ok: true };
    }

    case 'ENGINE_CONTROL': {
      const activeTab = await resolveActiveTab(message.payload.tabId);
      const activePlatform = detectPlatformFromUrl(activeTab?.url);

      if (message.payload.command === 'GET_STATUS') {
        if (activeTab && typeof activeTab.id === 'number' && activePlatform !== 'unknown') {
          const liveRes = await sendControlWithAutoInject(activeTab, message);
          if (liveRes?.ok && liveRes.status) {
            await saveRuntimeStatus({
              ...liveRes.status,
              tabId: activeTab.id,
              pageUrl: activeTab.url,
            });
            return liveRes;
          }
          return {
            ok: true,
            status: {
              ...createDefaultRuntimeStatus(),
              platform: activePlatform,
              tabId: activeTab.id,
              pageUrl: activeTab.url,
              lastAction: '已识别课程页面，正在连接自动化引擎...',
            },
          };
        }

        const stored = await getRuntimeStatus();
        if (stored.state !== 'IDLE' && stored.state !== 'COMPLETED') {
          return { ok: true, status: stored };
        }
        return {
          ok: true,
          status: {
            ...createDefaultRuntimeStatus(),
            platform: 'unknown',
            pageUrl: activeTab?.url,
          },
        };
      }

      if (!activeTab || typeof activeTab.id !== 'number' || activePlatform === 'unknown') {
        return {
          ok: false,
          error: '当前标签页不是学习通或 U校园课程页面，请先切换到课程学习页',
        };
      }

      const response = await sendControlWithAutoInject(activeTab, message);
      if (!response) {
        return {
          ok: false,
          error: '无法连接课程页面脚本，请按 F5 刷新课程页后重试',
        };
      }
      if (response.status) {
        await saveRuntimeStatus({
          ...response.status,
          tabId: activeTab.id,
          pageUrl: activeTab.url,
        });
      }
      return response;
    }

    case 'LOG_APPEND': {
      await appendLogToIdb(message.payload);
      return { ok: true };
    }

    case 'LOG_QUERY': {
      try {
        const entries = await queryLogsFromIdb(message.payload);
        return { ok: true, entries };
      } catch (err) {
        return {
          ok: false,
          entries: [],
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    case 'LOG_CLEAR': {
      try {
        await clearLogsInIdb();
        return { ok: true };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    case 'LOG_EXPORT': {
      try {
        const format = message.payload?.format ?? 'json';
        const entries = await queryLogsFromIdb({ limit: 2000 });
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        if (format === 'log') {
          return {
            ok: true,
            filename: `viclance-assistant-${stamp}.log`,
            mimeType: 'text/plain;charset=utf-8',
            content: formatLogsAsText(entries),
          };
        }
        return {
          ok: true,
          filename: `viclance-assistant-${stamp}.json`,
          mimeType: 'application/json;charset=utf-8',
          content: formatLogsAsJson(entries),
        };
      } catch (err) {
        return {
          ok: false,
          filename: 'viclance-error.log',
          mimeType: 'text/plain;charset=utf-8',
          content: '',
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
  }
}

chrome.runtime.onMessage.addListener((message: RuntimeMessage, sender, sendResponse) => {
  (async () => {
    try {
      const result = await handleRuntimeMessage(message, sender);
      sendResponse(result);
    } catch (err) {
      logger.error('Service Worker 消息处理异常', {
        type: message?.type,
        error: err instanceof Error ? err.message : String(err),
      });
      sendResponse({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  })();
  return true;
});
