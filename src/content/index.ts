import { resolveAdapterForUrl } from '@/adapters';
import { LearningEngine } from '@/content/engine';
import { pushEngineStatus } from '@/content/runtimeRpc';
import type { RuntimeMessage, RuntimeResponseMap } from '@/types/contracts';
import { sleep } from '@/utils/humanize';
import { createLogger } from '@/utils/logger';
import { createDefaultRuntimeStatus, getConfig } from '@/utils/storage';

const logger = createLogger('ContentEntry');
const MOUNT_GUARD_KEY = Symbol.for('xcz.contentEntry.mounted');

if (window === window.top) {
  const winRecord = window as unknown as Record<symbol, boolean>;
  if (!winRecord[MOUNT_GUARD_KEY]) {
    winRecord[MOUNT_GUARD_KEY] = true;

    const adapter = resolveAdapterForUrl(window.location.href);
    const engine = adapter ? new LearningEngine(adapter) : null;

    if (adapter && engine) {
      logger.info('已挂载平台适配器与 FSM 状态机', {
        platform: adapter.platform,
        url: window.location.href,
      });
      void pushEngineStatus(engine.getStatus());
    } else {
      logger.debug('当前页面无匹配平台适配器，仅保持被动挂载', {
        url: window.location.href,
      });
    }

    chrome.runtime.onMessage.addListener((message: RuntimeMessage, _sender, sendResponse) => {
      if (message.type !== 'ENGINE_CONTROL') return false;

      if (!engine) {
        const response: RuntimeResponseMap['ENGINE_CONTROL'] = {
          ok: false,
          status: {
            ...createDefaultRuntimeStatus(),
            pageUrl: window.location.href,
            lastAction: '当前网页不在学习通/U校园课程域名范围内',
          },
          error: '当前页面未匹配学习通或 U校园课程适配器',
        };
        sendResponse(response);
        return true;
      }

      switch (message.payload.command) {
        case 'START':
          void engine.start();
          break;
        case 'PAUSE':
          engine.pause();
          break;
        case 'RESUME':
          engine.resume();
          break;
        case 'STOP':
          engine.stop('控制台指令停止');
          break;
        case 'GET_STATUS':
          break;
      }

      const response: RuntimeResponseMap['ENGINE_CONTROL'] = {
        ok: true,
        status: engine.getStatus(),
      };
      sendResponse(response);
      return true;
    });

    // 无人值守模式：若总开关已开启，页面跳转加载完成后自动恢复执行（非课程学习页保持待命）
    if (adapter && engine) {
      void (async () => {
        try {
          await sleep(1200);
          const cfg = await getConfig();
          if (!cfg.switches.masterEnabled || !cfg.onboardingCompleted) {
            return;
          }
          const canAutoStart = adapter.isAutoStartPage
            ? adapter.isAutoStartPage(window.location.href)
            : true;
          if (!canAutoStart) {
            logger.info('当前为非课程学习页，保持待命，进入章节学习页后将自动恢复托管', {
              url: window.location.href,
            });
            void pushEngineStatus({
              ...engine.getStatus(),
              lastAction: '当前为非课程学习页，进入章节页后自动恢复',
            });
            return;
          }
          logger.info('检测到无人值守托管已启用，自动恢复状态机运行');
          void engine.start();
        } catch (err) {
          logger.warn('检查自动恢复配置失败', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      })();
    }

    window.addEventListener('beforeunload', () => {
      engine?.dispose();
    });
  }
}
