import { useEffect, useRef, useState } from 'react';
import { Check, Pencil } from 'lucide-react';
import { Button } from '@astryxdesign/core/Button';
import { HStack } from '@astryxdesign/core/HStack';
import { VStack } from '@astryxdesign/core/VStack';
import { MathText } from './MathText.tsx';
import { isCommitEnter } from '../lib/variant.ts';

export interface EditableMathFieldProps {
  value: string;
  onChange: (next: string) => void;
  label: string;
  rows?: number;
  placeholder?: string;
  multiline?: boolean;
  compact?: boolean;
  className?: string;
  id?: string;
  editLabel?: string;
  monospace?: boolean;
}

export function EditableMathField({
  value,
  onChange,
  label,
  rows = 2,
  placeholder = '',
  multiline = true,
  compact = false,
  className = '',
  id,
  editLabel = '수정',
  monospace = false,
}: EditableMathFieldProps) {
  const [editing, setEditing] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const editTriggerRef = useRef<HTMLButtonElement | null>(null);
  const wasEditingRef = useRef(false);

  useEffect(() => {
    if (editing) {
      wasEditingRef.current = true;
      const target = multiline ? textareaRef.current : inputRef.current;
      if (target) {
        target.focus();
        const len = target.value.length;
        try {
          target.setSelectionRange(len, len);
        } catch {
          // Ignore selection range errors on non-text input types
        }
      }
    } else if (wasEditingRef.current) {
      wasEditingRef.current = false;
      editTriggerRef.current?.focus();
    }
  }, [editing, multiline]);

  const closeEdit = () => setEditing(false);
  const isEmpty = !value.trim();

  const rootClassName = [
    'editable-math-field',
    editing ? 'is-editing' : 'is-viewing',
    compact ? 'is-compact' : '',
    monospace ? 'is-monospace' : '',
    className,
  ]
    .filter(Boolean)
    .join(' ');

  if (!editing) {
    return (
      <div className={rootClassName}>
        <HStack gap={compact ? 2 : 3} align="start" justify="between" className="editable-math-view">
          <div className={`editable-math-content ${isEmpty ? 'is-empty' : ''}`}>
            <MathText text={isEmpty ? placeholder : value} />
          </div>
          <div className="editable-math-actions">
            <Button
              ref={editTriggerRef}
              id={id}
              label={editLabel}
              aria-label={`${label} ${editLabel}`}
              variant="ghost"
              size="md"
              icon={<Pencil size={14} aria-hidden="true" />}
              onClick={() => setEditing(true)}
            />
          </div>
        </HStack>
      </div>
    );
  }

  const controlClassName = [
    'editable-math-control',
    monospace ? 'is-monospace' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div className={rootClassName}>
      <VStack gap={2} className="editable-math-edit">
        {multiline ? (
          <textarea
            ref={textareaRef}
            id={id}
            aria-label={label}
            value={value}
            rows={rows}
            placeholder={placeholder}
            className={controlClassName}
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                closeEdit();
              }
            }}
          />
        ) : (
          <input
            ref={inputRef}
            id={id}
            type="text"
            aria-label={label}
            value={value}
            placeholder={placeholder}
            className={controlClassName}
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                closeEdit();
              } else if (isCommitEnter(e)) {
                e.preventDefault();
                closeEdit();
              }
            }}
          />
        )}

        {value.includes('$') && (
          <div className="q-guide editable-math-preview">
            <span className="hint editable-math-preview-label">수식 미리보기</span>
            <MathText text={value} />
          </div>
        )}

        <HStack gap={2} align="center" justify="between" wrap="wrap" className="editable-math-edit-bar">
          <span className="hint editable-math-hint">수식은 $...$로 입력 · Esc로 닫기</span>
          <Button
            label="완료"
            aria-label={`${label} 수정 완료`}
            variant="primary"
            size="md"
            icon={<Check size={14} aria-hidden="true" />}
            onClick={closeEdit}
          />
        </HStack>
      </VStack>
    </div>
  );
}
