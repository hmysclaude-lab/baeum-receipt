import { useEffect, useRef } from 'react';
import { ArrowLeft, Bug, Sparkles, Wrench } from 'lucide-react';
import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import {
  CURRENT_VERSION,
  RELEASE_NOTES,
  formatReleaseDate,
  type ReleaseCategory,
} from '../lib/releaseNotes.ts';
import '../styles/updates.css';

function categoryMeta(category: ReleaseCategory): {
  toneClass: string;
  Icon: typeof Sparkles;
} {
  switch (category) {
    case '새 기능':
      return { toneClass: 'is-feature', Icon: Sparkles };
    case '개선':
      return { toneClass: 'is-improvement', Icon: Wrench };
    case '오류 수정':
      return { toneClass: 'is-fix', Icon: Bug };
  }
}

export interface UpdatesPageProps {
  /** True when rendered on the unauthenticated public `/updates` route. */
  standalone?: boolean;
  /** Optional custom back action when standalone. Defaults to navigating to `/`. */
  onBackToWorkspace?: () => void;
}

export function UpdatesPage({
  standalone = false,
  onBackToWorkspace,
}: UpdatesPageProps) {
  const headingRef = useRef<HTMLHeadingElement | null>(null);

  // Move focus to the page heading on entry for keyboard & screen-reader users
  useEffect(() => {
    headingRef.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    if (!standalone) return;
    const prevTitle = document.title;
    document.title = '업데이트 내역 · 배움잇다';
    return () => {
      document.title = prevTitle;
    };
  }, [standalone]);

  const content = (
    <>
      {standalone && (
        <div className="updates-public-bar">
          <div className="updates-public-brand">
            <img src="/icon.svg" alt="" width={32} height={32} />
            <strong>배움잇다 · H-STEPS 질문 영수증</strong>
          </div>
          <Button
            label="워크스페이스로 돌아가기"
            variant="secondary"
            size="lg"
            icon={<ArrowLeft size={15} />}
            onClick={() => {
              if (onBackToWorkspace) onBackToWorkspace();
              else window.location.href = '/';
            }}
          />
        </div>
      )}

      <div className="updates-hero">
        <p className="updates-eyebrow">배움잇다의 변화</p>
        <h1
          ref={headingRef}
          id="updates-heading"
          className="updates-title"
          tabIndex={-1}
        >
          업데이트 내역
        </h1>
        <p className="updates-lead">
          새로운 기능과 개선 내용을 최신순으로 모았습니다.
        </p>

        <div className="updates-summary" aria-label="버전 요약">
          <span className="updates-summary-item">
            현재 버전 <strong>v{CURRENT_VERSION}</strong>
          </span>
          <span className="updates-summary-sep" aria-hidden="true">·</span>
          <span className="updates-summary-item">
            누적 업데이트 <strong>{RELEASE_NOTES.length}건</strong>
          </span>
        </div>
      </div>

      <ol className="updates-list" aria-label="버전별 업데이트 목록">
        {RELEASE_NOTES.map((entry, idx) => {
          const isLatest = idx === 0;
          const { toneClass, Icon } = categoryMeta(entry.category);
          return (
            <li key={entry.version} className="updates-list-item">
              <article
                className={`card updates-card${isLatest ? ' is-latest' : ''}`}
                aria-labelledby={`release-${entry.version}`}
              >
                <div className="updates-card-meta">
                  <div className="updates-card-version-group">
                    <span className="updates-version-tag">v{entry.version}</span>
                    <time className="updates-date" dateTime={entry.date}>
                      {formatReleaseDate(entry.date)}
                    </time>
                    {isLatest && <Badge label="최신 업데이트" variant="info" />}
                  </div>
                  <span className={`updates-category-pill ${toneClass}`}>
                    <Icon size={13} aria-hidden="true" />
                    <span>{entry.category}</span>
                  </span>
                </div>

                <h2 id={`release-${entry.version}`} className="updates-card-title">
                  {entry.title}
                </h2>

                <ul className="updates-changes">
                  {entry.changes.map((line, lineIdx) => (
                    <li key={lineIdx} className="updates-change-item">
                      {line}
                    </li>
                  ))}
                </ul>

                {entry.note && (
                  <p className="updates-card-note">{entry.note}</p>
                )}
              </article>
            </li>
          );
        })}
      </ol>

      <p className="updates-closing">
        업데이트 내역은 새 버전이 나올 때마다 이곳에 계속 쌓입니다.
      </p>
    </>
  );

  if (standalone) {
    return (
      <main className="updates-shell" aria-labelledby="updates-heading">
        <div className="updates-inner">{content}</div>
      </main>
    );
  }

  return (
    <div className="updates-embedded" data-view="updates">
      {content}
    </div>
  );
}
