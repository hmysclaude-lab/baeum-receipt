import { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { VStack } from '@astryxdesign/core/VStack';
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
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  // Auto-focus search only on fine-pointer (desktop) devices so phones don't cover the list with a keyboard
  useEffect(() => {
    if (!open) return;
    if (window.matchMedia?.('(pointer: fine)').matches) {
      requestAnimationFrame(() => searchInputRef.current?.focus());
    }
  }, [open]);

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
      <div
        className="modal-box curriculum-modal-box"
        role="dialog"
        aria-modal="true"
        aria-labelledby="curriculum-modal-title"
      >
        <div className="modal-head">
          <VStack gap={0.5} className="curriculum-modal-title-wrap">
            <h3 id="curriculum-modal-title">2022 개정 초·중·고 단원 고르기</h3>
            <span className="hint">
              {core.counts.courses}개 과목 · {core.counts.standards}개 성취기준 · {core.counts.units}개 단원
            </span>
          </VStack>
          <Button label="닫기" variant="ghost" size="lg" onClick={onClose} />
        </div>

        <VStack gap={2} className="curriculum-modal-controls">
          <label htmlFor="curriculum-search-input" className="field-label curriculum-search-label">
            단원·과목·성취기준 검색
          </label>
          <input
            ref={searchInputRef}
            id="curriculum-search-input"
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="예: 통분, 일차함수, 미분, 10공수1, 9수02-04"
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
        </VStack>

        <div className="modal-body curriculum-modal-body">
          {grouped.length === 0 ? (
            <p className="hint curriculum-empty-msg">
              찾는 단원이 없습니다. 다른 단원명이나 성취기준 코드로 검색해 보세요.
            </p>
          ) : (
            grouped.map(([gradeLabel, units]) => (
              <section key={gradeLabel} className="curriculum-grade-group">
                <div className="curriculum-grade-label">{gradeLabel}</div>
                <div className="curriculum-unit-grid">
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
              </section>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
