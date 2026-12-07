import {
  XCZ_ANCHOR_ATTR,
  type DistilledDomOptions,
  type DistilledDomResult,
  type DistilledElement,
} from '@/types/contracts';

const SKIPPED_TAGS = new Set([
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'SVG',
  'TEMPLATE',
  'META',
  'LINK',
  'PATH',
  'DEFS',
  'HEAD',
]);

const INTERACTIVE_TAGS = new Set([
  'A',
  'BUTTON',
  'INPUT',
  'TEXTAREA',
  'SELECT',
  'OPTION',
  'VIDEO',
  'AUDIO',
  'LABEL',
  'SUMMARY',
]);

const INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'checkbox',
  'radio',
  'textbox',
  'combobox',
  'listbox',
  'menuitem',
  'tab',
  'switch',
  'option',
]);

const CONTEXT_HEADING_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'DIALOG']);

function normalizeText(raw: string | null | undefined, maxLen = 90): string {
  if (!raw) return '';
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, maxLen - 1)}…`;
}

function isElementVisible(el: Element, win: Window): boolean {
  const style = win.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden') return false;
  if (Number.parseFloat(style.opacity || '1') <= 0.02) return false;
  const rect = el.getBoundingClientRect();
  return rect.width >= 2 && rect.height >= 2;
}

function isInteractiveOrSalient(el: Element, win: Window): boolean {
  const tag = el.tagName.toUpperCase();
  if (INTERACTIVE_TAGS.has(tag)) return true;

  const role = el.getAttribute('role')?.toLowerCase();
  if (role && INTERACTIVE_ROLES.has(role)) return true;

  if (el.getAttribute('contenteditable') === 'true') return true;
  if (el.hasAttribute('onclick')) return true;

  const tabIndexAttr = el.getAttribute('tabindex');
  if (tabIndexAttr !== null && tabIndexAttr !== '-1') return true;

  if (CONTEXT_HEADING_TAGS.has(tag) || role === 'dialog' || role === 'alertdialog') {
    return normalizeText(el.textContent, 80).length > 0;
  }

  const style = win.getComputedStyle(el);
  if (style.cursor === 'pointer') {
    // 避免把整块巨大容器误识别为可点击按钮
    const childInteractive = el.querySelector('a,button,input,textarea,select,[role="button"]');
    if (!childInteractive && normalizeText(el.textContent, 60).length > 0) {
      return true;
    }
  }

  return false;
}

function escapeCssIdent(ident: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(ident);
  }
  return ident.replace(/([^\w-])/g, '\\$1');
}

function isLikelyRandomId(id: string): boolean {
  return /\d{5,}|^[a-f0-9]{8,}$|^:[rR][0-9a-zA-Z]+:$/.test(id);
}

export function computeStableSelector(el: Element): string {
  const id = el.getAttribute('id');
  if (id && !isLikelyRandomId(id)) {
    return `#${escapeCssIdent(id)}`;
  }

  const testId = el.getAttribute('data-testid');
  if (testId) {
    return `[data-testid="${testId.replace(/"/g, '\\"')}"]`;
  }

  const name = el.getAttribute('name');
  if (name) {
    return `${el.tagName.toLowerCase()}[name="${name.replace(/"/g, '\\"')}"]`;
  }

  const parts: string[] = [];
  let current: Element | null = el;
  let depth = 0;

  while (current && current.nodeType === Node.ELEMENT_NODE && depth < 4) {
    const tag = current.tagName.toLowerCase();
    const curId = current.getAttribute('id');
    if (curId && !isLikelyRandomId(curId)) {
      parts.unshift(`#${escapeCssIdent(curId)}`);
      break;
    }

    const classes = Array.from(current.classList)
      .filter((c) => c.length > 1 && c.length < 32 && !/\d{4,}|^css-|^sc-/.test(c))
      .slice(0, 2)
      .map((c) => `.${escapeCssIdent(c)}`)
      .join('');

    let segment = `${tag}${classes}`;
    const parent: Element | null = current.parentElement;
    if (parent) {
      const sameTagSiblings = Array.from(parent.children).filter(
        (child: Element) => child.tagName === current!.tagName,
      );
      if (sameTagSiblings.length > 1) {
        const index = sameTagSiblings.indexOf(current) + 1;
        segment += `:nth-of-type(${index})`;
      }
    }

    parts.unshift(segment);
    current = parent;
    depth++;
  }

  return parts.join(' > ');
}

