import { BRIDGE_NAMESPACE, type MainBridgeMessage } from '@/types/contracts';
import { base64ToArrayBuffer } from '@/utils/audioCodec';

(() => {
  const GUARD_KEY = Symbol.for('xcz.virtualMic.installed');
  const win = window as unknown as Record<symbol, boolean>;
  if (win[GUARD_KEY]) return;
  win[GUARD_KEY] = true;

  let armed = false;
  let audioCtx: AudioContext | null = null;
  let destination: MediaStreamAudioDestinationNode | null = null;
  let comfortNoiseNode: AudioBufferSourceNode | null = null;
  let activeSpeechSource: AudioBufferSourceNode | null = null;
  let pendingAudio: { requestId: string; buffer: AudioBuffer } | null = null;
  const activeClonedTracks = new Set<MediaStreamTrack>();

  const postBridgeMessage = (msg: MainBridgeMessage): void => {
    window.postMessage(msg, '*');
  };

  const getAudioContextCtor = (): typeof AudioContext | undefined => {
    return (
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    );
  };

  const ensureAudioGraph = async (): Promise<{
    ctx: AudioContext;
    dest: MediaStreamAudioDestinationNode;
  }> => {
    const AudioCtxCtor = getAudioContextCtor();
    if (!AudioCtxCtor) {
      throw new Error('当前页面环境不支持 Web Audio API (AudioContext)');
    }
    if (!audioCtx || audioCtx.state === 'closed') {
      audioCtx = new AudioCtxCtor();
      destination = audioCtx.createMediaStreamDestination();

      // 注入 -78 dB 极微弱底噪，避免页面 VAD 检测将纯静音流判定为硬件故障
      const sampleRate = audioCtx.sampleRate || 48000;
      const noiseBuf = audioCtx.createBuffer(1, sampleRate * 2, sampleRate);
      const channelData = noiseBuf.getChannelData(0);
      for (let i = 0; i < channelData.length; i++) {
        channelData[i] = (Math.random() * 2 - 1) * 0.5;
      }

      const noiseGain = audioCtx.createGain();
      noiseGain.gain.value = 0.00012;

      comfortNoiseNode = audioCtx.createBufferSource();
      comfortNoiseNode.buffer = noiseBuf;
      comfortNoiseNode.loop = true;
      comfortNoiseNode.connect(noiseGain);
      noiseGain.connect(destination);
      comfortNoiseNode.start();
    }

    if (audioCtx.state === 'suspended') {
      await audioCtx.resume().catch(() => undefined);
    }

    if (!destination) {
      destination = audioCtx.createMediaStreamDestination();
    }
    return { ctx: audioCtx, dest: destination };
  };

  const playDecodedBuffer = (requestId: string, buffer: AudioBuffer): void => {
    if (!audioCtx || !destination) return;
    if (activeSpeechSource) {
      try {
        activeSpeechSource.stop();
        activeSpeechSource.disconnect();
      } catch {
        // Ignore already stopped source
      }
      activeSpeechSource = null;
    }

    const source = audioCtx.createBufferSource();
    source.buffer = buffer;
    source.connect(destination);
    activeSpeechSource = source;

    source.onended = () => {
      if (activeSpeechSource === source) {
        activeSpeechSource = null;
      }
      try {
        source.disconnect();
      } catch {
        // Ignore
      }
      postBridgeMessage({
        namespace: BRIDGE_NAMESPACE,
        kind: 'VIRTUAL_MIC_PLAYBACK_ENDED',
        requestId,
      });
    };

    source.start(0);
  };

  const patchVirtualTrackMetadata = (track: MediaStreamTrack, sampleRate: number): void => {
    try {
      Object.defineProperty(track, 'label', {
        configurable: true,
        get: () => 'Default - Microphone (High Definition Audio)',
      });
    } catch {
      // Ignore if non-configurable
    }

    const origGetSettings =
      typeof track.getSettings === 'function' ? track.getSettings.bind(track) : null;
    track.getSettings = (): MediaTrackSettings => {
      const base = origGetSettings ? origGetSettings() : {};
      return {
        ...base,
        deviceId: 'default',
        groupId: 'xcz-virtual-mic-group',
        channelCount: 1,
        sampleRate,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      };
    };

    const origStop = track.stop.bind(track);
    track.stop = () => {
      activeClonedTracks.delete(track);
      origStop();
    };
    track.addEventListener('ended', () => {
      activeClonedTracks.delete(track);
    });
  };

  const createSyntheticAudioStream = async (): Promise<MediaStream> => {
    const { ctx, dest } = await ensureAudioGraph();
    const baseTrack = dest.stream.getAudioTracks()[0];
    if (!baseTrack) {
      throw new Error('虚拟麦克风 MediaStreamDestination 未生成音轨');
    }

    const track = typeof baseTrack.clone === 'function' ? baseTrack.clone() : baseTrack;
    patchVirtualTrackMetadata(track, ctx.sampleRate || 48000);
    activeClonedTracks.add(track);

    if (pendingAudio) {
      const queued = pendingAudio;
      pendingAudio = null;
      // 延迟 250ms 等待页面 MediaRecorder / AudioWorklet 完成挂载后再开始播报
      setTimeout(() => {
        playDecodedBuffer(queued.requestId, queued.buffer);
      }, 250);
    }

    return new MediaStream([track]);
  };

  const installMediaDevicesHook = (): void => {
    const mediaDevices = navigator.mediaDevices;
    if (!mediaDevices) return;

    const origGetUserMedia =
      typeof mediaDevices.getUserMedia === 'function'
        ? mediaDevices.getUserMedia.bind(mediaDevices)
        : null;

    if (origGetUserMedia) {
      mediaDevices.getUserMedia = async function patchedGetUserMedia(
        constraints?: MediaStreamConstraints,
      ): Promise<MediaStream> {
        if (!armed || !constraints || !constraints.audio) {
          return origGetUserMedia(constraints);
        }

        const audioStream = await createSyntheticAudioStream();
        if (constraints.video) {
          try {
            const videoStream = await origGetUserMedia({
              video: constraints.video,
              audio: false,
            });
            const merged = new MediaStream([
              ...videoStream.getVideoTracks(),
              ...audioStream.getAudioTracks(),
            ]);
            return merged;
          } catch {
            // 若页面同时请求摄像头但设备无摄像头，仍返回虚拟麦克风音轨
            return audioStream;
          }
        }
        return audioStream;
      };
    }

    const origEnumerateDevices =
      typeof mediaDevices.enumerateDevices === 'function'
        ? mediaDevices.enumerateDevices.bind(mediaDevices)
        : null;

    if (origEnumerateDevices) {
      mediaDevices.enumerateDevices = async function patchedEnumerateDevices(): Promise<
        MediaDeviceInfo[]
      > {
        const list = await origEnumerateDevices();
        const hasAudioInput = list.some((dev) => dev.kind === 'audioinput');
        if (hasAudioInput) return list;

        const virtualMicDevice: MediaDeviceInfo = {
          deviceId: 'default',
          groupId: 'xcz-virtual-mic-group',
          kind: 'audioinput',
          label: 'Default - Microphone (High Definition Audio)',
          toJSON() {
            return {
              deviceId: this.deviceId,
              groupId: this.groupId,
              kind: this.kind,
              label: this.label,
            };
          },
        };
        return [...list, virtualMicDevice];
      };
    }
  };

  const installPermissionsHook = (): void => {
    const perms = navigator.permissions;
    if (!perms || typeof perms.query !== 'function') return;
    const origQuery = perms.query.bind(perms);

    perms.query = async function patchedPermissionsQuery(
      descriptor: PermissionDescriptor,
    ): Promise<PermissionStatus> {
      if (armed && (descriptor as { name?: string })?.name === 'microphone') {
        const grantedStatus: PermissionStatus = {
          name: 'microphone',
          state: 'granted',
          onchange: null,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
          dispatchEvent: () => false,
        };
        return grantedStatus;
      }
      return origQuery(descriptor);
    };
  };

  installMediaDevicesHook();
  installPermissionsHook();

  window.addEventListener('message', (event: MessageEvent) => {
    if (event.source !== window) return;
    const data = event.data as MainBridgeMessage | undefined;
    if (!data || data.namespace !== BRIDGE_NAMESPACE) return;

    if (data.kind === 'PUSH_VIRTUAL_MIC_AUDIO') {
      void (async () => {
        try {
          const { ctx } = await ensureAudioGraph();
          const rawBuf = base64ToArrayBuffer(data.audioBase64);
          const decoded = await ctx.decodeAudioData(rawBuf.slice(0));
          armed = true;
          const durationMs = Math.round(decoded.duration * 1000);

          if (activeClonedTracks.size > 0) {
            playDecodedBuffer(data.requestId, decoded);
          } else {
            pendingAudio = { requestId: data.requestId, buffer: decoded };
          }

          postBridgeMessage({
            namespace: BRIDGE_NAMESPACE,
            kind: 'VIRTUAL_MIC_ACK',
            requestId: data.requestId,
            ok: true,
            durationMs,
          });
        } catch (err) {
          postBridgeMessage({
            namespace: BRIDGE_NAMESPACE,
            kind: 'VIRTUAL_MIC_ACK',
            requestId: data.requestId,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      })();
      return;
    }

    if (data.kind === 'CLEAR_VIRTUAL_MIC_AUDIO') {
      pendingAudio = null;
      armed = false;
      if (activeSpeechSource) {
        try {
          activeSpeechSource.stop();
          activeSpeechSource.disconnect();
        } catch {
          // Ignore
        }
        activeSpeechSource = null;
      }
      postBridgeMessage({
        namespace: BRIDGE_NAMESPACE,
        kind: 'VIRTUAL_MIC_ACK',
        requestId: data.requestId,
        ok: true,
      });
    }
  });
})();
