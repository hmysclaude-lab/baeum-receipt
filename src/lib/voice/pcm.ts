/**
 * Voice input audio helpers shared by the browser recorder and the Worker.
 *
 * The browser records 16 kHz mono 16-bit PCM: the format the Vertex AI Live API takes as `audio/pcm;rate=16000`,
 * and the samples of the WAV file sent for the final Gemini transcription.
 */

export const VOICE_SAMPLE_RATE = 16_000;
/** Bytes per second of 16 kHz mono PCM16. */
export const VOICE_BYTES_PER_SECOND = VOICE_SAMPLE_RATE * 2;
export const VOICE_MAX_SECONDS_DEFAULT = 90;
export const VOICE_MIN_SECONDS = 0.3;
/** Live captions: one browser frame is at most this many bytes (about 0.5 s of audio). */
export const VOICE_MAX_FRAME_BYTES = 16_384;

/**
 * Averages `input` (any rate) down to `outRate`, the way a box filter would: each output sample is the mean of the
 * input samples it covers, so speech keeps its shape without aliasing harsh enough to hurt recognition.
 */
export function downsampleFloat32(input: Float32Array, inRate: number, outRate = VOICE_SAMPLE_RATE): Float32Array {
  if (!(inRate > 0) || !(outRate > 0)) return new Float32Array(0);
  if (inRate === outRate) return input.slice();
  if (inRate < outRate) {
    // Upsample by linear interpolation (rare: some Bluetooth headsets record at 8 kHz).
    const outLen = Math.floor((input.length * outRate) / inRate);
    const out = new Float32Array(outLen);
    for (let i = 0; i < outLen; i += 1) {
      const pos = (i * inRate) / outRate;
      const i0 = Math.floor(pos);
      const i1 = Math.min(i0 + 1, input.length - 1);
      const t = pos - i0;
      out[i] = input[i0] * (1 - t) + input[i1] * t;
    }
    return out;
  }
  const ratio = inRate / outRate;
  const outLen = Math.floor(input.length / ratio);
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i += 1) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = start; j < end; j += 1) sum += input[j];
    out[i] = end > start ? sum / (end - start) : 0;
  }
  return out;
}

/** Float samples in [-1, 1] to little-endian signed 16-bit PCM. */
export function floatToPcm16(samples: Float32Array): Uint8Array {
  const out = new Uint8Array(samples.length * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < samples.length; i += 1) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(i * 2, s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff), true);
  }
  return out;
}

/** Wraps raw PCM16 mono samples in a canonical 44-byte WAV header. */
export function encodeWavPcm16(pcm: Uint8Array, sampleRate = VOICE_SAMPLE_RATE): Uint8Array {
  const out = new Uint8Array(44 + pcm.length);
  const view = new DataView(out.buffer);
  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) out[offset + i] = text.charCodeAt(i);
  };
  ascii(0, 'RIFF');
  view.setUint32(4, 36 + pcm.length, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 16, true); // fmt chunk size
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  ascii(36, 'data');
  view.setUint32(40, pcm.length, true);
  out.set(pcm, 44);
  return out;
}

export interface WavInfo {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  dataOffset: number;
  dataBytes: number;
  seconds: number;
}

/** Reads the fmt/data chunks of a PCM WAV file; null when it is not uncompressed PCM. */
export function parseWav(bytes: Uint8Array): WavInfo | null {
  if (bytes.length < 44) return null;
  const tag = (offset: number) => String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 12;
  let fmt: { format: number; channels: number; sampleRate: number; bitsPerSample: number } | null = null;
  while (offset + 8 <= bytes.length) {
    const id = tag(offset);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === 'fmt ' && size >= 16 && body + 16 <= bytes.length) {
      fmt = {
        format: view.getUint16(body, true),
        channels: view.getUint16(body + 2, true),
        sampleRate: view.getUint32(body + 4, true),
        bitsPerSample: view.getUint16(body + 14, true),
      };
    } else if (id === 'data') {
      if (!fmt || fmt.format !== 1 || fmt.channels < 1 || fmt.sampleRate <= 0 || fmt.bitsPerSample !== 16) return null;
      const dataBytes = Math.min(size, bytes.length - body);
      return {
        sampleRate: fmt.sampleRate,
        channels: fmt.channels,
        bitsPerSample: fmt.bitsPerSample,
        dataOffset: body,
        dataBytes,
        seconds: dataBytes / (fmt.sampleRate * fmt.channels * 2),
      };
    }
    offset = body + size + (size % 2);
  }
  return null;
}

/** Base64 without spreading huge arrays into String.fromCharCode (stack-safe for a few MB). */
export function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    bin += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(bin);
}

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

/** Root-mean-square level of float samples, for the recording meter (0 = silence, ~0.3 = loud speech). */
export function rmsLevel(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) sum += samples[i] * samples[i];
  return Math.sqrt(sum / samples.length);
}

/**
 * Joins a new live caption piece onto what is already shown. Pieces of one utterance are glued as they come;
 * a new utterance starts after a space unless the shown text already ends in whitespace.
 */
export function appendCaption(shown: string, piece: string, newTurn: boolean): string {
  const clean = piece.replace(/\s+/g, ' ');
  if (!shown) return clean.trimStart();
  if (newTurn && !/\s$/.test(shown)) return `${shown} ${clean.trimStart()}`;
  return shown + clean;
}

/**
 * Puts a transcript into a field that may already hold text: appended after a space (single-line) or a newline
 * (multi-line), never replacing what the teacher typed.
 */
export function mergeTranscriptIntoField(current: string, transcript: string, multiline: boolean): string {
  const t = transcript.trim();
  if (!t) return current;
  const c = current.replace(/\s+$/, '');
  if (!c) return t;
  return `${c}${multiline ? '\n' : ' '}${t}`;
}
