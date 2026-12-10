import { useEffect, useRef, useState } from 'react';
import { Check, Pencil } from 'lucide-react';
import { Button } from '@astryxdesign/core/Button';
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
    className,
  ]
    .filter(Boolean)
    .join(' ');

  if (!editing) {
    return (
      <div className={rootClassName}>
        <div
          className="editable-math-view"
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            justifyContent: 'space-between',
            gap: compact ? 8 : 10,
            padding: compact ? '8px 10px' : '10px 12px',
            borderRadius: 'var(--radius-md)',
            border: '1px solid var(--hairline)',
            background: 'var(--surface-subtle)',
            minHeight: compact ? 44 : 52,
          }}
        >
          <div
            className={`editable-math-content ${isEmpty ? 'is-empty' : ''}`}
            style={{
              flex: '1 1 auto',
              minWidth: 0,
              fontSize: compact ? 14 : 14.5,
              lineHeight: 1.6,
              color: isEmpty ? 'var(--muted)' : 'var(--ink)',
              wordBreak: 'keep-all',
              overflowWrap: 'anywhere',
              paddingTop: compact ? 4 : 5,
            }}
          >
            <MathText text={isEmpty ? placeholder : value} />
          </div>
          <div className="editable-math-actions" style={{ flexShrink: 0 }}>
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
        </div>
      </div>
    );
  }

  const editControlStyle = monospace
    ? {
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
        fontSize: 13.5,
        minHeight: multiline ? Math.max(62, rows * 26) : undefined,
      }
    : multiline
      ? { minHeight: Math.max(62, rows * 26) }
      : undefined;

  return (
    <div className={rootClassName}>
      <div
        className="editable-math-edit"
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
        }}
      >
        {multiline ? (
          <textarea
            ref={textareaRef}
            id={id}
            aria-label={label}
            value={value}
            rows={rows}
            placeholder={placeholder}
            style={editControlStyle}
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
            style={editControlStyle}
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
          <div className="q-guide editable-math-preview" style={{ marginTop: 0 }}>
            <span className="hint" style={{ display: 'block', marginBottom: 4 }}>
              수식 미리보기
            </span>
            <MathText text={value} />
          </div>
        )}

        <div
          className="editable-math-edit-bar"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            flexWrap: 'wrap',
          }}
        >
          <span className="hint" style={{ fontSize: 12 }}>
            수식은 $...$로 입력 · Esc로 닫기
          </span>
          <Button
            label="완료"
            aria-label={`${label} 수정 완료`}
            variant="primary"
            size="md"
            icon={<Check size={14} aria-hidden="true" />}
            onClick={closeEdit}
          />
        </div>
      </div>
    </div>
  );
}