export function clearDistilledAnchors(rootDoc: Document = document): void {
  const clearInDoc = (doc: Document, depth: number): void => {
    if (depth > 6) return;
    const anchored = doc.querySelectorAll(`[${XCZ_ANCHOR_ATTR}]`);
    anchored.forEach((el) => el.removeAttribute(XCZ_ANCHOR_ATTR));

    const frames = doc.querySelectorAll('iframe, frame');
    frames.forEach((frame) => {
      try {
        const frameEl = frame as HTMLIFrameElement;
        if (frameEl.contentDocument) {
          clearInDoc(frameEl.contentDocument, depth + 1);
        }
      } catch {
        // Ignore cross-origin iframe SecurityError
      }
    });
  };

  clearInDoc(rootDoc, 0);
}

export interface ResolvedXczElement {
  element: Element;
  doc: Document;
  framePath: number[];
}

export function resolveElementByXczId(
  xczId: number,
  rootDoc: Document = document,
): ResolvedXczElement | null {
  const selector = `[${XCZ_ANCHOR_ATTR}="${xczId}"]`;

  const searchInDoc = (doc: Document, framePath: number[], depth: number): ResolvedXczElement | null => {
    if (depth > 6) return null;
    const hit = doc.querySelector(selector);
    if (hit) {
      return { element: hit, doc, framePath };
    }
    const frames = Array.from(doc.querySelectorAll('iframe, frame'));
    for (let i = 0; i < frames.length; i++) {
      const frameEl = frames[i] as HTMLIFrameElement;
      try {
        const childDoc = frameEl.contentDocument;
        if (childDoc) {
          const found = searchInDoc(childDoc, [...framePath, i], depth + 1);
          if (found) return found;
        }
      } catch {
        // Cross-origin frame
      }
    }
    return null;
  };

  return searchInDoc(rootDoc, [], 0);
}

function formatSkeletonLine(el: DistilledElement): string {
  const attrs: string[] = [];
  if (el.role) attrs.push(`role="${el.role}"`);
  if (el.type) attrs.push(`type="${el.type}"`);
  if (el.placeholder) attrs.push(`placeholder="${el.placeholder}"`);
  if (el.ariaLabel) attrs.push(`aria="${el.ariaLabel}"`);
  if (el.value !== undefined && el.value !== '') attrs.push(`val="${el.value}"`);
  if (el.checked !== undefined) attrs.push(`checked=${String(el.checked)}`);
  if (el.disabled) attrs.push('disabled');
  if (el.href) attrs.push(`href="${el.href}"`);

  const attrStr = attrs.length > 0 ? ` ${attrs.join(' ')}` : '';
  const frameStr = el.framePath.length > 0 ? ` [frame:${el.framePath.join('.')}]` : '';
  const textPart = el.text ? ` ${el.text}` : '';
  return `[${el.xczId}] <${el.tag}${attrStr}>${textPart}${frameStr}`;
}

const MAX_SAFE_DOM_CHARS = 15000;

