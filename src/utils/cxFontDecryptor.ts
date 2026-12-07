export interface Frb2RefTable {
  count: number;
  threshold: number;
  gc: number;
  gf: number;
  cps: Uint32Array;
  coarsePacked: Uint8Array;
  finePacked: Uint8Array;
  coarseBytes: number;
  fineBytes: number;
}

export interface Frb2MatchResult {
  ch: string;
  codePoint: number;
  best: number;
  second: number;
  margin: number;
}

export interface CxFontDecryptResult {
  ok: boolean;
  charMap: Map<string, string>;
  mappedCount: number;
  lowConfidenceCount: number;
  minMargin: number;
  elapsedMs: number;
  reason?: string;
}

const SHORTLIST = 40;
const RENDER_SIZE = 360;
const CANVAS_SIZE = 480;
const BASELINE_Y = 384;
const INK_ALPHA_THRESHOLD = 40;
const MIN_MARGIN_CONFIDENCE = 0.2;
const MAX_FINE_DISTANCE = 110;
const MAX_CACHED_FONTS = 12;

const POPCOUNT8 = (() => {
  const table = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    let n = i;
    let c = 0;
    while (n > 0) {
      c += n & 1;
      n >>>= 1;
    }
    table[i] = c;
  }
  return table;
})();

export function packedHammingDistance(
  tableBytes: Uint8Array,
  rowOffset: number,
  queryBytes: Uint8Array,
): number {
  let dist = 0;
  for (let i = 0; i < queryBytes.length; i++) {
    dist += POPCOUNT8[(tableBytes[rowOffset + i]! ^ queryBytes[i]!) & 0xff]!;
  }
  return dist;
}

export function packBinaryGrid(bits: Uint8Array): Uint8Array {
  const byteLen = Math.ceil(bits.length / 8);
  const packed = new Uint8Array(byteLen);
  for (let i = 0; i < byteLen; i++) {
    let byte = 0;
    const base = i * 8;
    for (let k = 0; k < 8; k++) {
      if (base + k < bits.length && (bits[base + k]! & 1) !== 0) {
        byte |= 1 << (7 - k);
      }
    }
    packed[i] = byte;
  }
  return packed;
}

export function parseFrb2Table(buf: ArrayBuffer): Frb2RefTable {
  if (buf.byteLength < 20) {
    throw new Error('FRB2 特征表长度无效');
  }
  const dv = new DataView(buf);
  const magic = String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
  if (magic !== 'FRB2') {
    throw new Error(`无效的 FRB2 特征表魔数: ${magic}`);
  }

  const count = dv.getUint32(4, true);
  const threshold = dv.getUint32(8, true);
  const gc = dv.getUint32(12, true);
  const gf = dv.getUint32(16, true);
  const coarseBytes = (gc * gc) / 8;
  const fineBytes = (gf * gf) / 8;
  const expectedSize = 20 + count * 4 + count * coarseBytes + count * fineBytes;

  if (buf.byteLength < expectedSize) {
    throw new Error(`FRB2 特征表数据不完整 (${buf.byteLength} < ${expectedSize})`);
  }

  const cps = new Uint32Array(count);
  let off = 20;
  for (let i = 0; i < count; i++, off += 4) {
    cps[i] = dv.getUint32(off, true);
  }

  const bytes = new Uint8Array(buf);
  const coarseEnd = off + count * coarseBytes;
  const fineEnd = coarseEnd + count * fineBytes;
  const coarsePacked = bytes.subarray(off, coarseEnd);
  const finePacked = bytes.subarray(coarseEnd, fineEnd);

  return {
    count,
    threshold,
    gc,
    gf,
    cps,
    coarsePacked,
    finePacked,
    coarseBytes,
    fineBytes,
  };
}

