import { useMemo } from 'react';
import { renderLatexToHtml, splitMathSegments } from '../lib/math.ts';

export function MathText({ text, className }: { text: string; className?: string }) {
  const segments = useMemo(() => splitMathSegments(text), [text]);
  // Every formula on every screen is drawn by renderLatexToHtml, which also sets its typography (capitals and units
  // upright). The HTML depends on the text alone, so it is made once per text, not on every re-render.
  const html = useMemo(
    () => segments.map((seg) => (seg.kind === 'text' ? '' : renderLatexToHtml(seg.content, seg.kind === 'display'))),
    [segments],
  );
  return (
    <span className={className} style={{ whiteSpace: 'pre-wrap' }}>
      {segments.map((seg, idx) => {
        if (seg.kind === 'text') return <span key={idx}>{seg.content}</span>;
        return (
          <span
            key={idx}
            className={seg.kind === 'display' ? 'math-display-block' : 'math-inline'}
            dangerouslySetInnerHTML={{ __html: html[idx] }}
          />
        );
      })}
    </span>
  );
}
