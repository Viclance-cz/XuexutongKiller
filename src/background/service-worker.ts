import {
  MAX_CONCURRENT_TABS,
  type EngineRuntimeStatus,
  type ManagedTabMap,
  type PlatformId,
  type RuntimeMessage,
  type RuntimeResponseMap,
  type TabStatusMap,
} from '@/types/contracts';
import { callLlmProxy, testChannelConnection } from '@/background/apiProxy';
import { sleep } from '@/utils/humanize';
import {
  appendLogToIdb,
  clearLogsInIdb,
  createLogger,
  formatLogsAsJson,
  formatLogsAsText,
  queryLogsFromIdb,
} from '@/utils/logger';
import { detectPlatformFromUrl, isStudyUrl } from '@/utils/platformUrls';
import {
  createDefaultRuntimeStatus,
  ensureDefaultConfigInitialized,
  getConfig,
  getManagedTabs,
  getRuntimeStatus,
  getTabStatuses,
  saveManagedTabs,
  saveRuntimeStatus,
  saveTabStatuses,
} from '@/utils/storage';

export { detectPlatformFromUrl };

const logger = createLogger('ServiceWorker');
let lastCaptureAt = 0;
let tabStateQueue: Promise<unknown> = Promise.resolve();

function runTabStateAtomic<T>(fn: () => Promise<T>): Promise<T> {
  const next = tabStateQueue.then(fn, fn);
  tabStateQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

export function evaluateConcurrencySlot(params: {
  managedTabs: ManagedTabMap;
  tabStatuses: TabStatusMap;
  targetTabId: number;
  maxConcurrent?: number;
  now?: number;
}): { allowed: boolean; activeCount: number; reason?: string } {
  const maxConcurrent = params.maxConcurrent ?? MAX_CONCURRENT_TABS;
  const now = params.now ?? Date.now();
  const activeIds = new Set<number>();

  for (const entry of Object.values(params.managedTabs)) {
    if (entry.tabId !== params.targetTabId) {
      activeIds.add(entry.tabId);
    }
  }

  for (const status of Object.values(params.tabStatuses)) {
    if (
      typeof status.tabId === 'number' &&
      status.tabId !== params.targetTabId &&
      status.state !== 'IDLE' &&
      status.state !== 'COMPLETED' &&
      now - status.updatedAt < 120_000
    ) {
      activeIds.add(status.tabId);
    }
  }

  const targetStatus = params.tabStatuses[String(params.targetTabId)];
  const isAlreadyManaged =
    Boolean(params.managedTabs[String(params.targetTabId)]) ||
    Boolean(
      targetStatus &&
        targetStatus.state !== 'IDLE' &&
        targetStatus.state !== 'COMPLETED' &&
        now - targetStatus.updatedAt < 120_000,
    );

  const activeCount = activeIds.size;
  if (isAlreadyManaged) {
    return { allowed: true, activeCount };
  }

  if (activeCount >= maxConcurrent) {
    return {
      allowed: false,
      activeCount,
      reason: `同时托管课程数已达上限 (${maxConcurrent} 个)，请先停止其中一个课程页`,
    };
  }

  return { allowed: true, activeCount };
}

async function setTabAutoDiscardable(tabId: number, autoDiscardable: boolean): Promise<void> {
  try {
    if (chrome.tabs?.update) {
      await chrome.tabs.update(tabId, { autoDiscardable });
    }
  } catch {
    // Ignore unsupported tab update errors
  }
}

async function upsertTabStatus(status: EngineRuntimeStatus): Promise<void> {
  if (typeof status.tabId !== 'number') return;
  await runTabStateAtomic(async () => {
    const [tabStatuses, managedTabs] = await Promise.all([getTabStatuses(), getManagedTabs()]);
    const key = String(status.tabId);
    const nextStatuses: TabStatusMap = {
      ...tabStatuses,
      [key]: {
        ...status,
        updatedAt: Date.now(),
      },
    };
    await saveTabStatuses(nextStatuses);

    if (status.state === 'COMPLETED' && managedTabs[key]) {
      const nextManaged = { ...managedTabs };
      delete nextManaged[key];
      await saveManagedTabs(nextManaged);
      await setTabAutoDiscardable(status.tabId!, true);
    }
  });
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

if (typeof chrome !== 'undefined') {
  chrome.runtime?.onInstalled?.addListener((details) => {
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
}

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

    case 'CAPTURE_VISIBLE_TAB': {
      try {
        if (sender.tab && sender.tab.active === false) {
          return { ok: false, error: '课程标签页未处于激活状态，已跳过截屏以避免误截其他网页' };
        }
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
      const nextStatus: EngineRuntimeStatus = {
        ...message.payload,
        tabId: sender.tab?.id ?? message.payload.tabId,
        tabTitle: sender.tab?.title ?? message.payload.tabTitle,
        pageUrl: sender.tab?.url ?? message.payload.pageUrl,
        updatedAt: Date.now(),
      };
      await upsertTabStatus(nextStatus);
      if (!sender.tab || sender.tab.active === true) {
        await saveRuntimeStatus(nextStatus);
      }
      return { ok: true };
    }

    case 'GET_ALL_TAB_STATUSES': {
      const [openCourseTabs, activeTabs] = await Promise.all([
        chrome.tabs.query({ url: ['https://*.chaoxing.com/*', 'https://*.unipus.cn/*'] }),
        chrome.tabs.query({ active: true, currentWindow: true }),
      ]);
      const activeTabId = activeTabs[0]?.id;
      const openTabIdSet = new Set(
        openCourseTabs.map((t) => t.id).filter((id): id is number => typeof id === 'number'),
      );

      const tabs = await runTabStateAtomic(async () => {
        const [tabStatuses, managedTabs] = await Promise.all([getTabStatuses(), getManagedTabs()]);
        let statusesChanged = false;
        let managedChanged = false;
        const nextStatuses: TabStatusMap = { ...tabStatuses };
        const nextManaged: ManagedTabMap = { ...managedTabs };

        for (const key of Object.keys(nextStatuses)) {
          const id = Number(key);
          if (!openTabIdSet.has(id)) {
            delete nextStatuses[key];
            statusesChanged = true;
          }
        }
        for (const key of Object.keys(nextManaged)) {
          const id = Number(key);
          if (!openTabIdSet.has(id)) {
            delete nextManaged[key];
            managedChanged = true;
          }
        }

        if (statusesChanged) await saveTabStatuses(nextStatuses);
        if (managedChanged) await saveManagedTabs(nextManaged);

        return openCourseTabs
          .filter((tab): tab is chrome.tabs.Tab & { id: number } => typeof tab.id === 'number')
          .map((tab) => {
            const stored = nextStatuses[String(tab.id)];
            const platform = detectPlatformFromUrl(tab.url);
            if (stored) {
              return {
                ...stored,
                tabId: tab.id,
                tabTitle: tab.title ?? stored.tabTitle,
                pageUrl: tab.url ?? stored.pageUrl,
                platform: stored.platform === 'unknown' ? platform : stored.platform,
              };
            }
            return {
              ...createDefaultRuntimeStatus(),
              platform,
              tabId: tab.id,
              tabTitle: tab.title,
              pageUrl: tab.url,
              lastAction: isStudyUrl(tab.url) ? '课程页就绪，等待启动' : '非学习页待命中',
            };
          });
      });

      return {
        ok: true,
        tabs,
        activeTabId,
        maxConcurrentTabs: MAX_CONCURRENT_TABS,
      };
    }

    case 'START_ALL_COURSE_TABS': {
      const openCourseTabs = await chrome.tabs.query({
        url: ['https://*.chaoxing.com/*', 'https://*.unipus.cn/*'],
      });
      const studyTabs = openCourseTabs.filter(
        (t): t is chrome.tabs.Tab & { id: number } =>
          typeof t.id === 'number' && isStudyUrl(t.url),
      );
      if (studyTabs.length === 0) {
        return {
          ok: false,
          startedTabIds: [],
          skippedCount: 0,
          message: '未检测到可托管的学习通或 U校园章节学习页',
        };
      }

      const startedTabIds: number[] = [];
      let skippedCount = 0;

      for (const tab of studyTabs) {
        const slotCheck = await runTabStateAtomic(async () => {
          const [managedTabs, tabStatuses] = await Promise.all([getManagedTabs(), getTabStatuses()]);
          const check = evaluateConcurrencySlot({
            managedTabs,
            tabStatuses,
            targetTabId: tab.id,
            maxConcurrent: MAX_CONCURRENT_TABS,
          });
          if (!check.allowed) return check;
          await saveManagedTabs({
            ...managedTabs,
            [String(tab.id)]: {
              tabId: tab.id,
              platform: detectPlatformFromUrl(tab.url),
              autoResume: true,
              startedAt: Date.now(),
            },
          });
          return check;
        });

        if (!slotCheck.allowed) {
          skippedCount++;
          continue;
        }

        await setTabAutoDiscardable(tab.id, false);
        const res = await sendControlWithAutoInject(tab, {
          type: 'ENGINE_CONTROL',
          payload: { command: 'START', tabId: tab.id },
        });
        if (res?.ok) {
          startedTabIds.push(tab.id);
          if (res.status) {
            await upsertTabStatus({
              ...res.status,
              tabId: tab.id,
              tabTitle: tab.title,
              pageUrl: tab.url,
            });
          }
        } else {
          skippedCount++;
          await runTabStateAtomic(async () => {
            const managed = await getManagedTabs();
            if (managed[String(tab.id)]) {
              const next = { ...managed };
              delete next[String(tab.id)];
              await saveManagedTabs(next);
            }
          });
          await setTabAutoDiscardable(tab.id, true);
        }
      }

      const msg =
        startedTabIds.length > 0
          ? skippedCount > 0
            ? `已启动 ${startedTabIds.length} 个课程页（${skippedCount} 个因达到 ${MAX_CONCURRENT_TABS} 个并发上限或未就绪跳过）`
            : `已同时启动 ${startedTabIds.length} 个课程页托管`
          : `未能启动任何课程页（并发上限 ${MAX_CONCURRENT_TABS}）`;

      return {
        ok: startedTabIds.length > 0,
        startedTabIds,
        skippedCount,
        message: msg,
      };
    }

    case 'STOP_ALL_COURSE_TABS': {
      const targetTabIds = await runTabStateAtomic(async () => {
        const [managedTabs, tabStatuses] = await Promise.all([getManagedTabs(), getTabStatuses()]);
        const ids = new Set<number>();
        for (const entry of Object.values(managedTabs)) {
          ids.add(entry.tabId);
        }
        for (const st of Object.values(tabStatuses)) {
          if (typeof st.tabId === 'number' && st.state !== 'IDLE' && st.state !== 'COMPLETED') {
            ids.add(st.tabId);
          }
        }
        await saveManagedTabs({});
        return Array.from(ids);
      });

      const stoppedTabIds: number[] = [];
      for (const tabId of targetTabIds) {
        await setTabAutoDiscardable(tabId, true);
        try {
          const tab = await chrome.tabs.get(tabId);
          const res = await sendControlWithAutoInject(tab, {
            type: 'ENGINE_CONTROL',
            payload: { command: 'STOP', tabId },
          });
          if (res?.status) {
            await upsertTabStatus({
              ...res.status,
              tabId,
              tabTitle: tab.title,
              pageUrl: tab.url,
            });
          }
          stoppedTabIds.push(tabId);
        } catch {
          // Tab already closed
        }
      }

      return { ok: true, stoppedTabIds };
    }

    case 'CHECK_TAB_AUTO_START': {
      const tabId = sender.tab?.id;
      const tabUrl = sender.tab?.url;
      if (typeof tabId !== 'number' || !isStudyUrl(tabUrl)) {
        return { ok: true, shouldStart: false, tabId };
      }

      const cfg = await getConfig();
      if (!cfg.onboardingCompleted) {
        return { ok: true, shouldStart: false, tabId };
      }

      const decision = await runTabStateAtomic(async () => {
        const [managedTabs, tabStatuses] = await Promise.all([getManagedTabs(), getTabStatuses()]);
        const existingManaged = managedTabs[String(tabId)];
        if (existingManaged?.autoResume) {
          return { shouldStart: true };
        }
        if (!cfg.switches.masterEnabled) {
          return { shouldStart: false };
        }
        const check = evaluateConcurrencySlot({
          managedTabs,
          tabStatuses,
          targetTabId: tabId,
          maxConcurrent: MAX_CONCURRENT_TABS,
        });
        if (!check.allowed) {
          return { shouldStart: false, reason: check.reason };
        }
        await saveManagedTabs({
          ...managedTabs,
          [String(tabId)]: {
            tabId,
            platform: detectPlatformFromUrl(tabUrl),
            autoResume: true,
            startedAt: Date.now(),
          },
        });
        return { shouldStart: true };
      });

      if (decision.shouldStart) {
        await setTabAutoDiscardable(tabId, false);
      }
      return {
        ok: true,
        shouldStart: decision.shouldStart,
        tabId,
        reason: decision.reason,
      };
    }

    case 'ENGINE_CONTROL': {
      const activeTab = await resolveActiveTab(message.payload.tabId);
      const activePlatform = detectPlatformFromUrl(activeTab?.url);

      if (message.payload.command === 'GET_STATUS') {
        if (activeTab && typeof activeTab.id === 'number' && activePlatform !== 'unknown') {
          const liveRes = await sendControlWithAutoInject(activeTab, message);
          if (liveRes?.ok && liveRes.status) {
            const enriched: EngineRuntimeStatus = {
              ...liveRes.status,
              tabId: activeTab.id,
              tabTitle: activeTab.title,
              pageUrl: activeTab.url,
            };
            await upsertTabStatus(enriched);
            await saveRuntimeStatus(enriched);
            return { ...liveRes, status: enriched };
          }
          return {
            ok: true,
            status: {
              ...createDefaultRuntimeStatus(),
              platform: activePlatform,
              tabId: activeTab.id,
              tabTitle: activeTab.title,
              pageUrl: activeTab.url,
              lastAction: '已识别课程页面，正在连接自动化引擎...',
            },
          };
        }

        const stored = await getRuntimeStatus();
        if (
          stored.state !== 'IDLE' &&
          stored.state !== 'COMPLETED' &&
          Date.now() - stored.updatedAt < 60_000
        ) {
          if (typeof stored.tabId === 'number') {
            try {
              await chrome.tabs.get(stored.tabId);
              return { ok: true, status: stored };
            } catch {
              // Tab no longer exists
            }
          } else {
            return { ok: true, status: stored };
          }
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

      if (message.payload.command === 'START') {
        if (!isStudyUrl(activeTab.url)) {
          await setTabAutoDiscardable(activeTab.id, true);
        } else {
          const slotCheck = await runTabStateAtomic(async () => {
            const [managedTabs, tabStatuses] = await Promise.all([
              getManagedTabs(),
              getTabStatuses(),
            ]);
            const check = evaluateConcurrencySlot({
              managedTabs,
              tabStatuses,
              targetTabId: activeTab.id!,
              maxConcurrent: MAX_CONCURRENT_TABS,
            });
            if (!check.allowed) return check;
            await saveManagedTabs({
              ...managedTabs,
              [String(activeTab.id!)]: {
                tabId: activeTab.id!,
                platform: activePlatform,
                autoResume: true,
                startedAt: Date.now(),
              },
            });
            return check;
          });

          if (!slotCheck.allowed) {
            return {
              ok: false,
              error: slotCheck.reason,
            };
          }
          await setTabAutoDiscardable(activeTab.id, false);
        }
      } else if (message.payload.command === 'STOP') {
        await runTabStateAtomic(async () => {
          const managedTabs = await getManagedTabs();
          if (managedTabs[String(activeTab.id!)]) {
            const next = { ...managedTabs };
            delete next[String(activeTab.id!)];
            await saveManagedTabs(next);
          }
        });
        await setTabAutoDiscardable(activeTab.id, true);
      }

      const response = await sendControlWithAutoInject(activeTab, message);
      if (!response) {
        if (message.payload.command === 'START') {
          await runTabStateAtomic(async () => {
            const managed = await getManagedTabs();
            if (managed[String(activeTab.id!)]) {
              const next = { ...managed };
              delete next[String(activeTab.id!)];
              await saveManagedTabs(next);
            }
          });
          await setTabAutoDiscardable(activeTab.id, true);
        }
        return {
          ok: false,
          error: '无法连接课程页面脚本，请按 F5 刷新课程页后重试',
        };
      }
      if (response.status) {
        if (
          message.payload.command === 'START' &&
          (!isStudyUrl(activeTab.url) || response.status.state === 'IDLE')
        ) {
          await runTabStateAtomic(async () => {
            const managed = await getManagedTabs();
            if (managed[String(activeTab.id!)]) {
              const next = { ...managed };
              delete next[String(activeTab.id!)];
              await saveManagedTabs(next);
            }
          });
          await setTabAutoDiscardable(activeTab.id, true);
        }
        const enriched: EngineRuntimeStatus = {
          ...response.status,
          tabId: activeTab.id,
          tabTitle: activeTab.title,
          pageUrl: activeTab.url,
        };
        await upsertTabStatus(enriched);
        if (activeTab.active) {
          await saveRuntimeStatus(enriched);
        }
        return { ...response, status: enriched };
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

if (typeof chrome !== 'undefined') {
  chrome.tabs?.onRemoved?.addListener((tabId) => {
    void runTabStateAtomic(async () => {
      const [tabStatuses, managedTabs] = await Promise.all([getTabStatuses(), getManagedTabs()]);
      const key = String(tabId);
      if (key in tabStatuses) {
        const nextStatuses = { ...tabStatuses };
        delete nextStatuses[key];
        await saveTabStatuses(nextStatuses);
      }
      if (key in managedTabs) {
        const nextManaged = { ...managedTabs };
        delete nextManaged[key];
        await saveManagedTabs(nextManaged);
      }
    });
  });

  chrome.runtime?.onMessage?.addListener((message: RuntimeMessage, sender, sendResponse) => {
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
}
