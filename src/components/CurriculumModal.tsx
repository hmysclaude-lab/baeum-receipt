import { useEffect, useMemo, useState } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import type { CurriculumCoreData, CurriculumUnit, SchoolLevel } from '../types/domain.ts';

const LEVEL_TABS: Array<{ key: 'all' | SchoolLevel; label: string }> = [
  { key: 'all', label: '전체' },
  { key: 'elementary', label: '초등' },
  { key: 'middle', label: '중학' },
  { key: 'high', label: '고등' },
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

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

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
    <div
      className="modal-bg"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal-box" role="dialog" aria-modal="true" aria-labelledby="curriculum-modal-title">
        <div className="modal-head">
          <div>
            <h3 id="curriculum-modal-title">2022 개정 초·중·고 단원 고르기</h3>
            <span className="hint">
              {core.counts.courses}개 과목 · {core.counts.standards}개 성취기준 · {core.counts.units}개 단원
            </span>
          </div>
          <Button label="닫기" variant="ghost" size="lg" onClick={onClose} />
        </div>

        <div style={{ padding: '14px 20px 0', display: 'flex', flexDirection: 'column', gap: 10 }}>
          <label htmlFor="curriculum-search-input" className="field-label" style={{ marginBottom: 0 }}>
            단원·과목·성취기준 검색
          </label>
          <input
            id="curriculum-search-input"
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="예: 통분, 일차함수, 미분, 10공수1, 9수02-04"
            autoFocus
          />
          <SegmentedControl
            label="학교급 필터"
            size="lg"
            layout="fill"
            value={level}
            onChange={(val) => setLevel(val as 'all' | SchoolLevel)}
          >
            {LEVEL_TABS.map((t) => (
              <SegmentedControlItem key={t.key} value={t.key} label={t.label} />
            ))}
          </SegmentedControl>
        </div>

        <div className="modal-body">
          {grouped.length === 0 ? (
            <p className="hint" style={{ textAlign: 'center', padding: 28 }}>
              찾는 단원이 없습니다. 다른 단원명이나 성취기준 코드로 검색해 보세요.
            </p>
          ) : (
            grouped.map(([gradeLabel, units]) => (
              <div key={gradeLabel} style={{ marginBottom: 18 }}>
                <div style={{ fontSize: 13, fontWeight: 800, color: 'var(--muted)', marginBottom: 8 }}>
                  {gradeLabel}
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(210px, 1fr))', gap: 8 }}>
                  {units.map((u) => (
                    <button
                      key={u.id}
                      type="button"
                      className={`lineage-node-card ${u.id === selectedUnitId ? 'current' : ''}`}
                      onClick={() => {
                        onSelect(u);
                        onClose();
                      }}
                    >
                      <span className="lineage-node-title">{u.name}</span>
                      <span className="lineage-node-reason">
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
