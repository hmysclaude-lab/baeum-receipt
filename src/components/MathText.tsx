import { useMemo } from 'react';
import { renderLatexToHtml, splitMathSegments } from '../lib/math.ts';

export function MathText({ text, className }: { text: string; className?: string }) {
  const segments = useMemo(() => splitMathSegments(text), [text]);
  return (
    <span className={className} style={{ whiteSpace: 'pre-wrap' }}>
      {segments.map((seg, idx) => {
        if (seg.kind === 'text') return <span key={idx}>{seg.content}</span>;
        const html = renderLatexToHtml(seg.content, seg.kind === 'display');
        return (
          <span
            key={idx}
            className={seg.kind === 'display' ? 'math-display-block' : 'math-inline'}
            dangerouslySetInnerHTML={{ __html: html }}
          />
        );
      })}
    </span>
  );
}
