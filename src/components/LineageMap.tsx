import { useEffect, useMemo, useState } from 'react';
import type {
  CurriculumCoreData,
  CurriculumUnit,
  LearningTypeNode,
  SchoolLevel,
} from '../types/domain.ts';
import {
  buildSuccessorMap,
  getPrereqLevels,
  getSuccLevels,
  loadTypeShard,
  searchTypes,
  unitRank,
} from '../lib/curriculum.ts';

/**
 * H-STEPS Reflect의 배움 지도 기능을 계승하면서,
 * 배움잇다의 프로스티드 글래스 선행→현재→후속 계통도 및 13,002 검증 세부유형 탐색을 흡수한 통합 지도 컴포넌트.
 */
export function LineageMap({
  core,
  unitId,
  onSelectUnit,
  focusedTypeId,
  onSelectType,
  compact = false,
}: {
  core: CurriculumCoreData;
  unitId: string | null;
  onSelectUnit?: (unit: CurriculumUnit) => void;
  focusedTypeId?: string | null;
  onSelectType?: (typeId: string | null) => void;
  compact?: boolean;
}) {
  const [mode, setMode] = useState<'unit' | 'type'>('unit');
  const [linkFilter, setLinkFilter] = useState<'direct' | 'all'>('direct');
  const [typeLevel, setTypeLevel] = useState<SchoolLevel>('middle');
  const [typeQuery, setTypeQuery] = useState('');
  const [typeItems, setTypeItems] = useState<LearningTypeNode[]>([]);
  const [typeLoading, setTypeLoading] = useState(false);
  const [activeType, setActiveType] = useState<LearningTypeNode | null>(null);
  const [detailUnitId, setDetailUnitId] = useState<string | null>(unitId);

  const unitMap = useMemo(() => new Map(core.units.map((u) => [u.id, u])), [core]);
  const stdMap = useMemo(() => new Map(core.standards.map((s) => [s.id, s])), [core]);
  const succMap = useMemo(() => buildSuccessorMap(core.units), [core]);

  useEffect(() => {
    setDetailUnitId(unitId);
    const u = unitId ? unitMap.get(unitId) : null;
    if (u) setTypeLevel(u.schoolLevel);
  }, [unitId, unitMap]);

  useEffect(() => {
    if (mode !== 'type') return;
    let cancelled = false;
    setTypeLoading(true);
    loadTypeShard(typeLevel)
      .then((shard) => {
        if (cancelled) return;
        setTypeItems(shard.items);
        if (focusedTypeId) {
          const found = shard.items.find((x) => x.id === focusedTypeId);
          if (found) setActiveType(found);
        } else if (!activeType && shard.items.length) {
          const u = unitId ? unitMap.get(unitId) : null;
          const match = u
            ? shard.items.find((x) => x.standardIds.some((sid) => u.standardIds.includes(sid)))
            : null;
          setActiveType(match || shard.items[0]);
        }
      })
      .finally(() => {
        if (!cancelled) setTypeLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [mode, typeLevel, focusedTypeId, unitId, unitMap]);

  const typeById = useMemo(() => new Map(typeItems.map((x) => [x.id, x])), [typeItems]);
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
        <div className="row" style={{ gap: 8 }}>
          <div className="lineage-seg" role="group" aria-label="지도 보기 전환">
            <button type="button" aria-pressed={mode === 'unit'} onClick={() => setMode('unit')}>
              단원 배움 지도
            </button>
            <button type="button" aria-pressed={mode === 'type'} onClick={() => setMode('type')}>
              검증 세부유형 계통도 ({core.counts.typesTotal.toLocaleString()}개)
            </button>
          </div>
          <div className="lineage-seg" role="group" aria-label="연결 깊이">
            <button type="button" aria-pressed={linkFilter === 'direct'} onClick={() => setLinkFilter('direct')}>
              직접 연결
            </button>
            <button type="button" aria-pressed={linkFilter === 'all'} onClick={() => setLinkFilter('all')}>
              전체 연결
            </button>
          </div>
        </div>
        <span className="hint" style={{ fontSize: 12 }}>
          선행 배움 → 지금 단원·유형 → 후속 연결 (카드를 누르면 근거와 성취기준이 열려요)
        </span>
      </div>

      {mode === 'unit' ? (
        !curUnit ? (
          <div style={{ padding: 28, textAlign: 'center' }} className="hint">
            먼저 단원을 고르면 초·중·고 배움 지도(선수 → 지금 → 후속)가 열립니다.
          </div>
        ) : (
          <>
            <div className="lineage-lanes">
              <div className="lineage-col">
                <div className="lineage-col-head">앞선 배움 (선수)</div>
                {prereqUnits.length === 0 ? (
                  <div className="hint" style={{ textAlign: 'center', padding: 12 }}>기초 출발 단원이에요</div>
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

              <div className="lineage-arrow" aria-hidden="true">→</div>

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

              <div className="lineage-arrow" aria-hidden="true">→</div>

              <div className="lineage-col">
                <div className="lineage-col-head">다음 배움 (후속)</div>
                {succUnits.length === 0 ? (
                  <div className="hint" style={{ textAlign: 'center', padding: 12 }}>심화·선택 과목으로 이어져요</div>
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
                <div className="row" style={{ justifyContent: 'space-between', marginBottom: 6 }}>
                  <div>
                    <span className="pill" style={{ marginRight: 8 }}>{detailUnit.gradeLabel}</span>
                    <strong>{detailUnit.name}</strong>
                  </div>
                  {onSelectUnit && detailUnit.id !== curUnit.id && (
                    <button type="button" className="sm primary" onClick={() => onSelectUnit(detailUnit)}>
                      이 단원으로 전환
                    </button>
                  )}
                </div>
                <div className="hint" style={{ marginBottom: 6 }}>
                  {detailUnit.standardIds.map((sid) => (
                    <div key={sid}>
                      <strong>[{sid}]</strong> {stdMap.get(sid)?.text || ''}
                    </div>
                  ))}
                </div>
                {detailUnit.rootQuestion && (
                  <div style={{ fontSize: 13, color: '#213754', background: '#f1f6fe', padding: '8px 12px', borderRadius: 10 }}>
                    <strong>뿌리 개념 확인 질문:</strong> {detailUnit.rootQuestion}
                  </div>
                )}
              </div>
            )}
          </>
        )
      ) : (
        <div>
          <div style={{ padding: '12px 16px', background: 'rgba(255,255,255,0.75)', borderBottom: '1px solid var(--hairline)' }}>
            <div className="row" style={{ gap: 8 }}>
              {(['elementary', 'middle', 'high'] as SchoolLevel[]).map((lvl) => (
                <button
                  key={lvl}
                  type="button"
                  className={typeLevel === lvl ? 'primary sm' : 'sm'}
                  onClick={() => setTypeLevel(lvl)}
                >
                  {lvl === 'elementary' ? '초등 유형' : lvl === 'middle' ? '중학 유형' : '고등 유형'}
                </button>
              ))}
              <input
                type="search"
                value={typeQuery}
                onChange={(e) => setTypeQuery(e.target.value)}
                placeholder="세부유형 검색 (예: 역수, 일차함수 기울기, 인수분해, 정적분)"
                style={{ flex: 1, minWidth: 200, minHeight: 38, padding: '6px 12px' }}
              />
            </div>
            {!compact && (
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 10, maxHeight: 96, overflowY: 'auto' }}>
                {typeLoading ? (
                  <span className="hint">세부유형 데이터를 불러오는 중…</span>
                ) : (
                  searchedTypes.slice(0, 12).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      className={activeType?.id === item.id ? 'primary sm' : 'sm'}
                      onClick={() => {
                        setActiveType(item);
                        onSelectType?.(item.id);
                      }}
                    >
                      {item.gradeLabel} · {item.label}
                    </button>
                  ))
                )}
              </div>
            )}
          </div>

          {activeType ? (
            <>
              <div className="lineage-lanes">
                <div className="lineage-col">
                  <div className="lineage-col-head">검증된 선행 유형 ({activeTypePrereqs.length})</div>
                  {activeTypePrereqs.length === 0 ? (
                    <div className="hint" style={{ textAlign: 'center', padding: 12 }}>연결된 선행 유형이 없어요</div>
                  ) : (
                    activeTypePrereqs.map((link, idx) => {
                      const target = typeById.get(link.targetId);
                      return (
                        <button
                          key={`${link.targetId}_${idx}`}
                          type="button"
                          className="lineage-node-card"
                          onClick={() => target && setActiveType(target)}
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

                <div className="lineage-arrow" aria-hidden="true">→</div>

                <div className="lineage-col">
                  <div className="lineage-col-head current">선택한 세부유형</div>
                  <div className="lineage-node-card current">
                    <span className="lineage-node-grade">
                      {activeType.gradeLabel} · {activeType.unitLabel}
                    </span>
                    <span className="lineage-node-title">{activeType.label}</span>
                    {activeType.core && <span className="lineage-node-reason"><strong>풀이 핵심:</strong> {activeType.core}</span>}
                  </div>
                </div>

                <div className="lineage-arrow" aria-hidden="true">→</div>

                <div className="lineage-col">
                  <div className="lineage-col-head">후속 활용 유형 ({activeTypeSuccs.length})</div>
                  {activeTypeSuccs.length === 0 ? (
                    <div className="hint" style={{ textAlign: 'center', padding: 12 }}>후속 연결이 없어요</div>
                  ) : (
                    activeTypeSuccs.map((link, idx) => {
                      const target = typeById.get(link.targetId);
                      return (
                        <button
                          key={`${link.targetId}_${idx}`}
                          type="button"
                          className="lineage-node-card post"
                          onClick={() => target && setActiveType(target)}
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
    </div>
  );
}
