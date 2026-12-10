import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  appendCaption,
  base64ToBytes,
  bytesToBase64,
  downsampleFloat32,
  encodeWavPcm16,
  floatToPcm16,
  mergeTranscriptIntoField,
  parseWav,
  VOICE_BYTES_PER_SECOND,
} from '../src/lib/voice/pcm.ts';
import { parseVoiceConfig, VoiceConfigError } from '../worker/voice/config.ts';
import { buildLiveSetupMessage, parseLiveServerMessage } from '../worker/voice/live.ts';
import { buildTranscribePrompt, cleanTranscript, transcribeWithGemini } from '../worker/voice/transcribe.ts';
import { handleVoiceLiveSocket, handleVoiceRoute, runLiveSession } from '../worker/routes/voice.ts';
import { buildSecurityHeaders } from '../worker/securityHeaders.ts';
import { signLiveTicket } from '../worker/live/ticket.ts';
import type { WorkerEnv } from '../worker/env.ts';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const FAKE_SA = JSON.stringify({
  client_email: 'voice-test@example-project.iam.gserviceaccount.com',
  private_key: '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n',
  project_id: 'example-project-1',
});

describe('voice pcm helpers', () => {
  it('downsamples 48 kHz to 16 kHz by averaging', () => {
    const input = new Float32Array(48_000).fill(0.5);
    const out = downsampleFloat32(input, 48_000, 16_000);
    expect(out.length).toBe(16_000);
    expect(out[100]).toBeCloseTo(0.5, 5);
  });

  it('clamps float samples into PCM16', () => {
    const pcm = floatToPcm16(new Float32Array([-2, -1, 0, 1, 2]));
    const view = new DataView(pcm.buffer);
    expect([0, 2, 4, 6, 8].map((o) => view.getInt16(o, true))).toEqual([-32768, -32768, 0, 32767, 32767]);
  });

  it('round-trips a WAV header and base64', () => {
    const pcm = new Uint8Array(VOICE_BYTES_PER_SECOND * 2).map((_, i) => i % 251);
    const wav = encodeWavPcm16(pcm);
    const info = parseWav(base64ToBytes(bytesToBase64(wav)));
    expect(info).toMatchObject({ sampleRate: 16_000, channels: 1, bitsPerSample: 16, dataOffset: 44, dataBytes: pcm.length });
    expect(info?.seconds).toBeCloseTo(2, 5);
    expect(parseWav(new Uint8Array(10))).toBeNull();
  });

  it('rejects non-PCM WAV data', () => {
    const wav = encodeWavPcm16(new Uint8Array(640));
    new DataView(wav.buffer).setUint16(20, 3, true); // IEEE float
    expect(parseWav(wav)).toBeNull();
  });

  it('joins live caption pieces and separates utterances', () => {
    let shown = appendCaption('', '제 생각에는', false);
    shown = appendCaption(shown, ' x 자리에 y + 9', false);
    shown = appendCaption(shown, '그러면 2(y+9)', true);
    expect(shown).toBe('제 생각에는 x 자리에 y + 9 그러면 2(y+9)');
  });

  it('appends a transcript without replacing typed text', () => {
    expect(mergeTranscriptIntoField('', ' y=25 ', false)).toBe('y=25');
    expect(mergeTranscriptIntoField('처음 답 ', 'y=25', false)).toBe('처음 답 y=25');
    expect(mergeTranscriptIntoField('관찰 메모', '두 번째 말', true)).toBe('관찰 메모\n두 번째 말');
    expect(mergeTranscriptIntoField('그대로', '   ', true)).toBe('그대로');
  });
});

describe('voice config', () => {
  it('defaults to the measured Live model and Gemini 4 Neon', () => {
    const cfg = parseVoiceConfig({ GOOGLE_VERTEX_SA_KEY: FAKE_SA } as WorkerEnv);
    expect(cfg).toMatchObject({
      liveModel: 'gemini-3.8-live',
      liveLocation: 'us-central1',
      transcribeModel: 'gemini-4-neon',
      transcribeLocation: 'global',
      maxSeconds: 90,
    });
  });

  it('switches the Live model by env (for a future Gemini 4 Live)', () => {
    const cfg = parseVoiceConfig({
      GOOGLE_VERTEX_SA_KEY: FAKE_SA,
      VERTEX_LIVE_MODEL: 'gemini-4-live',
      VOICE_MAX_SECONDS: '500',
    } as WorkerEnv);
    expect(cfg?.liveModel).toBe('gemini-4-live');
    expect(cfg?.maxSeconds).toBe(120);
  });

  it('returns null without a service account and rejects malformed model names', () => {
    expect(parseVoiceConfig({} as WorkerEnv)).toBeNull();
    expect(() =>
      parseVoiceConfig({ GOOGLE_VERTEX_SA_KEY: FAKE_SA, VERTEX_LIVE_MODEL: '../x' } as WorkerEnv),
    ).toThrow(VoiceConfigError);
  });
});