export function matchFrb2Glyph(
  table: Frb2RefTable,
  coarseQuery: Uint8Array,
  fineQuery: Uint8Array,
): Frb2MatchResult {
  const { count, cps, coarsePacked, finePacked, coarseBytes, fineBytes } = table;
  const coarseDists = new Uint16Array(count);

  for (let i = 0; i < count; i++) {
    coarseDists[i] = packedHammingDistance(coarsePacked, i * coarseBytes, coarseQuery);
  }

  const sorted = Uint16Array.from(coarseDists);
  sorted.sort();
  const cutoff = sorted[Math.min(SHORTLIST, count) - 1] ?? 0xffff;

  let bestIdx = -1;
  let best = Number.POSITIVE_INFINITY;
  let second = Number.POSITIVE_INFINITY;

  for (let i = 0; i < count; i++) {
    if (coarseDists[i]! > cutoff) continue;
    const d = packedHammingDistance(finePacked, i * fineBytes, fineQuery);
    if (d < best) {
      second = best;
      best = d;
      bestIdx = i;
    } else if (d < second) {
      second = d;
    }
  }

  const cp = bestIdx >= 0 ? (cps[bestIdx] ?? 0) : 0;
  const margin = Number.isFinite(second) && second > 0 ? 1 - best / second : 1;
  return {
    ch: cp > 0 ? String.fromCodePoint(cp) : '',
    codePoint: cp,
    best,
    second,
    margin,
  };
}

export function extractTtfCmapCodepoints(buffer: ArrayBuffer): Set<number> {
  const result = new Set<number>();
  if (buffer.byteLength < 12) return result;

  const dv = new DataView(buffer);
  const sfntVersion = dv.getUint32(0, false);
  // 0x00010000 = TTF, 0x74727565 = 'true', 0x4F54544F = 'OTTO'
  if (sfntVersion !== 0x00010000 && sfntVersion !== 0x74727565 && sfntVersion !== 0x4f54544f) {
    return result;
  }

  const numTables = dv.getUint16(4, false);
  if (12 + numTables * 16 > buffer.byteLength) return result;

  let cmapOffset = 0;
  let cmapLength = 0;
  for (let i = 0; i < numTables; i++) {
    const recOff = 12 + i * 16;
    const tag = String.fromCharCode(
      dv.getUint8(recOff),
      dv.getUint8(recOff + 1),
      dv.getUint8(recOff + 2),
      dv.getUint8(recOff + 3),
    );
    if (tag === 'cmap') {
      cmapOffset = dv.getUint32(recOff + 8, false);
      cmapLength = dv.getUint32(recOff + 12, false);
      break;
    }
  }

  if (!cmapOffset || cmapOffset + 4 > buffer.byteLength || cmapOffset + cmapLength > buffer.byteLength) {
    return result;
  }

  const numSubtables = dv.getUint16(cmapOffset + 2, false);
  let format12Off = 0;
  let format4Off = 0;

  for (let i = 0; i < numSubtables; i++) {
    const entryOff = cmapOffset + 4 + i * 8;
    if (entryOff + 8 > buffer.byteLength) break;
    const platformId = dv.getUint16(entryOff, false);
    const encodingId = dv.getUint16(entryOff + 2, false);
    const subOffset = cmapOffset + dv.getUint32(entryOff + 4, false);
    if (subOffset + 2 > buffer.byteLength) continue;
    const format = dv.getUint16(subOffset, false);

    if (format === 12 && (platformId === 3 || platformId === 0)) {
      if (!format12Off || (platformId === 3 && encodingId === 10)) {
        format12Off = subOffset;
      }
    } else if (format === 4 && (platformId === 3 || platformId === 0)) {
      if (!format4Off || (platformId === 3 && encodingId === 1)) {
        format4Off = subOffset;
      }
    }
  }

  if (format12Off && format12Off + 16 <= buffer.byteLength) {
    const numGroups = dv.getUint32(format12Off + 12, false);
    for (let g = 0; g < numGroups; g++) {
      const grpOff = format12Off + 16 + g * 12;
      if (grpOff + 12 > buffer.byteLength) break;
      const startCp = dv.getUint32(grpOff, false);
      const endCp = dv.getUint32(grpOff + 4, false);
      const startGlyph = dv.getUint32(grpOff + 8, false);
      const span = Math.min(endCp - startCp + 1, 65536);
      for (let d = 0; d < span; d++) {
        if (startGlyph + d > 0) {
          result.add(startCp + d);
        }
      }
    }
    return result;
  }

  if (format4Off && format4Off + 14 <= buffer.byteLength) {
    const segCountX2 = dv.getUint16(format4Off + 6, false);
    const segCount = segCountX2 / 2;
    const endCodeBase = format4Off + 14;
    const startCodeBase = endCodeBase + segCountX2 + 2;
    const idDeltaBase = startCodeBase + segCountX2;
    const idRangeOffsetBase = idDeltaBase + segCountX2;

    if (idRangeOffsetBase + segCountX2 > buffer.byteLength) {
      return result;
    }

    for (let s = 0; s < segCount; s++) {
      const endCode = dv.getUint16(endCodeBase + s * 2, false);
      const startCode = dv.getUint16(startCodeBase + s * 2, false);
      if (startCode === 0xffff && endCode === 0xffff) break;
      const idDelta = dv.getInt16(idDeltaBase + s * 2, false);
      const idRangeOffset = dv.getUint16(idRangeOffsetBase + s * 2, false);

      for (let cp = startCode; cp <= endCode; cp++) {
        let glyphId = 0;
        if (idRangeOffset === 0) {
          glyphId = (cp + idDelta) & 0xffff;
        } else {
          const glyphIndexAddr =
            idRangeOffsetBase + s * 2 + idRangeOffset + (cp - startCode) * 2;
          if (glyphIndexAddr + 2 <= buffer.byteLength) {
            const rawGlyph = dv.getUint16(glyphIndexAddr, false);
            glyphId = rawGlyph !== 0 ? (rawGlyph + idDelta) & 0xffff : 0;
          }
        }
        if (glyphId !== 0) {
          result.add(cp);
        }
      }
    }
  }

  return result;
}

