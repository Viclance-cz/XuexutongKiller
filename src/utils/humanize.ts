import type { HumanClickOptions, HumanScrollOptions, HumanTypeOptions } from '@/types/contracts';

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, Math.max(0, ms));
  });
}

/**
 * Box-Muller 正态分布随机数生成
 */
export function gaussianRandom(mean: number, stdDev: number): number {
  let u = 0;
  let v = 0;
  while (u === 0) u = Math.random();
  while (v === 0) v = Math.random();
  const z = Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
  return mean + z * stdDev;
}

export async function gaussianDelay(
  meanMs: number,
  stdDevMs = meanMs * 0.25,
  minMs = 20,
  maxMs = meanMs * 3,
): Promise<void> {
  const sampled = Math.round(gaussianRandom(meanMs, stdDevMs));
  const clamped = Math.max(minMs, Math.min(maxMs, sampled));
  await sleep(clamped);
}

function getTargetDocument(el: Element): Document {
  return el.ownerDocument ?? document;
}

type WindowGlobals = Window & typeof globalThis;

function getTargetWindow(doc: Document): WindowGlobals {
  return (doc.defaultView ?? window) as WindowGlobals;
}

function pickHumanPoint(el: Element): { clientX: number; clientY: number } {
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) {
    return { clientX: rect.left, clientY: rect.top };
  }
  // 避开边缘像素，落在元素内部 60% 区域
  const offsetX = (0.2 + Math.random() * 0.6) * rect.width;
  const offsetY = (0.2 + Math.random() * 0.6) * rect.height;
  return {
    clientX: Math.round(rect.left + offsetX),
    clientY: Math.round(rect.top + offsetY),
  };
}

function dispatchPointerAndMouse(
  el: Element,
  type: 'over' | 'enter' | 'move' | 'down' | 'up',
  clientX: number,
  clientY: number,
  buttons: number,
): void {
  const doc = getTargetDocument(el);
  const win = getTargetWindow(doc);
  const bubbles = type !== 'enter';

  if (typeof win.PointerEvent === 'function') {
    el.dispatchEvent(
      new win.PointerEvent(`pointer${type}`, {
        bubbles,
        cancelable: type !== 'enter',
        composed: true,
        view: win,
        clientX,
        clientY,
        pointerId: 1,
        pointerType: 'mouse',
        isPrimary: true,
        buttons,
      }),
    );
  }

  el.dispatchEvent(
    new win.MouseEvent(`mouse${type}`, {
      bubbles,
      cancelable: type !== 'enter',
      composed: true,
      view: win,
      clientX,
      clientY,
      button: 0,
      buttons,
    }),
  );
}

export async function humanClick(el: Element, options: HumanClickOptions = {}): Promise<void> {
  const {
    scrollIntoView = true,
    preDelayMeanMs = 140,
    holdDurationRangeMs = [35, 95],
  } = options;

  if (scrollIntoView) {
    el.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'center' });
    await gaussianDelay(180, 50, 80, 400);
  }

  await gaussianDelay(preDelayMeanMs, preDelayMeanMs * 0.3, 30, 500);

  const { clientX, clientY } = pickHumanPoint(el);
  const doc = getTargetDocument(el);
  const win = getTargetWindow(doc);

  dispatchPointerAndMouse(el, 'over', clientX, clientY, 0);
  dispatchPointerAndMouse(el, 'enter', clientX, clientY, 0);
  dispatchPointerAndMouse(el, 'move', clientX, clientY, 0);

  await gaussianDelay(30, 12, 10, 80);

  dispatchPointerAndMouse(el, 'down', clientX, clientY, 1);

  if (el instanceof HTMLElement || el instanceof win.HTMLElement) {
    (el as HTMLElement).focus({ preventScroll: true });
  }

  const [minHold, maxHold] = holdDurationRangeMs;
  const holdMs = minHold + Math.random() * Math.max(0, maxHold - minHold);
  await sleep(holdMs);

  dispatchPointerAndMouse(el, 'up', clientX, clientY, 0);

  el.dispatchEvent(
    new win.MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: win,
      clientX,
      clientY,
      button: 0,
      buttons: 0,
      detail: 1,
    }),
  );
}