export function distillDom(options: DistilledDomOptions = {}): DistilledDomResult {
  const rootDoc = options.rootDocument ?? document;
  const maxDepth = options.maxDepth ?? 5;
  const maxChars = Math.min(options.maxChars ?? MAX_SAFE_DOM_CHARS, MAX_SAFE_DOM_CHARS);
  const includeOffscreen = options.includeOffscreen ?? false;
  const includeHidden = options.includeHidden ?? false;

  clearDistilledAnchors(rootDoc);

  const rootWin = rootDoc.defaultView ?? window;
  const viewportWidth = rootWin.innerWidth || rootDoc.documentElement.clientWidth || 1280;
  const viewportHeight = rootWin.innerHeight || rootDoc.documentElement.clientHeight || 800;

  const elements: DistilledElement[] = [];
  let nextId = 1;

  const walkDocument = (
    doc: Document,
    frameDepth: number,
    framePath: number[],
    offsetX: number,
    offsetY: number,
  ): void => {
    if (frameDepth > maxDepth || !doc.body) return;
    const win = doc.defaultView ?? rootWin;

    const allNodes = doc.body.querySelectorAll('*');
    for (let i = 0; i < allNodes.length; i++) {
      const el = allNodes[i];
      if (!el) continue;

      const tagUpper = el.tagName.toUpperCase();
      if (SKIPPED_TAGS.has(tagUpper)) continue;

      // 遇到同源 iframe 时递归穿透
      if (tagUpper === 'IFRAME' || tagUpper === 'FRAME') {
        const frameEl = el as HTMLIFrameElement;
        try {
          if (frameEl.contentDocument) {
            const frameRect = frameEl.getBoundingClientRect();
            const framesList = Array.from(doc.querySelectorAll('iframe, frame'));
            const frameIdx = Math.max(0, framesList.indexOf(frameEl));
            walkDocument(
              frameEl.contentDocument,
              frameDepth + 1,
              [...framePath, frameIdx],
              offsetX + frameRect.left,
              offsetY + frameRect.top,
            );
          }
        } catch {
          // Ignore cross-origin iframe
        }
        continue;
      }

      if (!includeHidden && !isElementVisible(el, win)) continue;
      if (!isInteractiveOrSalient(el, win)) continue;

      const rawRect = el.getBoundingClientRect();
      const absX = Math.round(offsetX + rawRect.left);
      const absY = Math.round(offsetY + rawRect.top);
      const width = Math.round(rawRect.width);
      const height = Math.round(rawRect.height);

      const inViewport =
        absX + width > 0 &&
        absY + height > 0 &&
        absX < viewportWidth &&
        absY < viewportHeight;

      if (!includeOffscreen && !inViewport) continue;

      const xczId = nextId++;
      el.setAttribute(XCZ_ANCHOR_ATTR, String(xczId));

      const inputEl = el as HTMLInputElement;
      const anchorEl = el as HTMLAnchorElement;
      const text =
        tagUpper === 'INPUT' || tagUpper === 'TEXTAREA'
          ? ''
          : normalizeText(el.textContent, 80);

      const distilled: DistilledElement = {
        xczId,
        tag: tagUpper.toLowerCase(),
        role: el.getAttribute('role') ?? undefined,
        type: el.getAttribute('type') ?? undefined,
        text,
        placeholder: normalizeText(el.getAttribute('placeholder'), 48) || undefined,
        ariaLabel: normalizeText(el.getAttribute('aria-label'), 48) || undefined,
        href:
          tagUpper === 'A' && anchorEl.getAttribute('href')
            ? normalizeText(anchorEl.getAttribute('href'), 64)
            : undefined,
        value:
          tagUpper === 'INPUT' || tagUpper === 'TEXTAREA' || tagUpper === 'SELECT'
            ? normalizeText(inputEl.value, 48)
            : undefined,
        disabled:
          el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true'
            ? true
            : undefined,
        checked:
          tagUpper === 'INPUT' && (inputEl.type === 'checkbox' || inputEl.type === 'radio')
            ? Boolean(inputEl.checked)
            : undefined,
        inViewport,
        frameDepth,
        framePath,
        rect: { x: absX, y: absY, width, height },
        suggestedSelector: computeStableSelector(el),
      };

      elements.push(distilled);
    }
  };

  walkDocument(rootDoc, 0, [], 0, 0);

  const header = `URL: ${rootDoc.location?.href ?? ''}\nTITLE: ${normalizeText(rootDoc.title, 80)}\nVIEWPORT: ${viewportWidth}x${viewportHeight}\nELEMENTS(${elements.length}):\n`;
  const lines: string[] = [header];
  let totalLen = header.length;
  let truncated = false;

  // 优先保留视口内可交互元素，其次保留标题/上下文，最后保留视口外元素
  const prioritized = [...elements].sort((a, b) => {
    const score = (item: DistilledElement): number => {
      const isHeading = CONTEXT_HEADING_TAGS.has(item.tag.toUpperCase());
      if (item.inViewport && !isHeading) return 0;
      if (item.inViewport && isHeading) return 1;
      return 2;
    };
    return score(a) - score(b);
  });

  for (const item of prioritized) {
    const line = `${formatSkeletonLine(item)}\n`;
    if (totalLen + line.length > maxChars) {
      truncated = true;
      lines.push('... [TRUNCATED]\n');
      break;
    }
    lines.push(line);
    totalLen += line.length;
  }

  return {
    url: rootDoc.location?.href ?? '',
    title: rootDoc.title ?? '',
    viewport: { width: viewportWidth, height: viewportHeight },
    totalElements: elements.length,
    truncated,
    skeleton: lines.join(''),
    elements,
    timestamp: Date.now(),
  };
}