export function extractCxSecretFontFromCss(cssText: string): string | null {
  if (!cssText.includes('font-cxsecret')) return null;
  const blockRegex = /@font-face\s*\{[^}]*font-cxsecret[^}]*\}/gi;
  const blockMatch = blockRegex.exec(cssText);
  const scope = blockMatch?.[0] ?? cssText;
  const urlMatch = /url\(\s*['"]?((?:data:|https?:)[^'")\s]+)['"]?\s*\)/i.exec(scope);
  return urlMatch?.[1] ?? null;
}

export function applyCharMapToText(text: string, charMap: ReadonlyMap<string, string>): string {
  if (!text || charMap.size === 0) return text;
  let out = '';
  for (const ch of text) {
    out += charMap.get(ch) ?? ch;
  }
  return out;
}

function isEncryptedTextNode(node: Node): boolean {
  let cur: Element | null = node.parentElement;
  while (cur) {
    if (cur.matches?.('.font-cxsecret, [class*="cxsecret"]')) {
      return true;
    }
    cur = cur.parentElement;
  }
  return false;
}

export function decryptElementTextWithMap(
  root: Element,
  charMap: ReadonlyMap<string, string>,
): string {
  if (charMap.size === 0) return root.textContent ?? '';
  const ownerDoc = root.ownerDocument ?? (typeof document !== 'undefined' ? document : null);
  if (!ownerDoc || typeof ownerDoc.createTreeWalker !== 'function') {
    return applyCharMapToText(root.textContent ?? '', charMap);
  }

  const rootHasCxSecret = isEncryptedTextNode(root) || root.matches?.('.font-cxsecret, [class*="cxsecret"]');
  const showText = typeof NodeFilter !== 'undefined' ? NodeFilter.SHOW_TEXT : 4;
  const walker = ownerDoc.createTreeWalker(root, showText);
  const parts: string[] = [];

  while (walker.nextNode()) {
    const textNode = walker.currentNode;
    const raw = textNode.nodeValue ?? '';
    if (!raw) continue;
    const hasPua = /[\uE000-\uF8FF]/.test(raw);
    if (rootHasCxSecret || hasPua || isEncryptedTextNode(textNode)) {
      parts.push(applyCharMapToText(raw, charMap));
    } else {
      parts.push(raw);
    }
  }

  return parts.length > 0 ? parts.join('') : applyCharMapToText(root.textContent ?? '', charMap);
}

let cachedRefTablePromise: Promise<Frb2RefTable> | null = null;
const fontDecodeCache = new Map<
  string,
  { charMap: Map<string, string>; lowConfidenceCount: number; minMargin: number }
>();