function setNativeInputValue(
  el: HTMLInputElement | HTMLTextAreaElement,
  value: string,
): void {
  const doc = getTargetDocument(el);
  const win = getTargetWindow(doc);
  const proto =
    el.tagName === 'TEXTAREA'
      ? win.HTMLTextAreaElement.prototype
      : win.HTMLInputElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
  if (descriptor?.set) {
    descriptor.set.call(el, value);
  } else {
    el.value = value;
  }
}

export async function humanType(
  el: HTMLInputElement | HTMLTextAreaElement | HTMLElement,
  text: string,
  options: HumanTypeOptions = {},
): Promise<void> {
  const {
    clearFirst = true,
    charDelayMeanMs = 55,
    charDelayStdMs = 25,
    blurAfter = false,
  } = options;

  const doc = getTargetDocument(el);
  const win = getTargetWindow(doc);

  el.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'center' });
  await gaussianDelay(120, 40, 40, 300);

  el.focus({ preventScroll: true });
  const isTextControl =
    el instanceof win.HTMLInputElement ||
    el instanceof win.HTMLTextAreaElement ||
    el.tagName === 'INPUT' ||
    el.tagName === 'TEXTAREA';

  if (clearFirst) {
    if (isTextControl) {
      const ctrl = el as HTMLInputElement | HTMLTextAreaElement;
      setNativeInputValue(ctrl, '');
      ctrl.dispatchEvent(
        new win.InputEvent('input', {
          bubbles: true,
          cancelable: false,
          composed: true,
          inputType: 'deleteContentBackward',
          data: null,
        }),
      );
    } else if (el.isContentEditable) {
      el.textContent = '';
      el.dispatchEvent(
        new win.InputEvent('input', {
          bubbles: true,
          cancelable: false,
          composed: true,
          inputType: 'deleteContentBackward',
          data: null,
        }),
      );
    }
    await gaussianDelay(80, 25, 30, 180);
  }

  let accumulated = isTextControl
    ? (el as HTMLInputElement | HTMLTextAreaElement).value
    : el.textContent ?? '';

  for (const ch of text) {
    const keyInit: KeyboardEventInit = {
      key: ch,
      code: ch === ' ' ? 'Space' : `Key${ch.toUpperCase()}`,
      bubbles: true,
      cancelable: true,
      composed: true,
    };

    el.dispatchEvent(new win.KeyboardEvent('keydown', keyInit));
    el.dispatchEvent(
      new win.InputEvent('beforeinput', {
        bubbles: true,
        cancelable: true,
        composed: true,
        inputType: 'insertText',
        data: ch,
      }),
    );

    accumulated += ch;
    if (isTextControl) {
      setNativeInputValue(el as HTMLInputElement | HTMLTextAreaElement, accumulated);
    } else {
      el.textContent = accumulated;
    }

    el.dispatchEvent(
      new win.InputEvent('input', {
        bubbles: true,
        cancelable: false,
        composed: true,
        inputType: 'insertText',
        data: ch,
      }),
    );
    el.dispatchEvent(new win.KeyboardEvent('keyup', keyInit));

    await gaussianDelay(charDelayMeanMs, charDelayStdMs, 18, 180);
  }

  el.dispatchEvent(new win.Event('change', { bubbles: true, composed: true }));

  if (blurAfter) {
    await gaussianDelay(90, 30, 30, 200);
    el.blur();
  }
}

export async function humanScroll(
  target: Window | Element,
  deltaY: number,
  options: HumanScrollOptions = {},
): Promise<void> {
  const { steps = 5, stepDelayMeanMs = 70 } = options;
  const safeSteps = Math.max(1, steps);
  const perStep = deltaY / safeSteps;

  for (let i = 0; i < safeSteps; i++) {
    const jittered = perStep * (0.85 + Math.random() * 0.3);
    if (target instanceof Element) {
      target.scrollBy({ top: jittered, behavior: 'auto' });
    } else {
      target.scrollBy({ top: jittered, behavior: 'auto' });
    }
    await gaussianDelay(stepDelayMeanMs, stepDelayMeanMs * 0.3, 25, 220);
  }
}
