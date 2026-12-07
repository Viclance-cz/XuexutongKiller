import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { deflateSync } from 'node:zlib';

const OUTPUT_DIR = resolve(process.cwd(), 'public/icons');
const SIZES = [16, 48, 128] as const;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i] ?? 0;
    crc = (CRC_TABLE[(crc ^ b) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeChunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = new TextEncoder().encode(type);
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  out.set(typeBytes, 4);
  out.set(data, 8);
  const crcInput = out.subarray(4, 8 + data.length);
  view.setUint32(8 + data.length, crc32(crcInput), false);
  return out;
}

function encodePng(width: number, height: number, rgba: Uint8Array): Uint8Array {
  const stride = width * 4;
  const raw = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter type None
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), rowStart + 1);
  }
  const compressed = deflateSync(raw, { level: 9 });

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const signature = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdrChunk = makeChunk('IHDR', ihdr);
  const idatChunk = makeChunk('IDAT', compressed);
  const iendChunk = makeChunk('IEND', new Uint8Array(0));

  const png = new Uint8Array(
    signature.length + ihdrChunk.length + idatChunk.length + iendChunk.length,
  );
  let offset = 0;
  for (const part of [signature, ihdrChunk, idatChunk, iendChunk]) {
    png.set(part, offset);
    offset += part.length;
  }
  return png;
}

function distToSegment(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const vx = x2 - x1;
  const vy = y2 - y1;
  const wx = px - x1;
  const wy = py - y1;
  const lenSq = vx * vx + vy * vy;
  const t = lenSq > 0 ? Math.max(0, Math.min(1, (wx * vx + wy * vy) / lenSq)) : 0;
  const projX = x1 + t * vx;
  const projY = y1 + t * vy;
  return Math.hypot(px - projX, py - projY);
}

function renderIcon(size: number): Uint8Array {
  const rgba = new Uint8Array(size * size * 4);
  const radius = size * 0.22;
  const pad = size * 0.04;
  const innerMin = pad + radius;
  const innerMax = size - pad - radius;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const px = x + 0.5;
      const py = y + 0.5;

      // Signed distance to rounded rectangle
      const cx = Math.max(innerMin, Math.min(innerMax, px));
      const cy = Math.max(innerMin, Math.min(innerMax, py));
      const dx = px - cx;
      const dy = py - cy;
      const outside = px < innerMin || px > innerMax || py < innerMin || py > innerMax;
      const dist = outside
        ? Math.hypot(Math.max(0, Math.abs(px - size / 2) - (size / 2 - pad - radius)), Math.max(0, Math.abs(py - size / 2) - (size / 2 - pad - radius))) - radius
        : -radius;

      // Accurate rounded-box SDF
      const qx = Math.abs(px - size / 2) - (size / 2 - pad - radius);
      const qy = Math.abs(py - size / 2) - (size / 2 - pad - radius);
      const sdf =
        Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) +
        Math.min(Math.max(qx, qy), 0) -
        radius;
      void dx;
      void dy;
      void dist;

      const idx = (y * size + x) * 4;
      const alphaCov = Math.max(0, Math.min(1, 0.5 - sdf));
      if (alphaCov <= 0) {
        rgba[idx + 3] = 0;
        continue;
      }

      // Indigo -> Cyan diagonal gradient background
      const t = (px + py) / (2 * size);
      let r = Math.round(67 * (1 - t) + 6 * t);
      let g = Math.round(56 * (1 - t) + 182 * t);
      let b = Math.round(202 * (1 - t) + 212 * t);

      // Stylized "V" stroke + top-right sparkle dot
      const strokeW = Math.max(1.1, size * 0.085);
      const d1 = distToSegment(px, py, size * 0.27, size * 0.28, size * 0.5, size * 0.74);
      const d2 = distToSegment(px, py, size * 0.5, size * 0.74, size * 0.73, size * 0.28);
      const vDist = Math.min(d1, d2) - strokeW;

      const dotDist = Math.hypot(px - size * 0.78, py - size * 0.24) - Math.max(0.9, size * 0.072);
      const fgCov = Math.max(
        Math.max(0, Math.min(1, 0.5 - vDist)),
        Math.max(0, Math.min(1, 0.5 - dotDist)),
      );

      if (fgCov > 0) {
        r = Math.round(r * (1 - fgCov) + 255 * fgCov);
        g = Math.round(g * (1 - fgCov) + 255 * fgCov);
        b = Math.round(b * (1 - fgCov) + 255 * fgCov);
      }

      rgba[idx] = r;
      rgba[idx + 1] = g;
      rgba[idx + 2] = b;
      rgba[idx + 3] = Math.round(alphaCov * 255);
    }
  }
  return encodePng(size, size, rgba);
}

mkdirSync(OUTPUT_DIR, { recursive: true });
for (const size of SIZES) {
  const filePath = resolve(OUTPUT_DIR, `icon-${size}.png`);
  writeFileSync(filePath, renderIcon(size));
  console.log(`Generated ${filePath}`);
}