async function loadBundledFrb2Table(): Promise<Frb2RefTable> {
  if (!cachedRefTablePromise) {
    cachedRefTablePromise = (async () => {
      if (typeof chrome === 'undefined' || !chrome.runtime?.getURL) {
        throw new Error('缺少 chrome.runtime.getURL 环境，无法加载字形特征表');
      }
      const url = chrome.runtime.getURL('assets/font_ref_cx.bin');
      const res = await fetch(url);
      if (!res.ok) {
        throw new Error(`加载字形特征表失败 (HTTP ${res.status})`);
      }
      const buf = await res.arrayBuffer();
      return parseFrb2Table(buf);
    })().catch((err) => {
      cachedRefTablePromise = null;
      throw err;
    });
  }
  return await cachedRefTablePromise;
}

function findCxSecretFontSource(doc: Document): string | null {
  const docsToSearch = Array.from(
    new Set([doc, ...(typeof document !== 'undefined' ? [document] : [])]),
  );

  for (const d of docsToSearch) {
    const styles = Array.from(d.querySelectorAll('style'));
    for (const styleEl of styles) {
      const found = extractCxSecretFontFromCss(styleEl.textContent ?? '');
      if (found) return found;
    }

    try {
      for (const sheet of Array.from(d.styleSheets ?? [])) {
        try {
          for (const rule of Array.from(sheet.cssRules ?? [])) {
            const cssText = rule.cssText ?? '';
            const found = extractCxSecretFontFromCss(cssText);
            if (found) return found;
          }
        } catch {
          // Cross-origin stylesheet
        }
      }
    } catch {
      // Ignore stylesheet iteration errors
    }
  }

  return null;
}

function decodeBase64DataUrlToBuffer(dataUrl: string): ArrayBuffer {
  const commaIdx = dataUrl.indexOf(',');
  const b64 = (commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl).trim();
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes.buffer;
}

function isCoveredByDualFallback(
  doc: Document,
  family: string,
  ch: string,
): boolean {
  const testWithFallback = (fallback: string): Uint8ClampedArray => {
    const cv = doc.createElement('canvas');
    cv.width = 48;
    cv.height = 48;
    const ctx = cv.getContext('2d');
    if (!ctx) return new Uint8ClampedArray(0);
    ctx.fillStyle = '#000';
    ctx.textBaseline = 'top';
    ctx.font = `32px "${family}", ${fallback}`;
    ctx.fillText(ch, 4, 4);
    return ctx.getImageData(0, 0, 48, 48).data;
  };

  const a = testWithFallback('serif');
  const b = testWithFallback('sans-serif');
  if (a.length === 0 || a.length !== b.length) return false;

  let diff = 0;
  for (let i = 3; i < a.length; i += 4) {
    diff += Math.abs(a[i]! - b[i]!);
    if (diff >= 1000) return false;
  }
  return true;
}

function renderAndExtractPackedFeatures(
  canvas: HTMLCanvasElement,
  ctx: CanvasRenderingContext2D,
  fontFamily: string,
  ch: string,
  table: Frb2RefTable,
): { coarsePacked: Uint8Array; finePacked: Uint8Array } | null {
  ctx.clearRect(0, 0, CANVAS_SIZE, CANVAS_SIZE);
  ctx.fillStyle = '#fff';
  ctx.font = `${RENDER_SIZE}px "${fontFamily}"`;
  ctx.textBaseline = 'alphabetic';
  const advance = ctx.measureText(ch).width;
  ctx.fillText(ch, (CANVAS_SIZE - advance) / 2, BASELINE_Y);

  const px = ctx.getImageData(0, 0, CANVAS_SIZE, CANVAS_SIZE).data;
  let hasInk = false;
  for (let i = 3; i < px.length; i += 4) {
    if (px[i]! > INK_ALPHA_THRESHOLD) {
      hasInk = true;
      break;
    }
  }
  if (!hasInk) return null;

  const W = CANVAS_SIZE + 1;
  const ii = new Uint32Array(W * W);
  for (let y = 0; y < CANVAS_SIZE; y++) {
    let rowSum = 0;
    const srcRow = y * CANVAS_SIZE * 4;
    const dstRow = (y + 1) * W;
    const upRow = y * W;
    for (let x = 0; x < CANVAS_SIZE; x++) {
      rowSum += px[srcRow + x * 4 + 3]!;
      ii[dstRow + x + 1] = ii[upRow + x + 1]! + rowSum;
    }
  }

  const samplePacked = (n: number): Uint8Array => {
    const b = CANVAS_SIZE / n;
    const area = b * b;
    const bits = new Uint8Array(n * n);
    for (let gy = 0; gy < n; gy++) {
      for (let gx = 0; gx < n; gx++) {
        const y0 = gy * b;
        const x0 = gx * b;
        const sum =
          ii[(y0 + b) * W + x0 + b]! -
          ii[y0 * W + x0 + b]! -
          ii[(y0 + b) * W + x0]! +
          ii[y0 * W + x0]!;
        bits[gy * n + gx] = sum / area > table.threshold ? 1 : 0;
      }
    }
    return packBinaryGrid(bits);
  };

  return {
    coarsePacked: samplePacked(table.gc),
    finePacked: samplePacked(table.gf),
  };
}

