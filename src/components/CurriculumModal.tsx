import { useMemo, useState } from 'react';
import type { CurriculumCoreData, CurriculumUnit, SchoolLevel } from '../types/domain.ts';

const LEVEL_TABS: Array<{ key: 'all' | SchoolLevel; label: string }> = [
  { key: 'all', label: '전체 (초·중·고)' },
  { key: 'elementary', label: '초등 (초1~6)' },
  { key: 'middle', label: '중학 (중1~3)' },
  { key: 'high', label: '고등 (2022 15과목)' },
];

export function CurriculumModal({
  open,
  core,
  selectedUnitId,
  onSelect,
  onClose,
}: {
  open: boolean;
  core: CurriculumCoreData | null;
  selectedUnitId: string | null;
  onSelect: (unit: CurriculumUnit) => void;
  onClose: () => void;
}) {
  const [level, setLevel] = useState<'all' | SchoolLevel>('all');
  const [query, setQuery] = useState('');

  const grouped = useMemo(() => {
    if (!core) return [];
    const q = query.trim().toLowerCase().replace(/\s+/g, '');
    const filtered = core.units.filter((u) => {
      if (level !== 'all' && u.schoolLevel !== level) return false;
      if (!q) return level === 'all' ? u.gradeCode !== '12' : true;
      const hay = `${u.gradeLabel}${u.name}${u.aliases.join('')}${u.standardIds.join('')}`
        .toLowerCase()
        .replace(/\s+/g, '');
      return hay.includes(q);
    });
    const map = new Map<string, CurriculumUnit[]>();
    for (const u of filtered) {
      if (!map.has(u.gradeLabel)) map.set(u.gradeLabel, []);
      map.get(u.gradeLabel)!.push(u);
    }
    return Array.from(map.entries());
  }, [core, level, query]);

  if (!open || !core) return null;

  return (
    <div className="modal-bg" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal-box">
        <div className="modal-head">
          <div>
            <h3>2022 개정 초·중·고 단원 고르기</h3>
            <span className="hint">
              {core.counts.courses}개 과목 · {core.counts.standards}개 공식 성취기준 · {core.counts.units}개 단원
            </span>
          </div>
          <button type="button" className="ghost sm" onClick={onClose}>닫기</button>
        </div>

        <div style={{ padding: '14px 22px 0', display: 'flex', flexDirection: 'column', gap: 10 }}>
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="단원·과목·성취기준 검색 (예: 통분, 일차함수, 미분, 10공수1, 9수02-04)"
            autoFocus
          />
          <div className="row" style={{ gap: 6 }}>
            {LEVEL_TABS.map((t) => (
              <button
                key={t.key}
                type="button"
                className={level === t.key ? 'primary sm' : 'sm'}
                onClick={() => setLevel(t.key)}
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>

        <div className="modal-body">
          {grouped.length === 0 ? (
            <p className="hint" style={{ textAlign: 'center', padding: 28 }}>
              찾는 단원이 없어요. 다른 단원명이나 성취기준 코드로 검색해 보세요.
            </p>
          ) : (
            grouped.map(([gradeLabel, units]) => (
              <div key={gradeLabel} style={{ marginBottom: 18 }}>
                <div style={{ fontSize: 12.5, fontWeight: 800, color: '#4c6584', marginBottom: 8 }}>
                  {gradeLabel}
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(210px, 1fr))', gap: 8 }}>
                  {units.map((u) => (
                    <button
                      key={u.id}
                      type="button"
                      onClick={() => {
                        onSelect(u);
                        onClose();
                      }}
                      style={{
                        flexDirection: 'column',
                        alignItems: 'flex-start',
                        textAlign: 'left',
                        padding: '11px 13px',
                        borderRadius: 14,
                        borderColor: u.id === selectedUnitId ? 'var(--workspace-blue)' : 'var(--line)',
                        background: u.id === selectedUnitId ? 'var(--soft)' : '#ffffff',
                      }}
                    >
                      <span style={{ fontWeight: 750, fontSize: 14 }}>{u.name}</span>
                      <span className="hint" style={{ fontSize: 11.5 }}>
                        {u.aliases.slice(0, 2).join(' · ') || u.standardIds.slice(0, 2).join(', ')}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
