import { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Network } from 'lucide-react';
import { Button } from '@astryxdesign/core/Button';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { BaeumLineageGraphModal } from './BaeumLineageGraphModal.tsx';
import type {
  CurriculumCoreData,
  CurriculumUnit,
  LearningTypeNode,
  SchoolLevel,
} from '../types/domain.ts';
import {
  getCurriculumIndex,
  getPrereqLevels,
  getSuccLevels,
  loadAllTypeShards,
  loadTypeShard,
  searchTypes,
  unitRank,
} from '../lib/curriculum.ts';

export function LineageMap({
  core,
  unitId,
  onSelectUnit,
  focusedTypeId,
  onSelectType,
}: {
  core: CurriculumCoreData;
  unitId: string | null;
  onSelectUnit?: (unit: CurriculumUnit) => void;
  focusedTypeId?: string | null;
  onSelectType?: (typeId: string | null) => void;
}) {
  const [mode, setMode] = useState<'unit' | 'type'>('unit');
  const [linkFilter, setLinkFilter] = useState<'direct' | 'all'>('direct');
  const [typeLevel, setTypeLevel] = useState<SchoolLevel>('middle');
  const [typeQuery, setTypeQuery] = useState('');
  const [typeItems, setTypeItems] = useState<LearningTypeNode[]>([]);
  const [allTypesMap, setAllTypesMap] = useState<Map<string, LearningTypeNode> | null>(null);
  const [typeLoading, setTypeLoading] = useState(false);
  const [typeLoadError, setTypeLoadError] = useState<string | null>(null);
  const [activeType, setActiveType] = useState<LearningTypeNode | null>(null);
  const [detailUnitId, setDetailUnitId] = useState<string | null>(unitId);
  const [graphModalOpen, setGraphModalOpen] = useState(false);

  const { unitMap, stdMap, succMap } = getCurriculumIndex(core);

  const pickType = (item: LearningTypeNode) => {
    if (item.schoolLevel !== typeLevel) setTypeLevel(item.schoolLevel);
    setActiveType(item);
    onSelectType?.(item.id);
  };

  useEffect(() => {
    setDetailUnitId(unitId);
    const u = unitId ? unitMap.get(unitId) : null;
    if (u) setTypeLevel(u.schoolLevel);
  }, [unitId, unitMap]);

  // Effect 1: Load type shard ONLY when mode or school level changes (never reloads on focusedTypeId change)
  useEffect(() => {
    if (mode !== 'type') return;
    let cancelled = false;
    setTypeLoading(true);
    setTypeLoadError(null);
    loadTypeShard(typeLevel)
      .then((shard) => {
        if (cancelled) return;
        setTypeItems(shard.items);
      })
      .catch((err) => {
        if (!cancelled) {
          setTypeLoadError(err instanceof Error ? err.message : '세부유형 데이터를 불러오지 못했습니다.');
        }
      })
      .finally(() => {
        if (!cancelled) setTypeLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [mode, typeLevel]);

  // Effect 1b: Preload all school-level type shards in type mode so cross-level prereq/succ cards resolve cleanly
  useEffect(() => {
    if (mode !== 'type' || allTypesMap) return;
    let cancelled = false;
    loadAllTypeShards()
      .then((map) => {
        if (!cancelled) setAllTypesMap(map);
      })
      .catch(() => {
        // Fallback silently to active level's typeItems
      });
    return () => {
      cancelled = true;
    };
  }, [mode, allTypesMap]);

  // Effect 2: Sync activeType from focusedTypeId or unit match once typeItems are loaded
  useEffect(() => {
    if (mode !== 'type' || !typeItems.length) return;
    if (focusedTypeId) {
      const found = typeItems.find((x) => x.id === focusedTypeId) || allTypesMap?.get(focusedTypeId);
      if (found) {
        setActiveType(found);
        return;
      }
    }
    setActiveType((prev) => {
      if (prev && (typeItems.some((x) => x.id === prev.id) || allTypesMap?.has(prev.id))) return prev;
      const u = unitId ? unitMap.get(unitId) : null;
      const match = u
        ? typeItems.find((x) => x.standardIds.some((sid) => u.standardIds.includes(sid)))
        : null;
      return match || typeItems[0];
    });
  }, [mode, typeItems, allTypesMap, focusedTypeId, unitId, unitMap]);

  const typeById = useMemo(() => {
    const merged = new Map<string, LearningTypeNode>();
    if (allTypesMap) {
      for (const [k, v] of allTypesMap) merged.set(k, v);
    }
    for (const item of typeItems) merged.set(item.id, item);
    return merged;
  }, [allTypesMap, typeItems]);
  const searchedTypes = useMemo(
    () => (mode === 'type' ? searchTypes(typeItems, typeQuery, 24) : []),
    [mode, typeItems, typeQuery],
  );

  const curUnit = unitId ? unitMap.get(unitId) : null;
  const detailUnit = detailUnitId ? unitMap.get(detailUnitId) : curUnit;

  const prereqUnits = useMemo(() => {
    if (!curUnit) return [];
    const levels = getPrereqLevels(unitMap, curUnit.id, linkFilter === 'direct' ? 1 : 3);
    return levels
      .flat()
      .map((id) => unitMap.get(id)!)
      .filter(Boolean)
      .sort((a, b) => unitRank(b) - unitRank(a))
      .slice(0, linkFilter === 'direct' ? 4 : 6);
  }, [curUnit, unitMap, linkFilter]);

  const succUnits = useMemo(() => {
    if (!curUnit) return [];
    const levels = getSuccLevels(succMap, unitMap, curUnit.id, linkFilter === 'direct' ? 1 : 2);
    return levels
      .flat()
      .map((id) => unitMap.get(id)!)
      .filter(Boolean)
      .sort((a, b) => unitRank(a) - unitRank(b))
      .slice(0, 5);
  }, [curUnit, succMap, unitMap, linkFilter]);

  const activeTypePrereqs = useMemo(() => {
    if (!activeType) return [];
    return activeType.prereqs
      .filter((l) => linkFilter === 'all' || l.grade === 'direct')
      .slice(0, 6);
  }, [activeType, linkFilter]);

  const activeTypeSuccs = useMemo(() => {
    if (!activeType) return [];
    return activeType.succs
      .filter((l) => linkFilter === 'all' || l.grade === 'direct')
      .slice(0, 6);
  }, [activeType, linkFilter]);

  return (
    <div className="lineage-shell">
      <div className="lineage-bar">
        <div className="row lineage-bar-controls" style={{ gap: 10 }}>
          <div className="lineage-controls-scroll">
            <SegmentedControl
              label="배움 지도 보기 모드"
              size="lg"
              value={mode}
              onChange={(val) => setMode(val === 'type' ? 'type' : 'unit')}
            >
              <SegmentedControlItem value="unit" label="단원 배움 지도" />
              <SegmentedControlItem value="type" label={`세부유형 (${core.counts.typesTotal.toLocaleString()})`} />
            </SegmentedControl>
          </div>

          <div className="lineage-controls-scroll">
            <SegmentedControl
              label="연결 깊이"
              size="lg"
              value={linkFilter}
              onChange={(val) => setLinkFilter(val === 'all' ? 'all' : 'direct')}
            >
              <SegmentedControlItem value="direct" label="직접 연결" />
              <SegmentedControlItem value="all" label="전체 연결" />
            </SegmentedControl>
          </div>
        </div>

        <div className="row lineage-bar-actions" style={{ gap: 10 }}>
          <Button
            label="배움잇다 계통도 맵으로 보기"
            variant="primary"
            size="lg"
            icon={<Network size={16} />}
            onClick={() => setGraphModalOpen(true)}
          />
          <span className="hint" style={{ fontSize: 12.5 }}>
            카드를 선택하면 연결 근거와 공식 성취기준이 아래에 표시됩니다.
          </span>
        </div>
      </div>

      {mode === 'unit' ? (
        !curUnit ? (
          <div style={{ padding: 28, textAlign: 'center' }} className="hint">
            단원을 고르면 선행, 현재, 후속 배움 지도가 표시됩니다.
          </div>
        ) : (
          <>
            <div className="lineage-lanes">
              <div className="lineage-col">
                <div className="lineage-col-head">앞선 배움 (선수)</div>
                {prereqUnits.length === 0 ? (
                  <div className="hint" style={{ textAlign: 'center', padding: 12 }}>기초 출발 단원입니다.</div>
                ) : (
                  prereqUnits.map((u) => (
                    <button
                      key={u.id}
                      type="button"
                      className="lineage-node-card"
                      onClick={() => setDetailUnitId(u.id)}
                    >
                      <span className="lineage-node-grade">{u.gradeLabel}</span>
                      <span className="lineage-node-title">{u.name}</span>
                      <span className="lineage-node-reason">{u.standardIds.slice(0, 2).join(', ')}</span>
                    </button>
                  ))
                )}
              </div>

              <div className="lineage-sep lineage-sep-desktop" aria-hidden="true">
                <ChevronRight size={20} />
              </div>
              <div className="lineage-sep-mobile" aria-hidden="true">
                <ChevronDown size={18} />
              </div>

              <div className="lineage-col">
                <div className="lineage-col-head current">지금 단원</div>
                <button
                  type="button"
                  className="lineage-node-card current"
                  onClick={() => setDetailUnitId(curUnit.id)}
                >
                  <span className="lineage-node-grade">{curUnit.gradeLabel}</span>
                  <span className="lineage-node-title">{curUnit.name}</span>
                  <span className="lineage-node-reason">
                    {curUnit.aliases.slice(0, 3).join(' · ') || curUnit.domain || '핵심 단원'}
                  </span>
                </button>
              </div>

              <div className="lineage-sep lineage-sep-desktop" aria-hidden="true">
                <ChevronRight size={20} />
              </div>
              <div className="lineage-sep-mobile" aria-hidden="true">
                <ChevronDown size={18} />
              </div>

              <div className="lineage-col">
                <div className="lineage-col-head">다음 배움 (후속)</div>
                {succUnits.length === 0 ? (
                  <div className="hint" style={{ textAlign: 'center', padding: 12 }}>심화·선택 과목으로 이어집니다.</div>
                ) : (
                  succUnits.map((u) => (
                    <button
                      key={u.id}
                      type="button"
                      className="lineage-node-card post"
                      onClick={() => setDetailUnitId(u.id)}
                    >
                      <span className="lineage-node-grade">{u.gradeLabel}</span>
                      <span className="lineage-node-title">{u.name}</span>
                      <span className="lineage-node-reason">{u.standardIds.slice(0, 2).join(', ')}</span>
                    </button>
                  ))
                )}
              </div>
            </div>

            {detailUnit && (
              <div className="lineage-detail-box">
                <div className="row" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
                  <div className="row" style={{ gap: 8 }}>
                    <span className="meta-tag">{detailUnit.gradeLabel}</span>
                    <strong>{detailUnit.name}</strong>
                  </div>
                  {onSelectUnit && detailUnit.id !== curUnit.id && (
                    <Button
                      label="이 단원으로 전환"
                      variant="primary"
                      size="lg"
                      onClick={() => onSelectUnit(detailUnit)}
                    />
                  )}
                </div>
                <div className="hint" style={{ marginBottom: 8 }}>
                  {detailUnit.standardIds.map((sid) => (
                    <div key={sid}>
                      <strong>[{sid}]</strong> {stdMap.get(sid)?.text || ''}
                    </div>
                  ))}
                </div>
                {detailUnit.rootQuestion && (
                  <div className="q-guide" style={{ marginTop: 6 }}>
                    <strong>뿌리 개념 확인 질문:</strong> {detailUnit.rootQuestion}
                  </div>
                )}
              </div>
            )}
          </>
        )
      ) : (
        <div>
          <div className="lineage-type-bar">
            <div className="row" style={{ gap: 10 }}>
              <div className="lineage-controls-scroll">
                <SegmentedControl
                  label="학교급 선택"
                  size="lg"
                  value={typeLevel}
                  onChange={(val) => setTypeLevel(val as SchoolLevel)}
                >
                  <SegmentedControlItem value="elementary" label="초등" />
                  <SegmentedControlItem value="middle" label="중학" />
                  <SegmentedControlItem value="high" label="고등" />
                </SegmentedControl>
              </div>
              <input
                type="search"
                aria-label="세부유형 검색"
                value={typeQuery}
                onChange={(e) => setTypeQuery(e.target.value)}
                placeholder="세부유형 검색 (예: 역수, 일차함수 기울기, 인수분해)"
                style={{ flex: '1 1 220px' }}
              />
            </div>
            <div className="lineage-type-list">
              {typeLoading ? (
                <span className="hint">세부유형 데이터를 불러오는 중입니다.</span>
              ) : typeLoadError ? (
                <span className="hint" role="alert" style={{ color: 'var(--danger)' }}>
                  {typeLoadError}
                </span>
              ) : (
                searchedTypes.slice(0, 12).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    aria-pressed={activeType?.id === item.id}
                    className={`chip-toggle ${activeType?.id === item.id ? 'active' : ''}`}
                    onClick={() => pickType(item)}
                  >
                    {item.gradeLabel} · {item.label}
                  </button>
                ))
              )}
            </div>
          </div>

          {activeType ? (
            <>
              <div className="lineage-lanes">
                <div className="lineage-col">
                  <div className="lineage-col-head">검증 선행 유형 ({activeTypePrereqs.length})</div>
                  {activeTypePrereqs.length === 0 ? (
                    <div className="hint" style={{ textAlign: 'center', padding: 12 }}>연결된 선행 유형이 없습니다.</div>
                  ) : (
                    activeTypePrereqs.map((link, idx) => {
                      const target = typeById.get(link.targetId);
                      return (
                        <button
                          key={`${link.targetId}_${idx}`}
                          type="button"
                          className="lineage-node-card"
                          onClick={() => target && pickType(target)}
                        >
                          <span className="lineage-node-grade">
                            {target ? target.gradeLabel : '선행'} · {link.grade === 'direct' ? '직접 선행' : '배경 지식'}
                          </span>
                          <span className="lineage-node-title">{target ? target.label : link.targetId}</span>
                          {link.reason && <span className="lineage-node-reason">{link.reason}</span>}
                        </button>
                      );
                    })
                  )}
                </div>

                <div className="lineage-sep lineage-sep-desktop" aria-hidden="true">
                  <ChevronRight size={20} />
                </div>
                <div className="lineage-sep-mobile" aria-hidden="true">
                  <ChevronDown size={18} />
                </div>

                <div className="lineage-col">
                  <div className="lineage-col-head current">선택한 세부유형</div>
                  <div className="lineage-node-card current">
                    <span className="lineage-node-grade">
                      {activeType.gradeLabel} · {activeType.unitLabel}
                    </span>
                    <span className="lineage-node-title">{activeType.label}</span>
                    {activeType.core && (
                      <span className="lineage-node-reason">
                        <strong>풀이 핵심:</strong> {activeType.core}
                      </span>
                    )}
                  </div>
                </div>

                <div className="lineage-sep lineage-sep-desktop" aria-hidden="true">
                  <ChevronRight size={20} />
                </div>
                <div className="lineage-sep-mobile" aria-hidden="true">
                  <ChevronDown size={18} />
                </div>

                <div className="lineage-col">
                  <div className="lineage-col-head">후속 활용 유형 ({activeTypeSuccs.length})</div>
                  {activeTypeSuccs.length === 0 ? (
                    <div className="hint" style={{ textAlign: 'center', padding: 12 }}>후속 연결이 없습니다.</div>
                  ) : (
                    activeTypeSuccs.map((link, idx) => {
                      const target = typeById.get(link.targetId);
                      return (
                        <button
                          key={`${link.targetId}_${idx}`}
                          type="button"
                          className="lineage-node-card post"
                          onClick={() => target && pickType(target)}
                        >
                          <span className="lineage-node-grade">
                            {target ? target.gradeLabel : '후속'} · {link.grade === 'direct' ? '직접 활용' : '배경'}
                          </span>
                          <span className="lineage-node-title">{target ? target.label : link.targetId}</span>
                          {link.reason && <span className="lineage-node-reason">{link.reason}</span>}
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
              <div className="lineage-detail-box">
                <strong>{activeType.label}</strong>
                {activeType.ops.length > 0 && (
                  <div className="hint" style={{ marginTop: 4 }}>
                    수행 요소: {activeType.ops.join(' · ')}
                  </div>
                )}
                {activeType.standardIds.length > 0 && (
                  <div className="hint" style={{ marginTop: 4 }}>
                    연결 성취기준 후보: {activeType.standardIds.map((s) => `[${s}] ${stdMap.get(s)?.text || ''}`).join(' / ')}
                  </div>
                )}
              </div>
            </>
          ) : (
            <div style={{ padding: 24, textAlign: 'center' }} className="hint">
              위에서 세부유형을 검색하거나 선택해 계통도를 살펴보세요.
            </div>
          )}
        </div>
      )}

      {graphModalOpen && (
        <BaeumLineageGraphModal
          core={core}
          unitId={unitId}
          typeItems={typeItems}
          activeType={activeType}
          initialMode={mode}
          initialLinkFilter={linkFilter}
          onSelectUnit={
            onSelectUnit
              ? (unit) => {
                  setDetailUnitId(unit.id);
                  onSelectUnit(unit);
                }
              : undefined
          }
          onSelectType={(tid) => {
            const matched = tid ? typeById.get(tid) ?? null : null;
            if (matched) setActiveType(matched);
            onSelectType?.(tid);
          }}
          onClose={() => setGraphModalOpen(false)}
        />
      )}
    </div>
  );
}
