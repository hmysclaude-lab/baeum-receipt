import type {
  CurriculumCoreData,
  CurriculumUnit,
  LearningTypeNode,
  LearningTypeShard,
  OfficialStandard,
  SchoolLevel,
} from '../types/domain.ts';

let corePromise: Promise<CurriculumCoreData> | null = null;
const shardCache = new Map<SchoolLevel, Promise<LearningTypeShard>>();

export interface CurriculumIndex {
  unitMap: Map<string, CurriculumUnit>;
  stdMap: Map<string, OfficialStandard>;
  succMap: Record<string, string[]>;
}

const curriculumIndexCache = new WeakMap<CurriculumCoreData, CurriculumIndex>();

/**
 * Returns a cached index (`unitMap`, `stdMap`, `succMap`) per `CurriculumCoreData` instance,
 * avoiding per-render Map rebuilds across Home, WorkspaceFlow, Panels, and LineageMap.
 */
export function getCurriculumIndex(core: CurriculumCoreData): CurriculumIndex {
  let ix = curriculumIndexCache.get(core);
  if (!ix) {
    ix = {
      unitMap: new Map(core.units.map((u) => [u.id, u])),
      stdMap: new Map<string, OfficialStandard>(core.standards.map((s) => [s.id, s])),
      succMap: buildSuccessorMap(core.units),
    };
    curriculumIndexCache.set(core, ix);
  }
  return ix;
}

export async function loadCurriculumCore(): Promise<CurriculumCoreData> {
  if (!corePromise) {
    corePromise = fetch('/data/curriculum-core.json').then(async (res) => {
      if (!res.ok) throw new Error('교육과정 데이터를 불러오지 못했습니다.');
      return (await res.json()) as CurriculumCoreData;
    });
  }
  return corePromise;
}

export async function loadTypeShard(level: SchoolLevel): Promise<LearningTypeShard> {
  let p = shardCache.get(level);
  if (!p) {
    p = fetch(`/data/types-${level}.json`).then(async (res) => {
      if (!res.ok) throw new Error(`${level} 세부유형 데이터를 불러오지 못했습니다.`);
      return (await res.json()) as LearningTypeShard;
    });
    shardCache.set(level, p);
  }
  return p;
}

export async function loadAllTypeShards(): Promise<Map<string, LearningTypeNode>> {
  const [e, m, h] = await Promise.all([
    loadTypeShard('elementary'),
    loadTypeShard('middle'),
    loadTypeShard('high'),
  ]);
  const map = new Map<string, LearningTypeNode>();
  for (const shard of [e, m, h]) {
    for (const item of shard.items) map.set(item.id, item);
  }
  return map;
}

export function unitRank(u: CurriculumUnit | undefined): number {
  if (!u) return -1;
  if (u.schoolLevel === 'elementary') {
    if (u.gradeCode === '12') return 15;
    return Number(u.gradeCode) * 10 + Number(u.semester || 0);
  }
  if (u.schoolLevel === 'middle') {
    return 70 + Number(u.gradeCode.slice(1)) * 10;
  }
  // High school ordering
  const highOrder: Record<string, number> = {
    '10공수1': 110,
    '10공수2': 115,
    '12대수': 120,
    '12미적1': 125,
    '12확통': 130,
    '12미적2': 135,
    '12기하': 140,
  };
  return highOrder[u.gradeCode] || 150;
}

export function buildSuccessorMap(units: CurriculumUnit[]): Record<string, string[]> {
  const succ: Record<string, string[]> = {};
  for (const u of units) {
    for (const pid of u.prereqUnitIds) {
      if (!succ[pid]) succ[pid] = [];
      if (!succ[pid].includes(u.id)) succ[pid].push(u.id);
    }
  }
  return succ;
}

