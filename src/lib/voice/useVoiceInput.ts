import { useCallback, useEffect, useRef, useState } from 'react';
import { encodeWavPcm16, VOICE_BYTES_PER_SECOND, VOICE_MAX_SECONDS_DEFAULT, VOICE_MIN_SECONDS } from './pcm.ts';
import { PcmRecorder, VoiceRecorderError } from './recorder.ts';
import {
  CaptionSocket,
  fetchVoiceTicket,
  transcribeRecording,
  VoiceApiError,
  type VoiceContext,
  type VoiceMode,
} from './voiceApi.ts';

/**
 * Record → live captions (Vertex Live) → stop → final transcript (Gemini 4) → `onResult`.
 * Only one field records at a time: starting another cancels the first.
 */

export type VoicePhase = 'idle' | 'starting' | 'recording' | 'finishing';

export interface UseVoiceInputOptions {
  mode: VoiceMode;
  /** Read when the recording stops (latest question text etc.). */
  getContext?: () => VoiceContext | undefined;
  /** `final` = Gemini 4 transcript, `caption` = live captions used because the final call failed or was skipped. */
  onResult: (text: string, source: 'final' | 'caption') => void;
}

let cancelActive: (() => void) | null = null;

export function useVoiceInput(options: UseVoiceInputOptions) {
  const [phase, setPhaseState] = useState<VoicePhase>('idle');
  const [caption, setCaption] = useState('');
  const [notice, setNotice] = useState('');
  const [isError, setIsError] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [maxSeconds, setMaxSeconds] = useState(VOICE_MAX_SECONDS_DEFAULT);

  const phaseRef = useRef<VoicePhase>('idle');
  const optsRef = useRef(options);
  optsRef.current = options;
  const recRef = useRef<PcmRecorder | null>(null);
  const sockRef = useRef<CaptionSocket | null>(null);
  const tickRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const maxRef = useRef(VOICE_MAX_SECONDS_DEFAULT);
  const runRef = useRef(0);
  const stopRef = useRef<() => void>(() => {});

  const setPhase = (p: VoicePhase) => {
    phaseRef.current = p;
    setPhaseState(p);
  };

  const clearTick = () => {
    if (tickRef.current) clearInterval(tickRef.current);
    tickRef.current = null;
  };

  const report = (message: string, error: boolean) => {
    setNotice(message);
    setIsError(error);
  };

  const cancel = useCallback(() => {
    runRef.current += 1;
    clearTick();
    recRef.current?.cancel();
    recRef.current = null;
    sockRef.current?.close();
    sockRef.current = null;
    abortRef.current?.abort();
    abortRef.current = null;
    if (cancelActive === cancel) cancelActive = null;
    setPhase('idle');
  }, []);

  const stop = useCallback(async () => {
    if (phaseRef.current !== 'recording') return;
    const run = runRef.current;
    clearTick();
    const rec = recRef.current;
    const sock = sockRef.current;
    recRef.current = null;
    const pcm = rec ? rec.stop() : new Uint8Array(0);
    sock?.end();
    setPhase('finishing');

    const finish = () => {
      if (run !== runRef.current) return;
      sock?.close();
      sockRef.current = null;
      abortRef.current = null;
      if (cancelActive === cancel) cancelActive = null;
      setPhase('idle');
    };

    if (pcm.length / VOICE_BYTES_PER_SECOND < VOICE_MIN_SECONDS) {
      report('녹음이 너무 짧아요. 마이크 버튼을 누르고 말한 뒤 다시 눌러 주세요.', true);
      finish();
      return;
    }
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const out = await transcribeRecording({
        wav: encodeWavPcm16(pcm),
        mode: optsRef.current.mode,
        context: optsRef.current.getContext?.(),
        signal: controller.signal,
      });
      if (run !== runRef.current) return;
      if (out.text) {
        optsRef.current.onResult(out.text, 'final');
        report('받아 적은 글을 넣었어요. 학생 말과 같은지 확인해 주세요.', false);
      } else if (sock?.captionText) {
        optsRef.current.onResult(sock.captionText, 'caption');
        report('실시간 자막을 넣었어요. 확인해 주세요.', false);
      } else {
        report('알아들을 수 있는 말이 없었어요. 마이크 가까이에서 다시 말해 주세요.', true);
      }
    } catch (err) {
      if (run !== runRef.current) return;
      const cap = sock?.captionText || '';
      const msg = err instanceof VoiceApiError ? err.message : '받아 적기에 실패했어요.';
      if (cap) {
        optsRef.current.onResult(cap, 'caption');
        report(`${msg} 실시간 자막을 넣었어요. 확인해 주세요.`, false);
      } else {
        report(msg, true);
      }
    } finally {
      finish();
    }
  }, [cancel]);
  stopRef.current = () => {
    void stop();
  };

  /** While the final transcript is running: put the live captions in now and stop waiting. */
  const insertCaptionNow = useCallback(() => {
    const cap = sockRef.current?.captionText || '';
    if (phaseRef.current !== 'finishing' || !cap) return;
    runRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    optsRef.current.onResult(cap, 'caption');
    report('실시간 자막을 넣었어요. 확인해 주세요.', false);
    sockRef.current?.close();
    sockRef.current = null;
    if (cancelActive === cancel) cancelActive = null;
    setPhase('idle');
  }, [cancel]);

  const start = useCallback(async () => {
    if (phaseRef.current !== 'idle') return;
    if (cancelActive && cancelActive !== cancel) cancelActive();
    cancelActive = cancel;
    const run = ++runRef.current;
    setPhase('starting');
    setCaption('');
    report('', false);
    setElapsed(0);

    const sock = new CaptionSocket({
      onCaption: (text) => {
        if (run === runRef.current) setCaption(text);
      },
      onNotice: (message) => {
        if (run === runRef.current) report(message, false);
      },
    });
    sockRef.current = sock;
    const rec = new PcmRecorder();
    recRef.current = rec;

    // Ticket and microphone permission in parallel; a missing ticket only costs the live captions,
    // unless it says voice input is unavailable for this account (then the final call would fail too).
    let blocked: string | null = null;
    const ticket = fetchVoiceTicket()
      .then((t) => {
        if (run !== runRef.current) return;
        maxRef.current = t.maxSeconds;
        setMaxSeconds(t.maxSeconds);
        sock.connect(t.wsUrl);
      })
      .catch((err: unknown) => {
        if (run !== runRef.current) return;
        const status = err instanceof VoiceApiError ? err.status : 0;
        const msg = err instanceof Error ? err.message : '실시간 자막을 열지 못했어요.';
        if (status === 401 || status === 403 || status === 503) blocked = msg;
        else report('실시간 자막 없이 녹음하고 있어요. 멈추면 받아 적어요.', false);
      });

    try {
      await rec.start({ onFrame: (frame) => sock.send(frame) });
    } catch (err) {
      if (run !== runRef.current) return;
      sock.close();
      sockRef.current = null;
      recRef.current = null;
      if (cancelActive === cancel) cancelActive = null;
      setPhase('idle');
      report(err instanceof VoiceRecorderError ? err.message : '녹음을 시작하지 못했어요.', true);
      return;
    }
    if (run !== runRef.current) {
      rec.cancel();
      return;
    }
    setPhase('recording');
    const startedAt = Date.now();
    tickRef.current = setInterval(() => {
      const s = (Date.now() - startedAt) / 1000;
      setElapsed(Math.floor(s));
      if (s >= maxRef.current) stopRef.current();
    }, 250);

    await ticket;
    if (blocked && run === runRef.current) {
      cancel();
      report(blocked, true);
    }
  }, [cancel]);

  useEffect(() => () => cancel(), [cancel]);

  return { phase, caption, notice, isError, elapsed, maxSeconds, start, stop, cancel, insertCaptionNow };
}
