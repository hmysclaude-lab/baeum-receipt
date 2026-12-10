import type { ReactNode } from 'react';
import { Mic, Square } from 'lucide-react';
import { Button } from '@astryxdesign/core/Button';
import { HStack } from '@astryxdesign/core/HStack';
import { Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import { isVoiceRecordingSupported } from '../lib/voice/recorder.ts';
import { useVoiceInput } from '../lib/voice/useVoiceInput.ts';
import type { VoiceContext, VoiceMode } from '../lib/voice/voiceApi.ts';
import '../styles/voice-input.css';

/**
 * A student-response field with a microphone button beside it (학생 응답 음성 입력).
 * Press to record, press again to stop: live captions show while recording (Vertex Live), then the final
 * transcript (Gemini 4) is handed to `onTranscript` for the caller to put in the field.
 */
export interface VoiceFieldProps {
  children: ReactNode;
  /** Receives the transcript; the caller merges it into its own state (append or replace). */
  onTranscript: (text: string, source: 'final' | 'caption') => void;
  /** `answer`: keep only the final answer the student said (short answer fields). */
  mode?: VoiceMode;
  /** Question/unit hints for recognising symbols and names (never the expected answer). */
  getContext?: () => VoiceContext | undefined;
  /** What the field is, for the button's accessible name, e.g. "질문 1 학생 새 응답". */
  fieldLabel: string;
  /** `start` for multi-line fields: the button sits at the top edge. */
  align?: 'center' | 'start';
  isDisabled?: boolean;
}

function mmss(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export function VoiceField({
  children,
  onTranscript,
  mode = 'utterance',
  getContext,
  fieldLabel,
  align = 'center',
  isDisabled,
}: VoiceFieldProps) {
  const voice = useVoiceInput({ mode, getContext, onResult: onTranscript });
  const supported = isVoiceRecordingSupported();

  let status = '';
  if (voice.phase === 'starting') status = '마이크를 여는 중…';
  else if (voice.phase === 'recording') {
    status = voice.caption || '듣고 있어요. 학생이 말을 마치면 멈추기를 눌러 주세요.';
  } else if (voice.phase === 'finishing') {
    status = voice.caption ? `${voice.caption} · 다시 정확하게 받아 적는 중…` : '받아 적는 중…';
  } else if (voice.notice) status = voice.notice;
  if (voice.phase === 'recording' && voice.notice) status = `${status} (${voice.notice})`;

  const recording = voice.phase === 'recording';
  const busy = voice.phase === 'starting' || voice.phase === 'finishing';

  return (
    <VStack gap={1} width="100%" className="voice-field">
      <HStack gap={2} align={align} width="100%" className="voice-field-row">
        {children}
        {supported && (
          <Button
            className={`voice-field-button${recording ? ' is-recording' : ''}`}
            label={
              recording
                ? `멈추기 ${mmss(voice.elapsed)}`
                : busy
                  ? `${fieldLabel} 받아 적는 중`
                  : `${fieldLabel} 음성으로 받아 적기`
            }
            tooltip={recording || busy ? undefined : '음성으로 받아 적기'}
            icon={recording ? <Square size={14} fill="currentColor" /> : <Mic size={16} />}
            isIconOnly={!recording}
            variant={recording ? 'destructive' : 'secondary'}
            size="lg"
            isLoading={busy}
            isDisabled={isDisabled && !recording}
            aria-pressed={recording}
            onClick={() => {
              if (recording) void voice.stop();
              else if (voice.phase === 'idle') void voice.start();
            }}
          />
        )}
      </HStack>
      {status && (
        <HStack gap={2} align="center" wrap="wrap" className="voice-field-status-row">
          <Text
            as="p"
            type="supporting"
            className={`voice-field-status${voice.isError && voice.phase === 'idle' ? ' is-error' : ''}${recording ? ' is-live' : ''}`}
            role="status"
            aria-live="polite"
          >
            {status}
          </Text>
          {voice.phase === 'finishing' && voice.caption && (
            <Button label="자막 그대로 넣기" variant="ghost" size="md" onClick={voice.insertCaptionNow} />
          )}
          {recording && <Button label="취소" variant="ghost" size="md" onClick={voice.cancel} />}
        </HStack>
      )}
    </VStack>
  );
}