export function getPrereqLevels(
  unitMap: Map<string, CurriculumUnit>,
  unitId: string,
  depth = 3,
): string[][] {
  const levels: string[][] = [];
  let frontier = [unitId];
  const seen = new Set([unitId]);
  for (let d = 0; d < depth; d += 1) {
    const next: string[] = [];
    for (const f of frontier) {
      const u = unitMap.get(f);
      for (const pid of u?.prereqUnitIds || []) {
        if (!seen.has(pid) && unitMap.has(pid)) {
          seen.add(pid);
          next.push(pid);
        }
      }
    }
    if (!next.length) break;
    levels.push(next);
    frontier = next;
  }
  return levels;
}

export function getSuccLevels(
  succMap: Record<string, string[]>,
  unitMap: Map<string, CurriculumUnit>,
  unitId: string,
  depth = 2,
): string[][] {
  const levels: string[][] = [];
  let frontier = [unitId];
  const seen = new Set([unitId]);
  for (let d = 0; d < depth; d += 1) {
    const next: string[] = [];
    for (const f of frontier) {
      for (const sid of succMap[f] || []) {
        if (!seen.has(sid) && unitMap.has(sid)) {
          seen.add(sid);
          next.push(sid);
        }
      }
    }
    if (!next.length) break;
    levels.push(next);
    frontier = next;
  }
  return levels;
}

export function formatUnitCatalogForPrompt(
  core: CurriculumCoreData,
  unitId: string,
): { standardsText: string; prereqCatalog: string; bankReference: string } {
  const { unitMap, stdMap } = getCurriculumIndex(core);
  const u = unitMap.get(unitId);
  if (!u) return { standardsText: '', prereqCatalog: '', bankReference: '' };

  const standardsText = u.standardIds
    .map((sid) => {
      const st = stdMap.get(sid);
      return st ? `[${st.id}] ${st.text}` : `[${sid}]`;
    })
    .join(' ');

  const ids = [u.id, ...getPrereqLevels(unitMap, u.id, 3).flat()];
  const prereqCatalog = ids
    .map((id) => {
      const item = unitMap.get(id);
      if (!item) return '';
      const stds = item.standardIds
        .slice(0, 3)
        .map((sid) => stdMap.get(sid)?.text || sid)
        .join(' / ');
      return `- ${item.id} | ${item.gradeLabel} ${item.name} | ${stds}`;
    })
    .filter(Boolean)
    .join('\n');

  const bankReference = ids
    .filter((id) => core.bank[id] && unitMap.has(id))
    .map((id) => {
      const item = unitMap.get(id)!;
      const b = core.bank[id];
      const ex = b.levels.map((l) => `${l.level} "${l.text}"`).join(', ');
      return `- ${item.gradeLabel} ${item.name}: 포인트(${b.points.join(', ')}) / 예시 ${ex}`;
    })
    .join('\n');

  return { standardsText, prereqCatalog, bankReference };
}

export function searchTypes(
  items: LearningTypeNode[],
  query: string,
  limit = 40,
): LearningTypeNode[] {
  const q = query.trim().toLowerCase().replace(/\s+/g, '');
  if (!q) return items.slice(0, limit);
  const scored: Array<{ item: LearningTypeNode; score: number }> = [];
  for (const item of items) {
    const label = item.label.toLowerCase().replace(/\s+/g, '');
    const core = item.core.toLowerCase().replace(/\s+/g, '');
    const unit = `${item.unitLabel}${item.conceptLabel}`.toLowerCase().replace(/\s+/g, '');
    const stds = item.standardIds.join(' ').toLowerCase();
    let score = 0;
    if (label.includes(q)) score += 6;
    if (unit.includes(q)) score += 4;
    if (core.includes(q)) score += 3;
    if (stds.includes(q)) score += 5;
    if (score > 0) scored.push({ item, score });
  }
  scored.sort((a, b) => b.score - a.score || b.item.prereqs.length - a.item.prereqs.length);
  return scored.slice(0, limit).map((x) => x.item);
}
