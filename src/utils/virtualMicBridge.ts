import { BRIDGE_NAMESPACE, type MainBridgeMessage } from '@/types/contracts';
import { arrayBufferToBase64 } from '@/utils/audioCodec';

function makeRequestId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function isBridgeMessage(data: unknown): data is MainBridgeMessage {
  return (
    typeof data === 'object' &&
    data !== null &&
    (data as { namespace?: unknown }).namespace === BRIDGE_NAMESPACE
  );
}

function postAndAwaitAck(
  message: Extract<
    MainBridgeMessage,
    { kind: 'PUSH_VIRTUAL_MIC_AUDIO' | 'CLEAR_VIRTUAL_MIC_AUDIO' }
  >,
  targetWindow: Window,
  timeoutMs: number,
): Promise<{ requestId: string; durationMs?: number }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      targetWindow.removeEventListener('message', onMessage);
      reject(new Error(`虚拟麦克风桥接响应超时 (${timeoutMs}ms)`));
    }, timeoutMs);

    const onMessage = (event: MessageEvent): void => {
      if (event.source !== targetWindow || !isBridgeMessage(event.data)) return;
      if (event.data.kind !== 'VIRTUAL_MIC_ACK' || event.data.requestId !== message.requestId) {
        return;
      }
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      targetWindow.removeEventListener('message', onMessage);
      if (event.data.ok) {
        resolve({ requestId: event.data.requestId, durationMs: event.data.durationMs });
      } else {
        reject(new Error(event.data.error ?? '虚拟麦克风桥接失败'));
      }
    };

    targetWindow.addEventListener('message', onMessage);
    targetWindow.postMessage(message, '*');
  });
}

export async function pushAudioToVirtualMic(
  audio: ArrayBuffer | string,
  mimeType = 'audio/mpeg',
  targetWindow: Window = window,
  timeoutMs = 15000,
): Promise<{ requestId: string; durationMs?: number }> {
  const audioBase64 = typeof audio === 'string' ? audio : arrayBufferToBase64(audio);
  const requestId = makeRequestId('mic_push');
  return postAndAwaitAck(
    {
      namespace: BRIDGE_NAMESPACE,
      kind: 'PUSH_VIRTUAL_MIC_AUDIO',
      requestId,
      audioBase64,
      mimeType,
    },
    targetWindow,
    timeoutMs,
  );
}

export function waitForVirtualMicPlaybackEnd(
  requestId: string,
  timeoutMs = 120000,
  targetWindow: Window = window,
): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      targetWindow.removeEventListener('message', onMessage);
      resolve();
    }, timeoutMs);

    const onMessage = (event: MessageEvent): void => {
      if (event.source !== targetWindow || !isBridgeMessage(event.data)) return;
      if (
        event.data.kind === 'VIRTUAL_MIC_PLAYBACK_ENDED' &&
        event.data.requestId === requestId
      ) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        targetWindow.removeEventListener('message', onMessage);
        resolve();
      }
    };

    targetWindow.addEventListener('message', onMessage);
  });
}

export async function clearVirtualMic(
  targetWindow: Window = window,
  timeoutMs = 5000,
): Promise<void> {
  const requestId = makeRequestId('mic_clear');
  await postAndAwaitAck(
    {
      namespace: BRIDGE_NAMESPACE,
      kind: 'CLEAR_VIRTUAL_MIC_AUDIO',
      requestId,
    },
    targetWindow,
    timeoutMs,
  );
}

export function setAntiDetectEnabled(
  enabled: boolean,
  targetWindow: Window = window,
): void {
  const msg: MainBridgeMessage = {
    namespace: BRIDGE_NAMESPACE,
    kind: 'ANTI_DETECT_SET_ENABLED',
    enabled,
  };
  targetWindow.postMessage(msg, '*');
}
