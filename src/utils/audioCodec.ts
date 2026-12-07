const CHUNK_SIZE = 0x2000; // 8192 bytes per chunk to avoid call stack overflow

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    const slice = bytes.subarray(i, Math.min(i + CHUNK_SIZE, bytes.length));
    parts.push(String.fromCharCode(...slice));
  }
  return btoa(parts.join(''));
}

export function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const cleaned = base64.replace(/^data:[^;]+;base64,/, '').trim();
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

export function estimateMp3DurationMs(byteLength: number, bitrateKbps = 48): number {
  if (byteLength <= 0 || bitrateKbps <= 0) return 0;
  return Math.round((byteLength * 8) / bitrateKbps);
}
