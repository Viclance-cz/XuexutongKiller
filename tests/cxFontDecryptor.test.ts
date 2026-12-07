import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'bun:test';
import {
  applyCharMapToText,
  extractCxSecretFontFromCss,
  extractTtfCmapCodepoints,
  matchFrb2Glyph,
  packBinaryGrid,
  parseFrb2Table,
} from '../src/utils/cxFontDecryptor';

const REF_BIN_PATH = path.resolve(import.meta.dir, '../public/assets/font_ref_cx.bin');

function buildSyntheticTtfWithFormat4Cmap(codepoints: number[]): ArrayBuffer {
  const segCount = codepoints.length + 1;
  const segCountX2 = segCount * 2;
  const subtableLen = 16 + segCount * 8;
  const cmapLen = 12 + subtableLen;
  const headerLen = 12 + 16; // 1 table record ('cmap')
  const totalLen = headerLen + cmapLen;
  const buf = new ArrayBuffer(totalLen);
  const dv = new DataView(buf);

  // SFNT header
  dv.setUint32(0, 0x00010000, false);
  dv.setUint16(4, 1, false);

  // Table record 'cmap'
  dv.setUint8(12, 'c'.charCodeAt(0));
  dv.setUint8(13, 'm'.charCodeAt(0));
  dv.setUint8(14, 'a'.charCodeAt(0));
  dv.setUint8(15, 'p'.charCodeAt(0));
  dv.setUint32(20, headerLen, false);
  dv.setUint32(24, cmapLen, false);

  // cmap header
  dv.setUint16(headerLen, 0, false);
  dv.setUint16(headerLen + 2, 1, false);
  dv.setUint16(headerLen + 4, 3, false); // Windows
  dv.setUint16(headerLen + 6, 1, false); // Unicode BMP
  dv.setUint32(headerLen + 8, 12, false); // subtable offset inside cmap

  // format 4 subtable
  const subOff = headerLen + 12;
  dv.setUint16(subOff, 4, false);
  dv.setUint16(subOff + 2, subtableLen, false);
  dv.setUint16(subOff + 6, segCountX2, false);

  const endCodeBase = subOff + 14;
  const startCodeBase = endCodeBase + segCountX2 + 2;
  const idDeltaBase = startCodeBase + segCountX2;
  const idRangeOffsetBase = idDeltaBase + segCountX2;

  const sorted = [...codepoints].sort((a, b) => a - b);
  sorted.forEach((cp, idx) => {
    const glyphId = idx + 1;
    const delta = (glyphId - cp) & 0xffff;
    dv.setUint16(endCodeBase + idx * 2, cp, false);
    dv.setUint16(startCodeBase + idx * 2, cp, false);
    dv.setInt16(idDeltaBase + idx * 2, (delta << 16) >> 16, false);
    dv.setUint16(idRangeOffsetBase + idx * 2, 0, false);
  });

  const last = sorted.length;
  dv.setUint16(endCodeBase + last * 2, 0xffff, false);
  dv.setUint16(startCodeBase + last * 2, 0xffff, false);
  dv.setInt16(idDeltaBase + last * 2, 1, false);
  dv.setUint16(idRangeOffsetBase + last * 2, 0, false);

  return buf;
}

describe('cxFontDecryptor FRB2 & TTF helpers', () => {
  test('parses bundled font_ref_cx.bin FRB2 reference table accurately', () => {
    const raw = readFileSync(REF_BIN_PATH);
    const buf = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
    const table = parseFrb2Table(buf);

    expect(table.count).toBe(7027);
    expect(table.gc).toBe(16);
    expect(table.gf).toBe(24);
    expect(table.threshold).toBe(30);
    expect(table.coarseBytes).toBe(32);
    expect(table.fineBytes).toBe(72);
    expect(table.cps.length).toBe(7027);
  });

  test('matches real reference glyphs from font_ref_cx.bin with zero error and 1.0 margin', () => {
    const raw = readFileSync(REF_BIN_PATH);
    const buf = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
    const table = parseFrb2Table(buf);

    for (const targetChar of ['国', '防', '学', '习', '通', '中', '华']) {
      const targetCp = targetChar.codePointAt(0)!;
      const idx = table.cps.indexOf(targetCp);
      expect(idx).toBeGreaterThanOrEqual(0);

      const coarseQuery = table.coarsePacked.subarray(
        idx * table.coarseBytes,
        (idx + 1) * table.coarseBytes,
      );
      const fineQuery = table.finePacked.subarray(
        idx * table.fineBytes,
        (idx + 1) * table.fineBytes,
      );

      const matched = matchFrb2Glyph(table, coarseQuery, fineQuery);
      expect(matched.ch).toBe(targetChar);
      expect(matched.best).toBe(0);
      expect(matched.margin).toBe(1);
    }
  });

  test('packs binary grids MSB-first and translates text via charMap', () => {
    const bits = new Uint8Array([1, 0, 1, 0, 0, 0, 0, 1, 0, 1, 1, 0, 0, 0, 0, 0]);
    const packed = packBinaryGrid(bits);
    expect(Array.from(packed)).toEqual([0b10100001, 0b01100000]);

    const charMap = new Map([
      ['\uE100', '国'],
      ['\uE101', '防'],
    ]);
    expect(applyCharMapToText('\uE100\uE101教育A', charMap)).toBe('国防教育A');
  });

  test('extracts @font-face font-cxsecret data URLs and parses TTF format-4 cmap', () => {
    const css1 =
      "@font-face{font-family:'font-cxsecret';src:url('data:font/ttf;base64,AAEAAA==') format('truetype');}";
    expect(extractCxSecretFontFromCss(css1)).toBe('data:font/ttf;base64,AAEAAA==');

    const css2 =
      '@font-face { font-family: "font-cxsecret"; src: url("data:application/font-ttf;charset=utf-8;base64,BBB="); }';
    expect(extractCxSecretFontFromCss(css2)).toBe(
      'data:application/font-ttf;charset=utf-8;base64,BBB=',
    );

    expect(extractCxSecretFontFromCss('body { color: red; }')).toBeNull();

    const ttfBuf = buildSyntheticTtfWithFormat4Cmap([0x4e2d, 0x56fd]);
    const cps = extractTtfCmapCodepoints(ttfBuf);
    expect(cps.has(0x4e2d)).toBe(true);
    expect(cps.has(0x56fd)).toBe(true);
    expect(cps.size).toBe(2);
  });
});