describe('Vertex Live messages', () => {
  it('asks for input transcription on the regional publisher model', () => {
    const cfg = parseVoiceConfig({ GOOGLE_VERTEX_SA_KEY: FAKE_SA } as WorkerEnv)!;
    const setup = JSON.parse(buildLiveSetupMessage(cfg)).setup;
    expect(setup.model).toBe('projects/example-project-1/locations/us-central1/publishers/google/models/gemini-3.8-live');
    expect(setup.inputAudioTranscription).toEqual({});
  });

  it('reads captions, turn ends and usage; ignores model audio', () => {
    expect(parseLiveServerMessage('{"setupComplete":{}}')).toEqual({ setupComplete: true });
    expect(parseLiveServerMessage('{"serverContent":{"inputTranscription":{"text":"y는 25예요."}}}')).toEqual({
      caption: 'y는 25예요.',
    });
    expect(parseLiveServerMessage('{"voiceActivity":{"type":"ACTIVITY_END"}}')).toEqual({ turnEnded: true });
    expect(parseLiveServerMessage('{"serverContent":{"turnComplete":true}}')).toEqual({ turnEnded: true });
    expect(
      parseLiveServerMessage('{"serverContent":{"modelTurn":{"parts":[{"inlineData":{"data":"AAAA"}}]}}}'),
    ).toEqual({});
    expect(parseLiveServerMessage('{"usageMetadata":{"promptTokenCount":12,"responseTokenCount":3}}')).toEqual({
      inputTokens: 12,
      outputTokens: 3,
    });
    expect(parseLiveServerMessage('not json')).toEqual({});
  });
});

describe('Gemini 4 transcript prompt', () => {
  it('keeps the student words as said and adds the answer rule only for answer fields', () => {
    const p = buildTranscribePrompt('utterance', { question: '②번 식의 x 자리에 y+9를 넣어 볼까요?', unit: '중1 작도와 합동' });
    expect(p).toContain('고치거나 보태지 않습니다');
    expect(p).toContain('교사가 한 질문: ②번 식의 x 자리에 y+9를 넣어 볼까요?');
    expect(p).not.toContain('최종 답으로 말한 것만');
    expect(buildTranscribePrompt('answer')).toContain('최종 답으로 말한 것만');
    expect(buildTranscribePrompt('answer')).not.toContain('참고(');
  });

  it('strips wrappers and treats silence as empty', () => {
    expect(cleanTranscript('```\n2(y+9)+y=93\n```')).toBe('2(y+9)+y=93');
    expect(cleanTranscript('전사: y는 25예요.')).toBe('y는 25예요.');
    expect(cleanTranscript('"x=34"')).toBe('x=34');
    expect(cleanTranscript('(말 없음)')).toBe('');
    expect(cleanTranscript('가'.repeat(3000)).length).toBe(2000);
  });
});

describe('voice routes', () => {
  const env = { KEY_ENCRYPTION_SECRET: 'a'.repeat(32), GOOGLE_VERTEX_SA_KEY: FAKE_SA } as WorkerEnv;

  it('requires a WebSocket upgrade, an allowed origin and a voice ticket', async () => {
    const plain = await handleVoiceLiveSocket(new Request('https://w.example/api/voice/live'), env);
    expect(plain.status).toBe(426);

    const foreign = await handleVoiceLiveSocket(
      new Request('https://w.example/api/voice/live?ticket=x', { headers: { Upgrade: 'websocket', Origin: 'https://evil.example' } }),
      env,
    );
    expect(foreign.status).toBe(403);

    const bad = await handleVoiceLiveSocket(
      new Request('https://w.example/api/voice/live?ticket=x', { headers: { Upgrade: 'websocket', Origin: 'https://w.example' } }),
      env,
    );
    expect(bad.status).toBe(401);

    // A receipt-room ticket must not open the voice socket.
    const { ticket } = await signLiveTicket(env.KEY_ENCRYPTION_SECRET!, {
      receiptId: '00000000-0000-4000-8000-000000000000',
      teacherId: 't1',
    });
    const roomTicket = await handleVoiceLiveSocket(
      new Request(`https://w.example/api/voice/live?ticket=${encodeURIComponent(ticket)}`, {
        headers: { Upgrade: 'websocket', Origin: 'https://w.example' },
      }),
      env,
    );
    expect(roomTicket.status).toBe(401);
  });

  it('fails closed (no Vertex call) when the usage ledger is unavailable', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const { ticket } = await signLiveTicket(env.KEY_ENCRYPTION_SECRET!, { receiptId: 'voice-live:teacher', teacherId: 't-ledger' });
    const res = await handleVoiceLiveSocket(
      new Request(`https://w.example/api/voice/live?ticket=${encodeURIComponent(ticket)}`, {
        headers: { Upgrade: 'websocket', Origin: 'https://w.example' },
      }),
      env, // no Supabase config → no ledger
    );
    expect(res.status).toBe(503);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rejects teacher HTTP routes without a login', async () => {
    const res = await handleVoiceRoute(new Request('https://w.example/api/voice/ticket', { method: 'POST' }), env, '/ticket');
    expect([401, 503]).toContain(res.status);
  });

  it('allows the microphone on teacher pages only', () => {
    expect(buildSecurityHeaders(undefined, {})['Permissions-Policy']).toContain('microphone=(self)');
    expect(buildSecurityHeaders(undefined, { isPublicReceipt: true })['Permissions-Policy']).toContain('microphone=()');
  });
});

