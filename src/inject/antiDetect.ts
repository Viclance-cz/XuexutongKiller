import { BRIDGE_NAMESPACE, type MainBridgeMessage } from '@/types/contracts';

(() => {
  const GUARD_KEY = Symbol.for('xcz.antiDetect.installed');
  const win = window as unknown as Record<symbol, boolean>;
  if (win[GUARD_KEY]) return;
  win[GUARD_KEY] = true;

  let enabled = true;

  const BLOCKED_WINDOW_OR_DOC_EVENTS = new Set([
    'visibilitychange',
    'webkitvisibilitychange',
    'blur',
    'pagehide',
    'freeze',
  ]);

  // 1. 伪装 Document 可见性与隐藏状态属性
  const patchDocumentGetter = <T>(prop: string, spoofValue: T): void => {
    try {
      const desc = Object.getOwnPropertyDescriptor(Document.prototype, prop);
      const originalGetter = desc?.get;
      Object.defineProperty(Document.prototype, prop, {
        configurable: true,
        enumerable: desc?.enumerable ?? true,
        get(this: Document): T {
          if (enabled) return spoofValue;
          return originalGetter ? (originalGetter.call(this) as T) : spoofValue;
        },
      });
    } catch {
      // Ignore non-configurable environments
    }
  };

  patchDocumentGetter('visibilityState', 'visible');
  patchDocumentGetter('webkitVisibilityState', 'visible');
  patchDocumentGetter('hidden', false);
  patchDocumentGetter('webkitHidden', false);

  // 2. 伪装 document.hasFocus()
  try {
    const origHasFocus = Document.prototype.hasFocus;
    Document.prototype.hasFocus = function patchedHasFocus(this: Document): boolean {
      if (enabled) return true;
      return origHasFocus.call(this);
    };
  } catch {
    // Ignore
  }

  // 3. 拦截 window.onblur / document.onvisibilitychange 等内联属性赋值
  const neutraliseEventProperty = (targetProto: object, prop: string): void => {
    try {
      const desc = Object.getOwnPropertyDescriptor(targetProto, prop);
      const storedHandlers = new WeakMap<object, unknown>();
      Object.defineProperty(targetProto, prop, {
        configurable: true,
        enumerable: desc?.enumerable ?? true,
        get(this: object) {
          if (enabled) return null;
          return storedHandlers.get(this) ?? (desc?.get ? desc.get.call(this) : null);
        },
        set(this: object, fn: unknown) {
          storedHandlers.set(this, fn);
          if (!enabled && desc?.set) {
            desc.set.call(this, fn);
          }
        },
      });
    } catch {
      // Ignore
    }
  };

  neutraliseEventProperty(window, 'onblur');
  neutraliseEventProperty(window, 'onpagehide');
  neutraliseEventProperty(Document.prototype, 'onvisibilitychange');
  neutraliseEventProperty(Document.prototype, 'onwebkitvisibilitychange');

  // 4. 拦截 window/document 上注册的切屏/失焦监听器（保留表单元素自身的 blur 事件）
  const wrappedListenerMap = new WeakMap<EventListener, EventListener>();
  const origAddEventListener = EventTarget.prototype.addEventListener;
  const origRemoveEventListener = EventTarget.prototype.removeEventListener;

  EventTarget.prototype.addEventListener = function patchedAddEventListener(
    this: EventTarget,
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ): void {
    if (
      listener &&
      (this === window || this === document) &&
      BLOCKED_WINDOW_OR_DOC_EVENTS.has(type)
    ) {
      if (typeof listener === 'function') {
        let wrapped = wrappedListenerMap.get(listener);
        if (!wrapped) {
          wrapped = function guardedListener(this: EventTarget, evt: Event): void {
            if (enabled && (evt.target === window || evt.target === document)) {
              return;
            }
            listener.call(this, evt);
          };
          wrappedListenerMap.set(listener, wrapped);
        }
        origAddEventListener.call(this, type, wrapped, options);
        return;
      }

      const wrappedObj: EventListenerObject = {
        handleEvent(evt: Event) {
          if (enabled && (evt.target === window || evt.target === document)) {
            return;
          }
          listener.handleEvent(evt);
        },
      };
      origAddEventListener.call(this, type, wrappedObj, options);
      return;
    }

    origAddEventListener.call(this, type, listener, options);
  };

  EventTarget.prototype.removeEventListener = function patchedRemoveEventListener(
    this: EventTarget,
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ): void {
    if (typeof listener === 'function') {
      const wrapped = wrappedListenerMap.get(listener);
      if (wrapped) {
        origRemoveEventListener.call(this, type, wrapped, options);
      }
    }
    origRemoveEventListener.call(this, type, listener, options);
  };

  // 5. 捕获阶段兜底阻断文档级切屏/失焦事件冒泡
  const captureBlocker = (evt: Event): void => {
    if (!enabled) return;
    if (evt.target === window || evt.target === document) {
      evt.stopImmediatePropagation();
    }
  };

  for (const evtName of ['visibilitychange', 'webkitvisibilitychange'] as const) {
    origAddEventListener.call(document, evtName, captureBlocker, true);
    origAddEventListener.call(window, evtName, captureBlocker, true);
  }
  origAddEventListener.call(window, 'blur', captureBlocker, true);

  // 6. 接收 ISOLATED 世界启停指令
  origAddEventListener.call(window, 'message', (event: Event) => {
    const msgEvent = event as MessageEvent;
    if (msgEvent.source !== window) return;
    const data = msgEvent.data as MainBridgeMessage | undefined;
    if (!data || data.namespace !== BRIDGE_NAMESPACE) return;

    if (data.kind === 'ANTI_DETECT_SET_ENABLED') {
      enabled = Boolean(data.enabled);
    }
  });

  const statusMsg: MainBridgeMessage = {
    namespace: BRIDGE_NAMESPACE,
    kind: 'ANTI_DETECT_STATUS',
    active: true,
  };
  window.postMessage(statusMsg, '*');
})();
