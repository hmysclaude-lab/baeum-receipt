import { downsampleFloat32, floatToPcm16, rmsLevel, VOICE_SAMPLE_RATE } from './pcm.ts';

/**
 * Microphone → 16 kHz mono PCM16, in small frames (for live captions) and as one buffer at the end (for the
 * final transcript). Uses ScriptProcessorNode: deprecated but still the one path every target browser runs
 * (iOS Safari, Samsung Internet, Chrome, Firefox) without an extra worklet file under the strict CSP.
 */

export class VoiceRecorderError extends Error {
  override readonly name = 'VoiceRecorderError';
  constructor(
    message: string,
    readonly code: 'unsupported' | 'denied' | 'no_device' | 'failed',
  ) {
    super(message);
  }
}

type AudioContextCtor = typeof AudioContext;

function audioContextCtor(): AudioContextCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { AudioContext?: AudioContextCtor; webkitAudioContext?: AudioContextCtor };
  return w.AudioContext || w.webkitAudioContext || null;
}

export function isVoiceRecordingSupported(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    !!navigator.mediaDevices &&
    typeof navigator.mediaDevices.getUserMedia === 'function' &&
    audioContextCtor() !== null &&
    (typeof window === 'undefined' || window.isSecureContext !== false)
  );
}

export interface RecorderCallbacks {
  /** One frame of 16 kHz PCM16 (about 85 ms). */
  onFrame?: (pcm16: Uint8Array) => void;
  /** Input level 0..1 for the meter. */
  onLevel?: (level: number) => void;
}

export class PcmRecorder {
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private processor: ScriptProcessorNode | null = null;
  private chunks: Uint8Array[] = [];
  private bytes = 0;

  /** Must be called from a click/tap handler (iOS only lets a user gesture start audio). */
  async start(callbacks: RecorderCallbacks = {}): Promise<void> {
    const Ctor = audioContextCtor();
    if (!Ctor || !navigator.mediaDevices?.getUserMedia) {
      throw new VoiceRecorderError('이 브라우저에서는 녹음을 쓸 수 없어요. 최신 Chrome·Safari·삼성 인터넷을 써 주세요.', 'unsupported');
    }
    // Create the context inside the gesture, before the permission prompt's await.
    const ctx = new Ctor();
    this.ctx = ctx;
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (err) {
      void ctx.close().catch(() => {});
      this.ctx = null;
      const name = err instanceof DOMException ? err.name : '';
      if (name === 'NotAllowedError' || name === 'SecurityError') {
        throw new VoiceRecorderError('마이크 권한이 꺼져 있어요. 주소창의 자물쇠(사이트 설정)에서 마이크를 허용해 주세요.', 'denied');
      }
      if (name === 'NotFoundError' || name === 'OverconstrainedError') {
        throw new VoiceRecorderError('연결된 마이크를 찾지 못했어요.', 'no_device');
      }
      throw new VoiceRecorderError('마이크를 열지 못했어요.', 'failed');
    }
    this.stream = stream;
    try {
      if (ctx.state === 'suspended') await ctx.resume();
      const source = ctx.createMediaStreamSource(stream);
      const processor = ctx.createScriptProcessor(4096, 1, 1);
      const inRate = ctx.sampleRate;
      processor.onaudioprocess = (event) => {
        const input = event.inputBuffer.getChannelData(0);
        const pcm = floatToPcm16(downsampleFloat32(input, inRate, VOICE_SAMPLE_RATE));
        if (pcm.length === 0) return;
        this.chunks.push(pcm);
        this.bytes += pcm.length;
        callbacks.onFrame?.(pcm);
        callbacks.onLevel?.(Math.min(1, rmsLevel(input) * 4));
      };
      source.connect(processor);
      // A ScriptProcessor only runs while connected to the output; it writes nothing, so this is silent.
      processor.connect(ctx.destination);
      this.source = source;
      this.processor = processor;
    } catch {
      this.release();
      throw new VoiceRecorderError('녹음을 시작하지 못했어요.', 'failed');
    }
  }

  get recordedBytes(): number {
    return this.bytes;
  }

  /** Stops the microphone and returns everything recorded as one PCM16 buffer. */
  stop(): Uint8Array {
    this.release();
    const out = new Uint8Array(this.bytes);
    let offset = 0;
    for (const c of this.chunks) {
      out.set(c, offset);
      offset += c.length;
    }
    this.chunks = [];
    this.bytes = 0;
    return out;
  }

  /** Stops and drops the recording. */
  cancel(): void {
    this.release();
    this.chunks = [];
    this.bytes = 0;
  }

  private release(): void {
    if (this.processor) {
      this.processor.onaudioprocess = null;
      try {
        this.processor.disconnect();
      } catch {
        // ignore
      }
    }
    try {
      this.source?.disconnect();
    } catch {
      // ignore
    }
    this.stream?.getTracks().forEach((t) => t.stop());
    if (this.ctx && this.ctx.state !== 'closed') void this.ctx.close().catch(() => {});
    this.processor = null;
    this.source = null;
    this.stream = null;
    this.ctx = null;
  }
}