class FakeSocket extends EventTarget {
  sent: Array<string | Uint8Array> = [];
  closed = false;
  send(data: string | ArrayBuffer | Uint8Array) {
    this.sent.push(typeof data === 'string' ? data : new Uint8Array(data as ArrayBuffer));
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.dispatchEvent(new Event('close'));
  }
  emit(data: string | ArrayBuffer | Blob) {
    this.dispatchEvent(Object.assign(new Event('message'), { data }));
  }
  json(): Array<Record<string, unknown>> {
    return this.sent.filter((m): m is string => typeof m === 'string').map((m) => JSON.parse(m) as Record<string, unknown>);
  }
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('live caption relay', () => {
  it('relays audio up, captions down, then flushes and closes after end', async () => {
    const server = new FakeSocket();
    const upstream = new FakeSocket();
    const finished: Array<Record<string, unknown>> = [];
    runLiveSession({
      server: server as unknown as WebSocket,
      upstream: upstream as unknown as WebSocket,
      maxBytes: 90 * VOICE_BYTES_PER_SECOND,
      maxSeconds: 90,
      flushMs: 20,
      onFinish: (r) => finished.push({ ...r }),
    });
    expect(server.json()[0]).toMatchObject({ type: 'ready', maxSeconds: 90 });

    server.emit(new Uint8Array(3200).buffer);
    server.emit(new Uint8Array(3).buffer); // odd length: dropped
    await flush();
    expect(upstream.json()).toHaveLength(1);
    expect(upstream.json()[0]).toMatchObject({ realtimeInput: { audio: { mimeType: 'audio/pcm;rate=16000' } } });

    upstream.emit('{"serverContent":{"inputTranscription":{"text":"제 생각에는 x 자리에 y + 9"}}}');
    upstream.emit('{"voiceActivity":{"type":"ACTIVITY_END"}}');
    upstream.emit('{"serverContent":{"inputTranscription":{"text":"그러면 y는 25예요."}}}');
    await flush();
    const captions = server.json().filter((m) => m.type === 'caption');
    expect(captions).toEqual([
      { type: 'caption', text: '제 생각에는 x 자리에 y + 9', newTurn: false },
      { type: 'caption', text: '그러면 y는 25예요.', newTurn: true },
    ]);

    server.emit('{"type":"end"}');
    await flush();
    const up = upstream.json();
    expect(up.at(-1)).toEqual({ realtimeInput: { audioStreamEnd: true } });
    await new Promise((r) => setTimeout(r, 40));
    expect(server.json().at(-1)).toEqual({ type: 'closed' });
    expect(upstream.closed).toBe(true);
    expect(finished).toEqual([expect.objectContaining({ audioBytes: 3200, captions: 2, reason: 'flushed' })]);
  });

  it('stops at the length limit and reports the upstream dropping mid-recording', async () => {
    const server = new FakeSocket();
    const upstream = new FakeSocket();
    const finished: Array<Record<string, unknown>> = [];
    runLiveSession({
      server: server as unknown as WebSocket,
      upstream: upstream as unknown as WebSocket,
      maxBytes: 4000,
      maxSeconds: 1,
      flushMs: 10,
      onFinish: (r) => finished.push({ ...r }),
    });
    server.emit(new Uint8Array(3200).buffer);
    server.emit(new Uint8Array(3200).buffer);
    await flush();
    expect(server.json().find((m) => m.type === 'error')).toMatchObject({ code: 'max_length' });
    expect(upstream.json().at(-1)).toEqual({ realtimeInput: { audioStreamEnd: true } });
    await new Promise((r) => setTimeout(r, 30));
    expect(finished[0]).toMatchObject({ audioBytes: 3200 });

    const server2 = new FakeSocket();
    const upstream2 = new FakeSocket();
    const finished2: Array<Record<string, unknown>> = [];
    runLiveSession({
      server: server2 as unknown as WebSocket,
      upstream: upstream2 as unknown as WebSocket,
      maxBytes: 90 * VOICE_BYTES_PER_SECOND,
      maxSeconds: 90,
      onFinish: (r) => finished2.push({ ...r }),
    });
    server2.emit(new Uint8Array(3200).buffer);
    await flush();
    upstream2.close();
    expect(server2.json().find((m) => m.type === 'error')).toMatchObject({ code: 'upstream' });
    expect(server2.closed).toBe(true);
    expect(finished2[0]).toMatchObject({ errorCode: 'upstream' });
  });

  it('accepts Blob frames (workerd default binaryType) and keeps them ahead of end', async () => {
    const server = new FakeSocket();
    const upstream = new FakeSocket();
    const finished: Array<Record<string, unknown>> = [];
    runLiveSession({
      server: server as unknown as WebSocket,
      upstream: upstream as unknown as WebSocket,
      maxBytes: 90 * VOICE_BYTES_PER_SECOND,
      maxSeconds: 90,
      flushMs: 10,
      onFinish: (r) => finished.push({ ...r }),
    });
    expect((server as unknown as { binaryType?: string }).binaryType).toBe('arraybuffer');
    server.emit(new Blob([new Uint8Array(2730)]));
    server.emit(new Blob([new Uint8Array(2730)]));
    server.emit('{"type":"end"}');
    await new Promise((r) => setTimeout(r, 40));
    const up = upstream.json();
    expect(up.filter((m) => (m.realtimeInput as { audio?: unknown })?.audio)).toHaveLength(3); // 2 frames + silence tail
    expect(up.at(-1)).toEqual({ realtimeInput: { audioStreamEnd: true } });
    expect(finished[0]).toMatchObject({ audioBytes: 5460, reason: 'flushed' });
  });
});

describe('Gemini 4 transcript hedging', () => {
  const cfg = () => parseVoiceConfig({ GOOGLE_VERTEX_SA_KEY: FAKE_SA } as WorkerEnv)!;
  const answer = (text: string) =>
    new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }], modelVersion: 'gemini-4-neon' }), {
      status: 200,
    });
  /** fetch mock: the n-th call answers after delays[n] ms with responses[n], and honours abort. */
  const mockFetch = (delays: number[], responses: Array<() => Response>) => {
    let n = 0;
    return vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
      const i = n++;
      return new Promise<Response>((resolve, reject) => {
        const t = setTimeout(() => resolve(responses[i]()), delays[i]);
        (init?.signal as AbortSignal | undefined)?.addEventListener('abort', () => {
          clearTimeout(t);
          reject(new DOMException('aborted', 'AbortError'));
        });
      });
    });
  };

  it('starts a second request when the first is slow and takes the first answer', async () => {
    const spy = mockFetch([300, 20], [() => answer('느린 답'), () => answer('2(y+9)+y=93')]);
    const reserve = vi.fn(async () => true);
    const out = await transcribeWithGemini({
      config: cfg(),
      accessToken: 't',
      wavBase64: 'AA==',
      mode: 'utterance',
      hedgeAfterMs: 30,
      reserveExtraAttempt: reserve,
    });
    expect(out).toMatchObject({ text: '2(y+9)+y=93', attempts: 2, winner: 1 });
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('does not send the second request when the ledger refuses it', async () => {
    const spy = mockFetch([80], [() => answer('y=25')]);
    const out = await transcribeWithGemini({
      config: cfg(),
      accessToken: 't',
      wavBase64: 'AA==',
      mode: 'answer',
      hedgeAfterMs: 10,
      reserveExtraAttempt: async () => false,
    });
    expect(out).toMatchObject({ text: 'y=25', attempts: 1, winner: 0 });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('retries once at once when the first request fails, then reports the failure', async () => {
    mockFetch([5, 5], [() => new Response('{}', { status: 503 }), () => answer('그래서 y는 25예요.')]);
    const ok = await transcribeWithGemini({ config: cfg(), accessToken: 't', wavBase64: 'AA==', mode: 'utterance', hedgeAfterMs: 10_000 });
    expect(ok).toMatchObject({ text: '그래서 y는 25예요.', attempts: 2, winner: 1 });

    vi.restoreAllMocks();
    mockFetch([5, 5], [() => new Response('{}', { status: 503 }), () => new Response('{}', { status: 500 })]);
    await expect(
      transcribeWithGemini({ config: cfg(), accessToken: 't', wavBase64: 'AA==', mode: 'utterance', hedgeAfterMs: 10_000 }),
    ).rejects.toMatchObject({ code: 'upstream' });
  });
});
