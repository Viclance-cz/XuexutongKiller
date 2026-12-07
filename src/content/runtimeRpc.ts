import type {
  EngineRuntimeStatus,
  LlmProxyRequest,
  LlmProxyResponse,
  RuntimeMessage,
  RuntimeResponseMap,
  TtsProxyRequest,
  TtsProxyResponse,
} from '@/types/contracts';

export async function sendRuntimeMessage<T extends RuntimeMessage['type']>(
  message: Extract<RuntimeMessage, { type: T }>,
): Promise<RuntimeResponseMap[T]> {
  return await chrome.runtime.sendMessage(message);
}

export async function requestLlm(payload: LlmProxyRequest): Promise<LlmProxyResponse> {
  return await sendRuntimeMessage({ type: 'LLM_REQUEST', payload });
}

export async function requestTts(payload: TtsProxyRequest): Promise<TtsProxyResponse> {
  return await sendRuntimeMessage({ type: 'TTS_SYNTHESIZE', payload });
}

export async function captureVisibleTab(
  format: 'jpeg' | 'png' = 'jpeg',
  quality = 60,
): Promise<{ ok: boolean; dataUrl?: string; error?: string }> {
  try {
    return await sendRuntimeMessage({
      type: 'CAPTURE_VISIBLE_TAB',
      payload: { format, quality },
    });
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function pushEngineStatus(status: EngineRuntimeStatus): Promise<void> {
  try {
    await sendRuntimeMessage({
      type: 'ENGINE_STATUS_UPDATE',
      payload: status,
    });
  } catch {
    // Ignore transient errors if service worker is restarting or UI closed
  }
}