function collectEncryptedUniqueChars(doc: Document, containers: Element[]): string[] {
  const unique = new Set<string>();
  const showText = typeof NodeFilter !== 'undefined' ? NodeFilter.SHOW_TEXT : 4;

  for (const root of containers) {
    if (typeof doc.createTreeWalker !== 'function') {
      for (const ch of root.textContent ?? '') {
        if (ch.trim()) unique.add(ch);
      }
      continue;
    }

    const walker = doc.createTreeWalker(root, showText);
    const rootEncrypted = root.matches?.('.font-cxsecret, [class*="cxsecret"]');
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const text = node.nodeValue ?? '';
      if (!text) continue;
      const inEncryptedEl = rootEncrypted || isEncryptedTextNode(node);
      for (const ch of text) {
        if (!ch.trim()) continue;
        const cp = ch.codePointAt(0) ?? 0;
        if (inEncryptedEl || (cp >= 0xe000 && cp <= 0xf8ff)) {
          unique.add(ch);
        }
      }
    }
  }

  return Array.from(unique);
}

export async function decryptChaoxingFontForDoc(
  doc: Document,
  containers: Element[],
): Promise<CxFontDecryptResult> {
  const startedAt = Date.now();
  if (typeof document === 'undefined' || typeof FontFace === 'undefined') {
    return {
      ok: false,
      charMap: new Map(),
      mappedCount: 0,
      lowConfidenceCount: 0,
      minMargin: 0,
      elapsedMs: Date.now() - startedAt,
      reason: '当前运行环境不支持浏览器 FontFace/Canvas 解密',
    };
  }

  const fontSrc = findCxSecretFontSource(doc);
  if (!fontSrc) {
    return {
      ok: false,
      charMap: new Map(),
      mappedCount: 0,
      lowConfidenceCount: 0,
      minMargin: 0,
      elapsedMs: Date.now() - startedAt,
      reason: '未在页面样式中找到 font-cxsecret 字体源',
    };
  }

  const targetChars = collectEncryptedUniqueChars(doc, containers);
  if (targetChars.length === 0) {
    return {
      ok: false,
      charMap: new Map(),
      mappedCount: 0,
      lowConfidenceCount: 0,
      minMargin: 1,
      elapsedMs: Date.now() - startedAt,
      reason: '未收集到需解密的密文字符',
    };
  }

  const fingerprint = `${fontSrc.length}:${fontSrc.slice(0, 64)}:${fontSrc.slice(-32)}`;
  let cachedEntry = fontDecodeCache.get(fingerprint);
  if (!cachedEntry) {
    cachedEntry = { charMap: new Map(), lowConfidenceCount: 0, minMargin: 1 };
  }

  const missingChars = targetChars.filter((ch) => !cachedEntry!.charMap.has(ch));
  if (missingChars.length === 0) {
    return {
      ok: cachedEntry.charMap.size > 0,
      charMap: cachedEntry.charMap,
      mappedCount: cachedEntry.charMap.size,
      lowConfidenceCount: cachedEntry.lowConfidenceCount,
      minMargin: cachedEntry.minMargin,
      elapsedMs: Date.now() - startedAt,
    };
  }

  let table: Frb2RefTable;
  try {
    table = await loadBundledFrb2Table();
  } catch (err) {
    return {
      ok: false,
      charMap: new Map(),
      mappedCount: 0,
      lowConfidenceCount: 0,
      minMargin: 0,
      elapsedMs: Date.now() - startedAt,
      reason: err instanceof Error ? err.message : String(err),
    };
  }

  let fontBuffer: ArrayBuffer;
  try {
    if (fontSrc.startsWith('data:')) {
      fontBuffer = decodeBase64DataUrlToBuffer(fontSrc);
    } else {
      const fontRes = await fetch(fontSrc);
      if (!fontRes.ok) {
        throw new Error(`下载加密字体失败 (HTTP ${fontRes.status})`);
      }
      fontBuffer = await fontRes.arrayBuffer();
    }
  } catch (err) {
    return {
      ok: false,
      charMap: new Map(),
      mappedCount: 0,
      lowConfidenceCount: 0,
      minMargin: 0,
      elapsedMs: Date.now() - startedAt,
      reason: err instanceof Error ? err.message : String(err),
    };
  }

  const cmapSet = extractTtfCmapCodepoints(fontBuffer);
  const family = `viclance-cx-${Math.random().toString(36).slice(2, 9)}`;
  const face = new FontFace(family, fontBuffer);
  const docFonts = doc.fonts as unknown as {
    add?: (f: FontFace) => void;
    delete?: (f: FontFace) => boolean;
  };

  const cv = doc.createElement('canvas');
  cv.width = CANVAS_SIZE;
  cv.height = CANVAS_SIZE;
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    return {
      ok: false,
      charMap: new Map(),
      mappedCount: 0,
      lowConfidenceCount: 0,
      minMargin: 0,
      elapsedMs: Date.now() - startedAt,
      reason: 'Canvas 2D 上下文创建失败',
    };
  }

  try {
    await Promise.race([
      face.load(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('FontFace 加载超时')), 10_000),
      ),
    ]);
    docFonts?.add?.(face);

    let mappedCount = 0;
    let lowConfidenceCount = cachedEntry.lowConfidenceCount;
    let minMargin = cachedEntry.minMargin;

    for (const ch of missingChars) {
      const cp = ch.codePointAt(0) ?? 0;
      const isCovered =
        cmapSet.size > 0 ? cmapSet.has(cp) : isCoveredByDualFallback(doc, family, ch);

      if (!isCovered) {
        cachedEntry.charMap.set(ch, ch);
        continue;
      }

      const feat = renderAndExtractPackedFeatures(cv, ctx, family, ch, table);
      if (!feat) {
        cachedEntry.charMap.set(ch, ch);
        continue;
      }

      const match = matchFrb2Glyph(table, feat.coarsePacked, feat.finePacked);
      if (!match.ch || match.margin < MIN_MARGIN_CONFIDENCE || match.best > MAX_FINE_DISTANCE) {
        lowConfidenceCount++;
      }
      minMargin = Math.min(minMargin, match.margin);
      cachedEntry.charMap.set(ch, match.ch || ch);
      mappedCount++;
    }

    cachedEntry.lowConfidenceCount = lowConfidenceCount;
    cachedEntry.minMargin = minMargin;

    if (fontDecodeCache.size >= MAX_CACHED_FONTS && !fontDecodeCache.has(fingerprint)) {
      const oldestKey = fontDecodeCache.keys().next().value;
      if (oldestKey) fontDecodeCache.delete(oldestKey);
    }
    fontDecodeCache.set(fingerprint, cachedEntry);

    return {
      ok: mappedCount > 0 || cachedEntry.charMap.size > 0,
      charMap: cachedEntry.charMap,
      mappedCount: cachedEntry.charMap.size,
      lowConfidenceCount,
      minMargin: Number(minMargin.toFixed(3)),
      elapsedMs: Date.now() - startedAt,
    };
  } catch (err) {
    return {
      ok: false,
      charMap: new Map(),
      mappedCount: 0,
      lowConfidenceCount: 0,
      minMargin: 0,
      elapsedMs: Date.now() - startedAt,
      reason: err instanceof Error ? err.message : String(err),
    };
  } finally {
    try {
      docFonts?.delete?.(face);
    } catch {
      // Ignore FontFaceSet cleanup errors
    }
  }
}
