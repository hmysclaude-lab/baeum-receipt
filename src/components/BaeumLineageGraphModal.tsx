import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowRight,
  Check,
  Crosshair,
  Expand,
  GitBranch,
  Maximize2,
  Minimize2,
  RotateCcw,
  X,
} from 'lucide-react';
import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import type {
  CurriculumCoreData,
  CurriculumUnit,
  LearningTypeNode,
  OfficialStandard,
  StandardLink,
} from '../types/domain.ts';
import {
  buildSuccessorMap,
  getPrereqLevels,
  getSuccLevels,
  loadAllTypeShards,
  unitRank,
} from '../lib/curriculum.ts';

export interface BaeumLineageGraphModalProps {
  core: CurriculumCoreData;
  unitId: string | null;
  typeItems?: LearningTypeNode[];
  activeType?: LearningTypeNode | null;
  initialMode?: 'unit' | 'type';
  initialLinkFilter?: 'direct' | 'all';
  onSelectUnit?: (unit: CurriculumUnit) => void;
  onSelectType?: (typeId: string | null) => void;
  onClose: () => void;
}

type GraphMode = 'unit' | 'type';
type LinkFilter = 'direct' | 'all';
type NodeRole = 'prereq' | 'target' | 'succ';

interface GraphNode {
  id: string;
  label: string;
  code: string;
  gradeLabel: string;
  domain: string;
  layer: number;
  role: NodeRole;
  orderRank: number;
  standardIds: string[];
  rootQuestion?: string;
  coreText?: string;
  ops?: string[];
  unitRef?: CurriculumUnit;
  typeRef?: LearningTypeNode;
  isPlaceholder?: boolean;
}

interface GraphEdge {
  id: string;
  from: string;
  to: string;
  kind: 'direct' | 'background' | 'standard';
  edgeType?: string;
  rationale: string;
  condition: string;
}

interface LayoutNode extends GraphNode {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface LayoutColumn {
  layer: number;
  x: number;
  width: number;
  label: string;
  role: NodeRole;
}

interface GraphLayout {
  nodes: LayoutNode[];
  columns: LayoutColumn[];
  width: number;
  height: number;
}

interface RoutedEdge {
  edge: GraphEdge;
  d: string;
}

interface InspectorLinkEntry {
  id: string;
  direction: 'in' | 'out';
  fromLabel: string;
  toLabel: string;
  badgeLabel: string;
  badgeVariant: 'blue' | 'green' | 'info' | 'neutral';
  rationale: string;
  condition: string;
  targetNodeId?: string;
  targetUnit?: CurriculumUnit;
}

const MIN_SCALE = 0.35;
const MAX_SCALE = 1.8;
const ZOOM_STEP = 0.15;
const MIN_DEPTH = 1;
const MAX_DEPTH = 4;

const STANDARD_LINK_TYPE_LABELS: Record<string, string> = {
  supports: '활용·뒷받침',
  strategy: '해결 전략',
  representation: '표현 연결',
  comparison: '비교 연결',
  prerequisite: '선수 연결',
};

const ROLE_LABELS: Record<NodeRole, string> = {
  prereq: '선행 후보',
  target: '목표 개념',
  succ: '후속 연결',
};

const COLOR_PREREQ = '#1d56b8';
const COLOR_TARGET_BG = '#14243e';
const COLOR_SUCC = '#105f3a';
const COLOR_EDGE_IDLE = '#8b9cb3';
const COLOR_EDGE_CHAIN = '#486894';

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

function columnHeading(layer: number): string {
  if (layer === 0) return '목표 개념';
  if (layer < 0) return `선행 ${Math.abs(layer)}단계`;
  return `후속 ${layer}단계`;
}

function buildUnitGraph(
  core: CurriculumCoreData,
  unitMap: Map<string, CurriculumUnit>,
  succMap: Record<string, string[]>,
  focusUnitId: string | null,
  depth: number,
  linkFilter: LinkFilter,
): { nodes: GraphNode[]; edges: GraphEdge[]; focusNode: GraphNode | null } {
  const resolvedId =
    focusUnitId && unitMap.has(focusUnitId)
      ? focusUnitId
      : core.units[0]?.id ?? null;
  if (!resolvedId) return { nodes: [], edges: [], focusNode: null };
  const focusUnit = unitMap.get(resolvedId);
  if (!focusUnit) return { nodes: [], edges: [], focusNode: null };

  const effectiveDepth = linkFilter === 'direct' ? 1 : clamp(depth, MIN_DEPTH, MAX_DEPTH);
  const nodesMap = new Map<string, GraphNode>();

  const toUnitNode = (u: CurriculumUnit, layer: number, role: NodeRole): GraphNode => ({
    id: u.id,
    label: u.name,
    code: u.standardIds[0] || u.gradeLabel,
    gradeLabel: u.gradeLabel,
    domain: u.domain || u.shortGrade || '',
    layer,
    role,
    orderRank: unitRank(u),
    standardIds: u.standardIds,
    rootQuestion: u.rootQuestion,
    unitRef: u,
  });

  const focusNode = toUnitNode(focusUnit, 0, 'target');
  nodesMap.set(focusNode.id, focusNode);

  const prereqLevels = getPrereqLevels(unitMap, focusUnit.id, effectiveDepth);
  prereqLevels.forEach((ids, idx) => {
    const layer = -(idx + 1);
    for (const id of ids) {
      if (nodesMap.has(id)) continue;
      const u = unitMap.get(id);
      if (!u) continue;
      nodesMap.set(id, toUnitNode(u, layer, 'prereq'));
    }
  });

  const succLevels = getSuccLevels(succMap, unitMap, focusUnit.id, effectiveDepth);
  succLevels.forEach((ids, idx) => {
    const layer = idx + 1;
    for (const id of ids) {
      if (nodesMap.has(id)) continue;
      const u = unitMap.get(id);
      if (!u) continue;
      nodesMap.set(id, toUnitNode(u, layer, 'succ'));
    }
  });

  // Index standardLinks by standard pair to enrich unit-to-unit edges
  const linkByStdPair = new Map<string, StandardLink>();
  for (const sl of core.standardLinks) {
    const key = `${sl.from}=>${sl.to}`;
    if (!linkByStdPair.has(key)) linkByStdPair.set(key, sl);
  }

  const edgesMap = new Map<string, GraphEdge>();
  for (const node of nodesMap.values()) {
    const u = node.unitRef;
    if (!u) continue;
    for (const pid of u.prereqUnitIds) {
      if (pid === u.id || !nodesMap.has(pid)) continue;
      const edgeId = `${pid}=>${u.id}`;
      if (edgesMap.has(edgeId)) continue;
      const parentUnit = unitMap.get(pid);
      let matchedLink: StandardLink | undefined;
      if (parentUnit) {
        outer: for (const pStd of parentUnit.standardIds) {
          for (const cStd of u.standardIds) {
            const hit = linkByStdPair.get(`${pStd}=>${cStd}`);
            if (hit) {
              matchedLink = hit;
              break outer;
            }
          }
        }
      }
      edgesMap.set(edgeId, {
        id: edgeId,
        from: pid,
        to: u.id,
        kind: matchedLink ? 'standard' : 'direct',
        edgeType: matchedLink?.type || 'prerequisite',
        rationale:
          matchedLink?.rationale ||
          `${parentUnit?.name || pid} 개념이 ${u.name} 학습의 선수 기반이 됩니다.`,
        condition: matchedLink?.condition || '',
      });
    }
  }

  return {
    nodes: Array.from(nodesMap.values()),
    edges: Array.from(edgesMap.values()),
    focusNode,
  };
}

function buildTypeGraph(
  typeById: Map<string, LearningTypeNode>,
  focusTypeId: string | null,
  depth: number,
  linkFilter: LinkFilter,
): { nodes: GraphNode[]; edges: GraphEdge[]; focusNode: GraphNode | null } {
  if (!focusTypeId) return { nodes: [], edges: [], focusNode: null };
  const focusItem = typeById.get(focusTypeId);
  if (!focusItem) return { nodes: [], edges: [], focusNode: null };

  const effectiveDepth = linkFilter === 'direct' ? 1 : clamp(depth, MIN_DEPTH, MAX_DEPTH);
  const nodesMap = new Map<string, GraphNode>();
  const edgesMap = new Map<string, GraphEdge>();

  const makeTypeNode = (
    id: string,
    layer: number,
    role: NodeRole,
    orderRank: number,
  ): GraphNode => {
    const item = typeById.get(id);
    if (item) {
      return {
        id: item.id,
        label: item.label,
        code: item.standardIds[0] || item.courseId || item.gradeLabel,
        gradeLabel: item.gradeLabel,
        domain: [item.unitLabel, item.conceptLabel].filter(Boolean).join(' · '),
        layer,
        role,
        orderRank,
        standardIds: item.standardIds,
        coreText: item.core,
        ops: item.ops,
        typeRef: item,
      };
    }
    return {
      id,
      label: id,
      code: id,
      gradeLabel: role === 'prereq' ? '선행 유형' : '후속 유형',
      domain: '세부유형',
      layer,
      role,
      orderRank,
      standardIds: [],
      isPlaceholder: true,
    };
  };

  const focusNode = makeTypeNode(focusItem.id, 0, 'target', 0);
  nodesMap.set(focusNode.id, focusNode);

  const allowLink = (grade: 'direct' | 'background') =>
    linkFilter === 'all' || grade === 'direct';

  const MAX_SIDE_NODES = 42;

  // Traverse prerequisites (left columns: -1, -2, -3, -4)
  let preFrontier: string[] = [focusItem.id];
  let preCount = 0;
  for (let hop = 1; hop <= effectiveDepth; hop += 1) {
    const nextFrontier: string[] = [];
    const perNodeCap = hop === 1 ? 10 : 5;
    for (const curId of preFrontier) {
      const curItem = typeById.get(curId);
      if (!curItem) continue;
      let taken = 0;
      for (const link of curItem.prereqs) {
        if (!allowLink(link.grade)) continue;
        if (link.targetId === curId) continue;
        const already = nodesMap.has(link.targetId);
        if (!already) {
          if (taken >= perNodeCap || preCount >= MAX_SIDE_NODES) continue;
          preCount += 1;
          taken += 1;
          nodesMap.set(
            link.targetId,
            makeTypeNode(link.targetId, -hop, 'prereq', preCount),
          );
          nextFrontier.push(link.targetId);
        }
        const edgeId = `${link.targetId}=>${curId}`;
        if (!edgesMap.has(edgeId) && nodesMap.has(link.targetId)) {
          edgesMap.set(edgeId, {
            id: edgeId,
            from: link.targetId,
            to: curId,
            kind: link.grade,
            edgeType: link.grade === 'direct' ? 'prerequisite' : 'supports',
            rationale: link.reason || '직접 선수 수행 요소로 연결됩니다.',
            condition: link.condition || '',
          });
        }
      }
    }
    if (!nextFrontier.length) break;
    preFrontier = nextFrontier;
  }

  // Traverse successors (right columns: +1, +2, +3, +4)
  let succFrontier: string[] = [focusItem.id];
  let succCount = 0;
  for (let hop = 1; hop <= effectiveDepth; hop += 1) {
    const nextFrontier: string[] = [];
    const perNodeCap = hop === 1 ? 10 : 5;
    for (const curId of succFrontier) {
      const curItem = typeById.get(curId);
      if (!curItem) continue;
      let taken = 0;
      for (const link of curItem.succs) {
        if (!allowLink(link.grade)) continue;
        if (link.targetId === curId) continue;
        const already = nodesMap.has(link.targetId);
        if (!already) {
          if (taken >= perNodeCap || succCount >= MAX_SIDE_NODES) continue;
          succCount += 1;
          taken += 1;
          nodesMap.set(
            link.targetId,
            makeTypeNode(link.targetId, hop, 'succ', succCount),
          );
          nextFrontier.push(link.targetId);
        }
        const edgeId = `${curId}=>${link.targetId}`;
        if (!edgesMap.has(edgeId) && nodesMap.has(link.targetId)) {
          edgesMap.set(edgeId, {
            id: edgeId,
            from: curId,
            to: link.targetId,
            kind: link.grade,
            edgeType: link.grade === 'direct' ? 'supports' : 'representation',
            rationale: link.reason || '후속 세부유형 풀이로 확장됩니다.',
            condition: link.condition || '',
          });
        }
      }
    }
    if (!nextFrontier.length) break;
    succFrontier = nextFrontier;
  }

  // Connect any cross-edges already inside the visible node set
  for (const node of nodesMap.values()) {
    const item = node.typeRef;
    if (!item) continue;
    for (const link of item.succs) {
      if (!allowLink(link.grade)) continue;
      if (link.targetId === node.id || !nodesMap.has(link.targetId)) continue;
      const edgeId = `${node.id}=>${link.targetId}`;
      if (!edgesMap.has(edgeId)) {
        edgesMap.set(edgeId, {
          id: edgeId,
          from: node.id,
          to: link.targetId,
          kind: link.grade,
          edgeType: link.grade === 'direct' ? 'supports' : 'representation',
          rationale: link.reason || '후속 세부유형과 연결됩니다.',
          condition: link.condition || '',
        });
      }
    }
  }

  return {
    nodes: Array.from(nodesMap.values()),
    edges: Array.from(edgesMap.values()),
    focusNode,
  };
}

function computeGraphLayout(
  nodes: GraphNode[],
  edges: GraphEdge[],
  isMobile: boolean,
): GraphLayout {
  if (!nodes.length) {
    return { nodes: [], columns: [], width: 480, height: 320 };
  }

  const cardWidth = isMobile ? 214 : 244;
  const cardHeight = isMobile ? 104 : 112;
  const colGap = isMobile ? 68 : 96;
  const rowGap = 18;
  const padX = 48;
  const topHeader = 66;
  const padBottom = 48;

  const layers = Array.from(new Set(nodes.map((n) => n.layer))).sort((a, b) => a - b);
  const groups: GraphNode[][] = layers.map((layer) =>
    nodes
      .filter((n) => n.layer === layer)
      .sort((a, b) => a.orderRank - b.orderRank || a.label.localeCompare(b.label, 'ko')),
  );

  // 4 alternating barycentric passes to reduce edge crossings cleanly
  const ranks = new Map<string, number>();
  const assignRanks = (group: GraphNode[]) => {
    group.forEach((n, idx) => {
      ranks.set(n.id, (idx + 0.5) / Math.max(1, group.length));
    });
  };
  groups.forEach(assignRanks);

  for (let pass = 0; pass < 4; pass += 1) {
    const order = groups.map((_, i) => i);
    if (pass % 2 === 1) order.reverse();
    for (const gi of order) {
      const group = groups[gi];
      const neighbors = new Map<string, number[]>(group.map((n) => [n.id, []]));
      for (const edge of edges) {
        if (neighbors.has(edge.from) && !neighbors.has(edge.to) && ranks.has(edge.to)) {
          neighbors.get(edge.from)!.push(ranks.get(edge.to)!);
        }
        if (neighbors.has(edge.to) && !neighbors.has(edge.from) && ranks.has(edge.from)) {
          neighbors.get(edge.to)!.push(ranks.get(edge.from)!);
        }
      }
      const score = (n: GraphNode) => {
        const vals = neighbors.get(n.id) || [];
        if (!vals.length) return ranks.get(n.id) ?? 0.5;
        return vals.reduce((acc, v) => acc + v, 0) / vals.length;
      };
      group.sort(
        (a, b) =>
          score(a) - score(b) ||
          a.orderRank - b.orderRank ||
          a.label.localeCompare(b.label, 'ko'),
      );
      assignRanks(group);
    }
  }

  const colHeights = groups.map(
    (g) => g.length * cardHeight + Math.max(0, g.length - 1) * rowGap,
  );
  const maxColHeight = Math.max(cardHeight, ...colHeights);

  const layoutNodes: LayoutNode[] = [];
  const columns: LayoutColumn[] = [];

  groups.forEach((group, colIdx) => {
    const layer = layers[colIdx];
    const x = padX + colIdx * (cardWidth + colGap);
    const colH = colHeights[colIdx];
    const startY = topHeader + (maxColHeight - colH) / 2;
    const colRole: NodeRole = layer === 0 ? 'target' : layer < 0 ? 'prereq' : 'succ';

    columns.push({
      layer,
      x,
      width: cardWidth,
      label: columnHeading(layer),
      role: colRole,
    });

    group.forEach((node, rowIdx) => {
      layoutNodes.push({
        ...node,
        x,
        y: startY + rowIdx * (cardHeight + rowGap),
        width: cardWidth,
        height: cardHeight,
      });
    });
  });

  const width = Math.max(
    420,
    padX * 2 + layers.length * cardWidth + Math.max(0, layers.length - 1) * colGap,
  );
  const height = Math.max(280, topHeader + maxColHeight + padBottom);

  return { nodes: layoutNodes, columns, width, height };
}

function findClearChannelY(
  cards: LayoutNode[],
  wanted: number,
  lane: number,
  floor: number,
): number {
  let best: number | null = null;
  const consider = (top: number, bottom: number) => {
    if (bottom < top) return;
    const room = bottom - top;
    const shift = room > 24 ? ((lane % 3) - 1) * 5 : 0;
    const y =
      room > 40 ? clamp(wanted + shift, top + 10, bottom - 10) : (top + bottom) / 2;
    if (best === null || Math.abs(y - wanted) < Math.abs(best - wanted)) {
      best = y;
    }
  };

  let prev = floor;
  for (const card of cards) {
    consider(prev + 4, card.y - 4);
    prev = Math.max(prev, card.y + card.height);
  }
  consider(prev + 4, prev + 48);
  return best ?? wanted;
}

function routeGraphEdges(layout: GraphLayout, edges: GraphEdge[]): RoutedEdge[] {
  const byId = new Map(layout.nodes.map((n) => [n.id, n]));
  const xs = Array.from(new Set(layout.nodes.map((n) => n.x))).sort((a, b) => a - b);
  const colIndexByX = new Map(xs.map((x, idx) => [x, idx]));
  const colCards: LayoutNode[][] = xs.map(() => []);
  for (const n of layout.nodes) {
    const ci = colIndexByX.get(n.x);
    if (ci !== undefined) colCards[ci].push(n);
  }
  colCards.forEach((list) => list.sort((a, b) => a.y - b.y));

  const routes: RoutedEdge[] = [];

  edges.forEach((edge, index) => {
    const from = byId.get(edge.from);
    const to = byId.get(edge.to);
    if (!from || !to || from.id === to.id) return;

    const a = colIndexByX.get(from.x);
    const b = colIndexByX.get(to.x);
    if (a === undefined || b === undefined) return;

    if (a === b) {
      const reach = 24 + (index % 3) * 8;
      const sx = from.x + from.width;
      const tx = to.x + to.width + 2;
      const sy = from.y + from.height * (to.y > from.y ? 0.68 : 0.32);
      const ty = to.y + to.height * (to.y > from.y ? 0.32 : 0.68);
      const d = `M ${sx} ${sy} C ${sx + reach} ${sy} ${tx + reach} ${ty} ${tx} ${ty}`;
      routes.push({ edge, d });
      return;
    }

    const forward = b > a;
    const sx = forward ? from.x + from.width : from.x;
    const tx = forward ? to.x - 4 : to.x + to.width + 4;
    const sy = from.y + from.height / 2;
    const ty = to.y + to.height / 2;

    if (Math.abs(b - a) === 1) {
      const mid = (sx + tx) / 2;
      const d = `M ${sx} ${sy} C ${mid} ${sy} ${mid} ${ty} ${tx} ${ty}`;
      routes.push({ edge, d });
      return;
    }

    // Multi-column skip edge: thread through intermediate column gaps with smooth cubic Beziers
    let d = `M ${sx} ${sy}`;
    let curX = sx;
    let curY = sy;
    const step = forward ? 1 : -1;
    const floor = 56;
    for (let c = a + step; c !== b; c += step) {
      const colLeft = xs[c];
      const colWidth = colCards[c][0]?.width || from.width;
      const enterX = forward ? colLeft - 12 : colLeft + colWidth + 12;
      const leaveX = forward ? colLeft + colWidth + 12 : colLeft - 12;
      const wantedY = sy + ((ty - sy) * (c - a)) / (b - a);
      const crossingY = findClearChannelY(colCards[c], wantedY, index, floor);
      const midX = (curX + enterX) / 2;
      d += ` C ${midX} ${curY} ${midX} ${crossingY} ${enterX} ${crossingY} L ${leaveX} ${crossingY}`;
      curX = leaveX;
      curY = crossingY;
    }
    const endMid = (curX + tx) / 2;
    d += ` C ${endMid} ${curY} ${endMid} ${ty} ${tx} ${ty}`;
    routes.push({ edge, d });
  });

  return routes;
}

function computeReachability(
  edges: GraphEdge[],
  startId: string | null,
): {
  before: Set<string>;
  after: Set<string>;
  directIn: Set<string>;
  directOut: Set<string>;
} {
  const before = new Set<string>();
  const after = new Set<string>();
  const directIn = new Set<string>();
  const directOut = new Set<string>();
  if (!startId) return { before, after, directIn, directOut };

  const inMap = new Map<string, string[]>();
  const outMap = new Map<string, string[]>();
  for (const e of edges) {
    if (!inMap.has(e.to)) inMap.set(e.to, []);
    inMap.get(e.to)!.push(e.from);
    if (!outMap.has(e.from)) outMap.set(e.from, []);
    outMap.get(e.from)!.push(e.to);
  }

  for (const prev of inMap.get(startId) || []) directIn.add(prev);
  for (const next of outMap.get(startId) || []) directOut.add(next);

  const walk = (adj: Map<string, string[]>, bag: Set<string>) => {
    const queue = [startId];
    const visited = new Set([startId]);
    while (queue.length) {
      const cur = queue.shift()!;
      for (const nxt of adj.get(cur) || []) {
        if (!visited.has(nxt)) {
          visited.add(nxt);
          bag.add(nxt);
          queue.push(nxt);
        }
      }
    }
  };

  walk(inMap, before);
  walk(outMap, after);
  return { before, after, directIn, directOut };
}

function findNextNodeInDirection(
  nodes: LayoutNode[],
  currentId: string,
  key: string,
): string | null {
  const current = nodes.find((n) => n.id === currentId);
  if (!current) return null;
  const cx = current.x + current.width / 2;
  const cy = current.y + current.height / 2;
  let best: LayoutNode | null = null;
  let bestScore = Infinity;
  for (const node of nodes) {
    if (node.id === currentId) continue;
    const dx = node.x + node.width / 2 - cx;
    const dy = node.y + node.height / 2 - cy;
    const along =
      key === 'ArrowRight'
        ? dx
        : key === 'ArrowLeft'
          ? -dx
          : key === 'ArrowDown'
            ? dy
            : -dy;
    const across =
      key === 'ArrowRight' || key === 'ArrowLeft' ? Math.abs(dy) : Math.abs(dx);
    if (along <= 1) continue;
    const score = along + across * 2;
    if (score < bestScore) {
      best = node;
      bestScore = score;
    }
  }
  return best?.id ?? null;
}

export function BaeumLineageGraphModal({
  core,
  unitId,
  typeItems = [],
  activeType = null,
  initialMode = 'unit',
  initialLinkFilter = 'direct',
  onSelectUnit,
  onSelectType,
  onClose,
}: BaeumLineageGraphModalProps) {
  const hasTypeMode = typeItems.length > 0 || activeType !== null;
  const resolvedInitialMode: GraphMode =
    initialMode === 'type' && hasTypeMode ? 'type' : 'unit';
  const initialDepth = initialLinkFilter === 'all' ? 3 : 1;

  const [mode, setMode] = useState<GraphMode>(resolvedInitialMode);
  const [linkFilter, setLinkFilter] = useState<LinkFilter>(initialLinkFilter);
  const [depth, setDepth] = useState<number>(initialDepth);

  const initialFocusUnitId = useMemo(
    () => unitId || core.units[0]?.id || null,
    [unitId, core.units],
  );
  const initialFocusTypeId = useMemo(
    () => activeType?.id || typeItems[0]?.id || null,
    [activeType, typeItems],
  );

  const [focusUnitId, setFocusUnitId] = useState<string | null>(initialFocusUnitId);
  const [focusTypeId, setFocusTypeId] = useState<string | null>(initialFocusTypeId);
  const [selectedId, setSelectedId] = useState<string | null>(
    resolvedInitialMode === 'type' ? initialFocusTypeId : initialFocusUnitId,
  );
  const [allTypesMap, setAllTypesMap] = useState<Map<string, LearningTypeNode> | null>(
    null,
  );
  const [liveStatus, setLiveStatus] = useState('');

  // Phones (<= 599px): full-screen sheet; <= 768px (incl. Z Fold unfolded 673px): stacked inspector inside centered modal
  const [isPhone, setIsPhone] = useState<boolean>(() =>
    typeof window !== 'undefined'
      ? window.matchMedia('(max-width: 599px)').matches
      : false,
  );
  const [isMobile, setIsMobile] = useState<boolean>(() =>
    typeof window !== 'undefined'
      ? window.matchMedia('(max-width: 768px)').matches
      : false,
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mqPhone = window.matchMedia('(max-width: 599px)');
    const mqNarrow = window.matchMedia('(max-width: 768px)');
    const onPhone = (e: MediaQueryListEvent) => setIsPhone(e.matches);
    const onNarrow = (e: MediaQueryListEvent) => setIsMobile(e.matches);
    setIsPhone(mqPhone.matches);
    setIsMobile(mqNarrow.matches);
    mqPhone.addEventListener('change', onPhone);
    mqNarrow.addEventListener('change', onNarrow);
    return () => {
      mqPhone.removeEventListener('change', onPhone);
      mqNarrow.removeEventListener('change', onNarrow);
    };
  }, []);

  // Load all school-level type shards when in type mode so cross-level links resolve cleanly
  useEffect(() => {
    if (mode !== 'type' || allTypesMap) return;
    let cancelled = false;
    loadAllTypeShards()
      .then((map) => {
        if (!cancelled) setAllTypesMap(map);
      })
      .catch(() => {
        // Fallback silently to provided typeItems shard
      });
    return () => {
      cancelled = true;
    };
  }, [mode, allTypesMap]);

  // Body scroll lock, Escape close, and focus restoration
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const prevFocusedRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (typeof document === 'undefined') return;
    prevFocusedRef.current = document.activeElement as HTMLElement | null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const focusTimer = window.setTimeout(() => {
      closeBtnRef.current?.focus({ preventScroll: true });
    }, 0);

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown);

    return () => {
      window.clearTimeout(focusTimer);
      window.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = prevOverflow;
      prevFocusedRef.current?.focus?.({ preventScroll: true });
    };
  }, []);

  const unitMap = useMemo(
    () => new Map(core.units.map((u) => [u.id, u])),
    [core.units],
  );
  const stdMap = useMemo(
    () => new Map<string, OfficialStandard>(core.standards.map((s) => [s.id, s])),
    [core.standards],
  );
  const succMap = useMemo(() => buildSuccessorMap(core.units), [core.units]);

  const stdToUnits = useMemo(() => {
    const map = new Map<string, CurriculumUnit[]>();
    for (const u of core.units) {
      for (const sid of u.standardIds) {
        const list = map.get(sid);
        if (list) list.push(u);
        else map.set(sid, [u]);
      }
    }
    return map;
  }, [core.units]);

  const typeById = useMemo(() => {
    const merged = new Map<string, LearningTypeNode>();
    if (allTypesMap) {
      for (const [k, v] of allTypesMap) merged.set(k, v);
    }
    for (const item of typeItems) merged.set(item.id, item);
    if (activeType) merged.set(activeType.id, activeType);
    return merged;
  }, [allTypesMap, typeItems, activeType]);

  // Build graph data for active mode
  const graphData = useMemo(() => {
    if (mode === 'type') {
      return buildTypeGraph(typeById, focusTypeId, depth, linkFilter);
    }
    return buildUnitGraph(core, unitMap, succMap, focusUnitId, depth, linkFilter);
  }, [mode, typeById, focusTypeId, core, unitMap, succMap, focusUnitId, depth, linkFilter]);

  const layout = useMemo(
    () => computeGraphLayout(graphData.nodes, graphData.edges, isMobile),
    [graphData.nodes, graphData.edges, isMobile],
  );

  const routedEdges = useMemo(
    () => routeGraphEdges(layout, graphData.edges),
    [layout, graphData.edges],
  );

  const activeFocusId = graphData.focusNode?.id ?? null;

  // Keep selectedId valid when graph changes
  const resolvedSelectedId = useMemo(() => {
    if (selectedId && layout.nodes.some((n) => n.id === selectedId)) {
      return selectedId;
    }
    return activeFocusId || layout.nodes[0]?.id || null;
  }, [selectedId, layout.nodes, activeFocusId]);

  const selectedNode = useMemo(
    () => layout.nodes.find((n) => n.id === resolvedSelectedId) || null,
    [layout.nodes, resolvedSelectedId],
  );

  const reachability = useMemo(
    () => computeReachability(graphData.edges, resolvedSelectedId),
    [graphData.edges, resolvedSelectedId],
  );

  // Pan & Zoom state
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const [scale, setScale] = useState<number>(1);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 24, y: 24 });
  const [isPanning, setIsPanning] = useState(false);

  const scaleRef = useRef(scale);
  scaleRef.current = scale;
  const panRef = useRef(pan);
  panRef.current = pan;

  const dragRef = useRef<{
    active: boolean;
    pointerId: number;
    startX: number;
    startY: number;
    originPanX: number;
    originPanY: number;
    moved: boolean;
    captured: boolean;
  }>({
    active: false,
    pointerId: -1,
    startX: 0,
    startY: 0,
    originPanX: 0,
    originPanY: 0,
    moved: false,
    captured: false,
  });
  const suppressClickRef = useRef(false);

  const fitToViewport = useCallback(
    (targetLayout: GraphLayout = layout) => {
      const vp = viewportRef.current;
      if (!vp || !targetLayout.nodes.length) return;
      const vw = vp.clientWidth || 720;
      const vh = vp.clientHeight || 480;
      const pad = isMobile ? 24 : 44;
      const nextScale = clamp(
        Math.min(
          (vw - pad * 2) / Math.max(1, targetLayout.width),
          (vh - pad * 2) / Math.max(1, targetLayout.height),
        ),
        MIN_SCALE,
        1.08,
      );
      const nextX = (vw - targetLayout.width * nextScale) / 2;
      const nextY = (vh - targetLayout.height * nextScale) / 2;
      setScale(nextScale);
      setPan({ x: nextX, y: nextY });
    },
    [layout, isMobile],
  );

  const centerOnNode = useCallback(
    (targetId: string | null, nextScaleOverride?: number) => {
      const vp = viewportRef.current;
      if (!vp || !targetId) return;
      const node = layout.nodes.find((n) => n.id === targetId);
      if (!node) return;
      const vw = vp.clientWidth || 720;
      const vh = vp.clientHeight || 480;
      const s = nextScaleOverride ?? scaleRef.current;
      const cx = node.x + node.width / 2;
      const cy = node.y + node.height / 2;
      setScale(s);
      setPan({
        x: vw / 2 - cx * s,
        y: vh / 2 - cy * s,
      });
    },
    [layout.nodes],
  );

  const zoomAtCenter = useCallback((nextScaleRaw: number) => {
    const vp = viewportRef.current;
    const prevScale = scaleRef.current;
    const nextScale = clamp(nextScaleRaw, MIN_SCALE, MAX_SCALE);
    if (!vp) {
      setScale(nextScale);
      return;
    }
    const cx = vp.clientWidth / 2;
    const cy = vp.clientHeight / 2;
    const ratio = nextScale / prevScale;
    setScale(nextScale);
    setPan({
      x: cx - (cx - panRef.current.x) * ratio,
      y: cy - (cy - panRef.current.y) * ratio,
    });
  }, []);

  // Auto-fit whenever graph topology changes (open, mode, focus, depth, linkFilter)
  const topologyKey = `${mode}:${activeFocusId || ''}:${depth}:${linkFilter}:${layout.nodes.length}:${isMobile ? 'm' : 'd'}`;
  useLayoutEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      fitToViewport(layout);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [topologyKey, fitToViewport, layout]);

  // Non-passive mouse wheel zoom around pointer cursor
  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = vp.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const prevScale = scaleRef.current;
      const factor = e.deltaY < 0 ? 1.1 : 0.9;
      const nextScale = clamp(prevScale * factor, MIN_SCALE, MAX_SCALE);
      if (Math.abs(nextScale - prevScale) < 0.0001) return;
      const ratio = nextScale / prevScale;
      setScale(nextScale);
      setPan({
        x: mx - (mx - panRef.current.x) * ratio,
        y: my - (my - panRef.current.y) * ratio,
      });
    };
    vp.addEventListener('wheel', onWheel, { passive: false });
    return () => vp.removeEventListener('wheel', onWheel);
  }, []);

  const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const targetEl = e.target as HTMLElement | null;
    const onButton = Boolean(targetEl?.closest('button'));
    dragRef.current = {
      active: true,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      originPanX: panRef.current.x,
      originPanY: panRef.current.y,
      moved: false,
      captured: false,
    };
    if (!onButton) {
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
        dragRef.current.captured = true;
      } catch {
        // Ignore pointer capture errors on synthetic events
      }
      setIsPanning(true);
    }
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d.active || d.pointerId !== e.pointerId) return;
    const dx = e.clientX - d.startX;
    const dy = e.clientY - d.startY;
    if (!d.moved && Math.hypot(dx, dy) > 6) {
      d.moved = true;
      if (!d.captured) {
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
          d.captured = true;
        } catch {
          // Ignore pointer capture errors
        }
      }
      setIsPanning(true);
    }
    if (d.moved || d.captured) {
      setPan({
        x: d.originPanX + dx,
        y: d.originPanY + dy,
      });
    }
  };

  const endDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d.active || d.pointerId !== e.pointerId) return;
    if (d.moved) {
      suppressClickRef.current = true;
      window.setTimeout(() => {
        suppressClickRef.current = false;
      }, 0);
    }
    if (d.captured) {
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // Ignore release errors
      }
    }
    dragRef.current.active = false;
    dragRef.current.captured = false;
    setIsPanning(false);
  };

  const handleModeChange = (nextMode: GraphMode) => {
    if (nextMode === mode) return;
    setMode(nextMode);
    if (nextMode === 'type') {
      let nextTypeId = focusTypeId;
      if (!nextTypeId || !typeById.has(nextTypeId)) {
        const curUnit = focusUnitId ? unitMap.get(focusUnitId) : null;
        const matched = curUnit
          ? typeItems.find((item) =>
              item.standardIds.some((sid) => curUnit.standardIds.includes(sid)),
            )
          : null;
        nextTypeId = matched?.id || activeType?.id || typeItems[0]?.id || null;
        setFocusTypeId(nextTypeId);
      }
      setSelectedId(nextTypeId);
    } else {
      const nextUnitId = focusUnitId || initialFocusUnitId;
      setFocusUnitId(nextUnitId);
      setSelectedId(nextUnitId);
    }
  };

  const handleLinkFilterChange = (next: LinkFilter) => {
    setLinkFilter(next);
    if (next === 'direct') {
      setDepth(1);
    } else {
      setDepth((prev) => Math.max(prev, 3));
    }
  };

  const handleExpandDepth = () => {
    setDepth((prev) => {
      const next = Math.min(MAX_DEPTH, prev + 1);
      setLiveStatus(`연결 깊이를 ${next}단계로 펼쳤습니다.`);
      return next;
    });
    setLinkFilter('all');
  };

  const handleCollapseDepth = () => {
    setDepth((prev) => {
      const next = Math.max(MIN_DEPTH, prev - 1);
      if (next === 1) setLinkFilter('direct');
      setLiveStatus(`연결 깊이를 ${next}단계로 접었습니다.`);
      return next;
    });
  };

  const handleResetView = () => {
    setLinkFilter(initialLinkFilter);
    setDepth(initialDepth);
    if (mode === 'type') {
      setFocusTypeId(initialFocusTypeId);
      setSelectedId(initialFocusTypeId);
    } else {
      setFocusUnitId(initialFocusUnitId);
      setSelectedId(initialFocusUnitId);
    }
    fitToViewport(layout);
    setLiveStatus('처음 연결 상태로 되돌렸습니다.');
  };

  const recenterOnNode = useCallback(
    (node: GraphNode) => {
      if (node.isPlaceholder) return;
      if (mode === 'type') {
        if (!typeById.has(node.id)) return;
        setFocusTypeId(node.id);
        setSelectedId(node.id);
        setLiveStatus(`${node.label} 중심으로 세부유형 계통도를 다시 펼쳤습니다.`);
      } else {
        if (!unitMap.has(node.id)) return;
        setFocusUnitId(node.id);
        setSelectedId(node.id);
        setLiveStatus(`${node.label} 중심으로 단원 계통도를 다시 펼쳤습니다.`);
      }
    },
    [mode, typeById, unitMap],
  );

  const nodeButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());

  const handleNodeKeyDown = (
    e: ReactKeyboardEvent<HTMLButtonElement>,
    node: LayoutNode,
  ) => {
    if (
      e.key === 'ArrowRight' ||
      e.key === 'ArrowLeft' ||
      e.key === 'ArrowUp' ||
      e.key === 'ArrowDown'
    ) {
      const nextId = findNextNodeInDirection(layout.nodes, node.id, e.key);
      if (nextId) {
        e.preventDefault();
        setSelectedId(nextId);
        nodeButtonRefs.current.get(nextId)?.focus({ preventScroll: true });
      }
    }
  };

  // Resolve matching CurriculumUnit for selected node (works in both unit & type mode)
  const selectedMatchingUnit = useMemo<CurriculumUnit | null>(() => {
    if (!selectedNode) return null;
    if (selectedNode.unitRef) return selectedNode.unitRef;
    for (const sid of selectedNode.standardIds) {
      const hits = stdToUnits.get(sid);
      if (hits && hits.length > 0) return hits[0];
    }
    return null;
  }, [selectedNode, stdToUnits]);

  // Build Inspector "연결 이유와 적용 조건" entries for selectedNode
  const inspectorLinks = useMemo<InspectorLinkEntry[]>(() => {
    if (!selectedNode) return [];
    const entries: InspectorLinkEntry[] = [];
    const seenPairs = new Set<string>();

    if (mode === 'unit' && selectedNode.unitRef) {
      const unit = selectedNode.unitRef;
      const unitStdSet = new Set(unit.standardIds);

      // 1. Official core.standardLinks connected to this unit's standards
      for (const sl of core.standardLinks) {
        const isOut = unitStdSet.has(sl.from);
        const isIn = unitStdSet.has(sl.to);
        if (!isOut && !isIn) continue;

        const fromUnits = stdToUnits.get(sl.from) || [];
        const toUnits = stdToUnits.get(sl.to) || [];
        const otherUnit = isOut
          ? toUnits.find((u) => u.id !== unit.id) || toUnits[0]
          : fromUnits.find((u) => u.id !== unit.id) || fromUnits[0];

        const fromLabel = fromUnits[0]
          ? `${fromUnits[0].name} (${sl.from})`
          : sl.from;
        const toLabel = toUnits[0] ? `${toUnits[0].name} (${sl.to})` : sl.to;

        if (otherUnit) {
          seenPairs.add(isOut ? `${unit.id}=>${otherUnit.id}` : `${otherUnit.id}=>${unit.id}`);
        }

        entries.push({
          id: `sl:${sl.from}:${sl.to}:${sl.type}`,
          direction: isIn ? 'in' : 'out',
          fromLabel,
          toLabel,
          badgeLabel: STANDARD_LINK_TYPE_LABELS[sl.type] || sl.type || '개념 연결',
          badgeVariant: isIn ? 'blue' : 'green',
          rationale: sl.rationale,
          condition: sl.condition,
          targetNodeId: otherUnit?.id,
          targetUnit: otherUnit,
        });
      }

      // 2. Direct unit prereq/succ graph links not already covered above
      for (const pid of unit.prereqUnitIds) {
        const pairKey = `${pid}=>${unit.id}`;
        if (seenPairs.has(pairKey)) continue;
        const parentUnit = unitMap.get(pid);
        if (!parentUnit) continue;
        seenPairs.add(pairKey);
        entries.push({
          id: `unit-in:${pid}`,
          direction: 'in',
          fromLabel: `${parentUnit.gradeLabel} · ${parentUnit.name}`,
          toLabel: unit.name,
          badgeLabel: '선행 단원',
          badgeVariant: 'blue',
          rationale: `${parentUnit.gradeLabel}에서 다룬 '${parentUnit.name}' 개념을 토대로 현재 단원의 학습으로 이어집니다.`,
          condition: parentUnit.rootQuestion
            ? `확인 질문: ${parentUnit.rootQuestion}`
            : '',
          targetNodeId: parentUnit.id,
          targetUnit: parentUnit,
        });
      }

      for (const sid of succMap[unit.id] || []) {
        const pairKey = `${unit.id}=>${sid}`;
        if (seenPairs.has(pairKey)) continue;
        const childUnit = unitMap.get(sid);
        if (!childUnit) continue;
        seenPairs.add(pairKey);
        entries.push({
          id: `unit-out:${sid}`,
          direction: 'out',
          fromLabel: unit.name,
          toLabel: `${childUnit.gradeLabel} · ${childUnit.name}`,
          badgeLabel: '후속 단원',
          badgeVariant: 'green',
          rationale: `현재 단원의 개념이 ${childUnit.gradeLabel} '${childUnit.name}' 단원의 직접적인 출발점으로 확장됩니다.`,
          condition: childUnit.rootQuestion
            ? `확장 확인: ${childUnit.rootQuestion}`
            : '',
          targetNodeId: childUnit.id,
          targetUnit: childUnit,
        });
      }
    } else if (mode === 'type' && selectedNode.typeRef) {
      const item = selectedNode.typeRef;
      item.prereqs.forEach((link, idx) => {
        const target = typeById.get(link.targetId);
        entries.push({
          id: `type-in:${link.targetId}:${idx}`,
          direction: 'in',
          fromLabel: target
            ? `${target.gradeLabel} · ${target.label}`
            : link.targetId,
          toLabel: item.label,
          badgeLabel: link.grade === 'direct' ? '직접 선행' : '배경 지식',
          badgeVariant: link.grade === 'direct' ? 'blue' : 'neutral',
          rationale: link.reason || '풀이 과정에서 선수 개념으로 활용됩니다.',
          condition: link.condition || '',
          targetNodeId: target?.id,
        });
      });

      item.succs.forEach((link, idx) => {
        const target = typeById.get(link.targetId);
        entries.push({
          id: `type-out:${link.targetId}:${idx}`,
          direction: 'out',
          fromLabel: item.label,
          toLabel: target
            ? `${target.gradeLabel} · ${target.label}`
            : link.targetId,
          badgeLabel: link.grade === 'direct' ? '직접 후속' : '배경 확장',
          badgeVariant: link.grade === 'direct' ? 'green' : 'neutral',
          rationale: link.reason || '후속 문제 유형으로 확장됩니다.',
          condition: link.condition || '',
          targetNodeId: target?.id,
        });
      });

      // Also include any matching standardLinks for this type's standards
      const typeStdSet = new Set(item.standardIds);
      for (const sl of core.standardLinks) {
        const isOut = typeStdSet.has(sl.from);
        const isIn = typeStdSet.has(sl.to);
        if (!isOut && !isIn) continue;
        entries.push({
          id: `type-sl:${sl.from}:${sl.to}`,
          direction: isIn ? 'in' : 'out',
          fromLabel: sl.from,
          toLabel: sl.to,
          badgeLabel: STANDARD_LINK_TYPE_LABELS[sl.type] || '성취기준 연결',
          badgeVariant: 'info',
          rationale: sl.rationale,
          condition: sl.condition,
        });
      }
    }

    return entries;
  }, [selectedNode, mode, core.standardLinks, stdToUnits, unitMap, succMap, typeById]);

  const focusTitle = graphData.focusNode?.label || '단원 미선택';
  const focusCode = graphData.focusNode?.code || '-';

  // Shared inline styles grounded in tokens.css vars so modal renders cleanly with or without extra CSS
  const backdropStyle: CSSProperties = {
    position: 'fixed',
    inset: 0,
    zIndex: 110,
    background: 'rgba(20, 25, 35, 0.58)',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: isPhone ? 0 : 16,
  };

  const dialogStyle: CSSProperties = {
    width: isPhone ? '100vw' : 'min(1560px, calc(100vw - 32px))',
    height: isPhone ? '100dvh' : 'min(960px, calc(100dvh - 32px))',
    background: 'var(--surface, #ffffff)',
    color: 'var(--ink, #141923)',
    borderRadius: isPhone ? 0 : 'var(--radius-xl, 16px)',
    border: isPhone ? 'none' : '1px solid var(--line, #d4dbe4)',
    boxShadow: isPhone ? 'none' : 'var(--shadow-overlay, 0 18px 48px rgba(20, 25, 35, 0.18))',
    display: 'flex',
    flexDirection: 'column',
    overflow: 'hidden',
    fontFamily: 'var(--font-sans)',
  };

  const headerStyle: CSSProperties = {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    padding: isPhone
      ? 'calc(10px + env(safe-area-inset-top)) max(12px, env(safe-area-inset-right)) 10px max(16px, env(safe-area-inset-left))'
      : '14px 18px 14px 24px',
    borderBottom: '1px solid var(--hairline, #e4e9f0)',
    background: 'var(--surface, #ffffff)',
    flexShrink: 0,
  };

  const toolbarStyle: CSSProperties = {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: '8px 12px',
    padding: isMobile ? '8px 12px' : '10px 20px',
    borderBottom: '1px solid var(--hairline, #e4e9f0)',
    background: 'var(--surface, #ffffff)',
    flexShrink: 0,
  };

  const legendStyle: CSSProperties = {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: '8px 16px',
    padding: isMobile ? '8px 12px' : '8px 20px',
    borderBottom: '1px solid var(--hairline, #e4e9f0)',
    background: 'var(--surface-subtle, #f6f8fb)',
    fontSize: 13,
    color: 'var(--muted, #3f495b)',
    flexShrink: 0,
  };

  const workspaceStyle: CSSProperties = isMobile
    ? {
        display: 'flex',
        flexDirection: 'column',
        flex: 1,
        minHeight: 0,
        overflow: 'hidden',
      }
    : {
        display: 'grid',
        gridTemplateColumns: 'minmax(0, 1fr) 368px',
        flex: 1,
        minHeight: 0,
        overflow: 'hidden',
      };

  const canvasWrapStyle: CSSProperties = {
    position: 'relative',
    flex: isMobile ? '1 1 54%' : '1 1 auto',
    minWidth: 0,
    minHeight: isMobile ? 240 : 0,
    overflow: 'hidden',
    background: 'var(--surface-subtle, #f6f8fb)',
    cursor: isPanning ? 'grabbing' : 'grab',
    touchAction: 'none',
    userSelect: 'none',
    WebkitUserSelect: 'none',
  };

  const inspectorStyle: CSSProperties = {
    display: 'flex',
    flexDirection: 'column',
    gap: 14,
    padding: isMobile ? '16px 16px calc(18px + env(safe-area-inset-bottom))' : '20px 22px 24px',
    background: 'var(--surface, #ffffff)',
    borderLeft: isMobile ? 'none' : '1px solid var(--hairline, #e4e9f0)',
    borderTop: isMobile ? '1px solid var(--line, #d4dbe4)' : 'none',
    overflowY: 'auto',
    overscrollBehavior: 'contain',
    minWidth: 0,
    maxHeight: isMobile ? '46dvh' : 'none',
    flexShrink: isMobile ? 0 : undefined,
  };

  const touchBtnStyle: CSSProperties = { minHeight: 44, minWidth: 44 };

  const modalNode = (
    <div
      className="baeum-graph-backdrop"
      role="presentation"
      style={backdropStyle}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="baeum-graph-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="baeum-graph-modal-title"
        data-mode={mode}
        data-mobile={isMobile ? 'true' : 'false'}
        style={dialogStyle}
      >
        {/* Header */}
        <header className="baeum-graph-header" style={headerStyle}>
          <div style={{ minWidth: 0, flex: 1 }}>
            <div
              className="baeum-graph-subtitle"
              style={{
                fontSize: 12.5,
                fontWeight: 700,
                color: 'var(--accent, #1d56b8)',
                lineHeight: 1.35,
              }}
            >
              배움의 연결을 한눈에
            </div>
            <h2
              id="baeum-graph-modal-title"
              className="baeum-graph-title"
              style={{
                margin: '2px 0 0',
                fontSize: isMobile ? 16 : 19,
                fontWeight: 800,
                letterSpacing: '-0.02em',
                color: 'var(--ink, #141923)',
                lineHeight: 1.3,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: isMobile ? 'normal' : 'nowrap',
              }}
            >
              {focusTitle} · {focusCode} · 계통도
            </h2>
          </div>

          <Button
            ref={closeBtnRef}
            className="baeum-graph-close-btn"
            label="닫기"
            variant="secondary"
            size="lg"
            icon={<X size={16} aria-hidden="true" />}
            onClick={onClose}
            style={{ minWidth: 44, minHeight: 44, flexShrink: 0 }}
          />
        </header>

        {/* Toolbar */}
        <div className="baeum-graph-toolbar" style={toolbarStyle}>
          <div
            className="baeum-graph-toolbar-left"
            style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}
          >
            <SegmentedControl
              label="연결 범위 선택"
              size="lg"
              value={linkFilter}
              onChange={(val) => handleLinkFilterChange(val === 'all' ? 'all' : 'direct')}
            >
              <SegmentedControlItem value="direct" label="직접 연결" />
              <SegmentedControlItem value="all" label="전체 연결" />
            </SegmentedControl>

            {hasTypeMode && (
              <SegmentedControl
                label="계통도 기준 전환"
                size="lg"
                value={mode}
                onChange={(val) => handleModeChange(val === 'type' ? 'type' : 'unit')}
              >
                <SegmentedControlItem value="unit" label="단원 계통도" />
                <SegmentedControlItem value="type" label="세부유형 계통도" />
              </SegmentedControl>
            )}
          </div>

          <div
            className="baeum-graph-toolbar-right"
            style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}
          >
            {/* Zoom controls */}
            <div
              className="baeum-graph-zoom-group"
              role="group"
              aria-label="화면 확대 및 이동 제어"
              style={{ display: 'inline-flex', alignItems: 'center', flexWrap: 'wrap', gap: 4 }}
            >
              <Button
                label="축소"
                variant="secondary"
                size="lg"
                isDisabled={scale <= MIN_SCALE + 0.005}
                onClick={() => zoomAtCenter(scale - ZOOM_STEP)}
                style={touchBtnStyle}
              >
                -
              </Button>
              <span
                className="baeum-graph-zoom-readout"
                aria-live="off"
                style={{
                  minWidth: 52,
                  textAlign: 'center',
                  fontSize: 13.5,
                  fontWeight: 750,
                  color: 'var(--ink, #141923)',
                  fontVariantNumeric: 'tabular-nums',
                }}
              >
                {Math.round(scale * 100)}%
              </span>
              <Button
                label="확대"
                variant="secondary"
                size="lg"
                isDisabled={scale >= MAX_SCALE - 0.005}
                onClick={() => zoomAtCenter(scale + ZOOM_STEP)}
                style={touchBtnStyle}
              >
                +
              </Button>
              <Button
                label="100%"
                variant="ghost"
                size="lg"
                onClick={() => zoomAtCenter(1)}
                style={touchBtnStyle}
              />
              <Button
                label="화면 맞춤"
                variant="secondary"
                size="lg"
                icon={<Maximize2 size={15} aria-hidden="true" />}
                onClick={() => fitToViewport(layout)}
                style={touchBtnStyle}
              />
              <Button
                label="목표로 이동"
                variant="secondary"
                size="lg"
                icon={<Crosshair size={15} aria-hidden="true" />}
                onClick={() => {
                  if (activeFocusId) {
                    setSelectedId(activeFocusId);
                    centerOnNode(activeFocusId);
                  }
                }}
                style={touchBtnStyle}
              />
            </div>

            {/* Depth controls */}
            <div
              className="baeum-graph-depth-group"
              role="group"
              aria-label="연결 깊이 제어"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: 4,
                paddingLeft: isMobile ? 0 : 6,
                borderLeft: isMobile ? 'none' : '1px solid var(--hairline, #e4e9f0)',
              }}
            >
              <Button
                label="연결 펼치기"
                variant="secondary"
                size="lg"
                icon={<Expand size={15} aria-hidden="true" />}
                isDisabled={depth >= MAX_DEPTH}
                onClick={handleExpandDepth}
                style={touchBtnStyle}
              />
              <Button
                label="확장 접기"
                variant="secondary"
                size="lg"
                icon={<Minimize2 size={15} aria-hidden="true" />}
                isDisabled={depth <= MIN_DEPTH}
                onClick={handleCollapseDepth}
                style={touchBtnStyle}
              />
              <Button
                label="처음 연결"
                variant="ghost"
                size="lg"
                icon={<RotateCcw size={15} aria-hidden="true" />}
                onClick={handleResetView}
                style={touchBtnStyle}
              />
            </div>
          </div>
        </div>

        {/* Legend strip */}
        <div className="baeum-graph-legend" style={legendStyle}>
          <div
            className="baeum-graph-legend-items"
            style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '6px 14px' }}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 700, color: 'var(--ink, #141923)' }}>
              <span
                aria-hidden="true"
                style={{
                  width: 10,
                  height: 10,
                  borderRadius: '50%',
                  background: COLOR_PREREQ,
                  display: 'inline-block',
                }}
              />
              선행 후보
            </span>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 700, color: 'var(--ink, #141923)' }}>
              <span
                aria-hidden="true"
                style={{
                  width: 10,
                  height: 10,
                  borderRadius: '50%',
                  background: COLOR_TARGET_BG,
                  display: 'inline-block',
                }}
              />
              목표 개념
            </span>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 700, color: 'var(--ink, #141923)' }}>
              <span
                aria-hidden="true"
                style={{
                  width: 10,
                  height: 10,
                  borderRadius: '50%',
                  background: COLOR_SUCC,
                  display: 'inline-block',
                }}
              />
              후속 연결
            </span>
            <span className="baeum-graph-legend-dir" style={{ color: 'var(--muted, #3f495b)' }}>
              왼쪽에서 오른쪽으로 · 선행 · 기준 · 후속
            </span>
          </div>

          <div
            className="baeum-graph-legend-stats"
            style={{
              fontWeight: 700,
              color: 'var(--ink, #141923)',
              fontVariantNumeric: 'tabular-nums',
            }}
          >
            전체 연결 {graphData.edges.length}개 · 노드 {layout.nodes.length}개
          </div>
        </div>

        {/* Workspace: Interactive Pan & Zoom Canvas + Right-side Inspector */}
        <div className="baeum-graph-workspace" style={workspaceStyle}>
          {/* Pan & Zoom Viewport */}
          <div
            ref={viewportRef}
            className="baeum-graph-canvas-wrap"
            data-panning={isPanning ? 'true' : 'false'}
            aria-label="배움잇다 계통도 인터랙티브 캔버스"
            style={canvasWrapStyle}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
          >
            {layout.nodes.length === 0 ? (
              <div
                className="baeum-graph-empty"
                style={{
                  display: 'grid',
                  placeItems: 'center',
                  height: '100%',
                  padding: 32,
                  color: 'var(--muted, #3f495b)',
                  fontSize: 15,
                  textAlign: 'center',
                }}
              >
                표시할 계통도 개념이 없습니다. 단원 또는 세부유형을 먼저 선택해 주세요.
              </div>
            ) : (
              <div
                className="baeum-graph-transform-layer"
                style={{
                  position: 'absolute',
                  left: 0,
                  top: 0,
                  width: layout.width,
                  height: layout.height,
                  transform: `translate(${pan.x}px, ${pan.y}px) scale(${scale})`,
                  transformOrigin: '0 0',
                }}
              >
                {/* Column headings */}
                {layout.columns.map((col) => {
                  const colColor =
                    col.role === 'target'
                      ? COLOR_TARGET_BG
                      : col.role === 'prereq'
                        ? COLOR_PREREQ
                        : COLOR_SUCC;
                  const colBg =
                    col.role === 'target'
                      ? '#e5ebf4'
                      : col.role === 'prereq'
                        ? 'var(--soft, #edf3fc)'
                        : 'var(--ok-bg, #e8f5ee)';
                  return (
                    <div
                      key={col.layer}
                      className={`baeum-graph-col-head is-${col.role}`}
                      style={{
                        position: 'absolute',
                        left: col.x,
                        top: 18,
                        width: col.width,
                        textAlign: 'center',
                        pointerEvents: 'none',
                      }}
                    >
                      <span
                        style={{
                          display: 'inline-block',
                          padding: '4px 12px',
                          borderRadius: 999,
                          background: colBg,
                          color: colColor,
                          fontSize: 12.5,
                          fontWeight: 800,
                          letterSpacing: '-0.01em',
                        }}
                      >
                        {col.label}
                      </span>
                    </div>
                  );
                })}

                {/* Smooth SVG Cubic Bezier Edges + Arrowheads */}
                <svg
                  className="baeum-graph-edges-svg"
                  width={layout.width}
                  height={layout.height}
                  aria-hidden="true"
                  style={{
                    position: 'absolute',
                    inset: 0,
                    overflow: 'visible',
                    pointerEvents: 'none',
                    zIndex: 0,
                  }}
                >
                  <defs>
                    <marker
                      id="baeum-arrow-idle"
                      viewBox="0 0 10 10"
                      refX="8.5"
                      refY="5"
                      markerWidth="6"
                      markerHeight="6"
                      orient="auto"
                    >
                      <path d="M 0 1.2 L 9 5 L 0 8.8 z" fill={COLOR_EDGE_IDLE} />
                    </marker>
                    <marker
                      id="baeum-arrow-chain"
                      viewBox="0 0 10 10"
                      refX="8.5"
                      refY="5"
                      markerWidth="6"
                      markerHeight="6"
                      orient="auto"
                    >
                      <path d="M 0 1.2 L 9 5 L 0 8.8 z" fill={COLOR_EDGE_CHAIN} />
                    </marker>
                    <marker
                      id="baeum-arrow-in"
                      viewBox="0 0 10 10"
                      refX="8.5"
                      refY="5"
                      markerWidth="6.5"
                      markerHeight="6.5"
                      orient="auto"
                    >
                      <path d="M 0 1.2 L 9 5 L 0 8.8 z" fill={COLOR_PREREQ} />
                    </marker>
                    <marker
                      id="baeum-arrow-out"
                      viewBox="0 0 10 10"
                      refX="8.5"
                      refY="5"
                      markerWidth="6.5"
                      markerHeight="6.5"
                      orient="auto"
                    >
                      <path d="M 0 1.2 L 9 5 L 0 8.8 z" fill={COLOR_SUCC} />
                    </marker>
                  </defs>

                  {routedEdges.map(({ edge, d }) => {
                    const isDirectIn = edge.to === resolvedSelectedId;
                    const isDirectOut = edge.from === resolvedSelectedId;
                    const onUpstreamChain =
                      reachability.before.has(edge.from) &&
                      (reachability.before.has(edge.to) || edge.to === resolvedSelectedId);
                    const onDownstreamChain =
                      (edge.from === resolvedSelectedId || reachability.after.has(edge.from)) &&
                      reachability.after.has(edge.to);
                    const onChain = onUpstreamChain || onDownstreamChain;

                    const stroke = isDirectIn
                      ? COLOR_PREREQ
                      : isDirectOut
                        ? COLOR_SUCC
                        : onChain
                          ? COLOR_EDGE_CHAIN
                          : COLOR_EDGE_IDLE;
                    const strokeWidth = isDirectIn || isDirectOut ? 2.5 : onChain ? 2 : 1.5;
                    const opacity = isDirectIn || isDirectOut ? 1 : onChain ? 0.85 : 0.3;
                    const markerEnd = isDirectIn
                      ? 'url(#baeum-arrow-in)'
                      : isDirectOut
                        ? 'url(#baeum-arrow-out)'
                        : onChain
                          ? 'url(#baeum-arrow-chain)'
                          : 'url(#baeum-arrow-idle)';
                    const dashArray = edge.kind === 'background' ? '6 5' : undefined;

                    return (
                      <path
                        key={edge.id}
                        className={`baeum-graph-edge ${isDirectIn || isDirectOut ? 'is-direct' : onChain ? 'is-chain' : 'is-dim'}`}
                        d={d}
                        fill="none"
                        stroke={stroke}
                        strokeWidth={strokeWidth}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeDasharray={dashArray}
                        opacity={opacity}
                        markerEnd={markerEnd}
                      />
                    );
                  })}
                </svg>

                {/* Clickable Node Cards */}
                {layout.nodes.map((node) => {
                  const isSelected = node.id === resolvedSelectedId;
                  const isFocus = node.role === 'target';
                  const isConnected =
                    isSelected ||
                    reachability.before.has(node.id) ||
                    reachability.after.has(node.id);

                  const cardBg = isFocus
                    ? COLOR_TARGET_BG
                    : node.role === 'succ'
                      ? '#f3faf6'
                      : 'var(--surface, #ffffff)';
                  const borderColor = isFocus
                    ? COLOR_TARGET_BG
                    : node.role === 'prereq'
                      ? isSelected
                        ? COLOR_PREREQ
                        : '#8eb1e6'
                      : isSelected
                        ? COLOR_SUCC
                        : '#88c4a4';
                  const titleColor = isFocus ? '#ffffff' : 'var(--ink, #141923)';
                  const gradeColor = isFocus
                    ? '#cfe0ff'
                    : node.role === 'prereq'
                      ? COLOR_PREREQ
                      : COLOR_SUCC;
                  const metaColor = isFocus ? '#dce7fa' : 'var(--muted, #3f495b)';

                  const cardStyle: CSSProperties = {
                    position: 'absolute',
                    left: node.x,
                    top: node.y,
                    width: node.width,
                    height: node.height,
                    display: 'flex',
                    flexDirection: 'column',
                    justifyContent: 'space-between',
                    alignItems: 'flex-start',
                    padding: '11px 14px',
                    borderRadius: 'var(--radius-lg, 12px)',
                    border: `${isSelected ? 2.5 : 1.5}px solid ${borderColor}`,
                    background: cardBg,
                    color: titleColor,
                    textAlign: 'left',
                    font: 'inherit',
                    cursor: 'pointer',
                    zIndex: isSelected ? 3 : isFocus ? 2 : 1,
                    opacity: isConnected ? 1 : 0.52,
                    boxShadow: isSelected
                      ? '0 0 0 3px rgba(29, 86, 184, 0.28), 0 8px 20px rgba(20, 25, 35, 0.14)'
                      : isFocus
                        ? '0 6px 18px rgba(20, 36, 62, 0.24)'
                        : '0 2px 8px rgba(20, 25, 35, 0.06)',
                    overflow: 'hidden',
                  };

                  return (
                    <button
                      key={node.id}
                      ref={(el) => {
                        if (el) nodeButtonRefs.current.set(node.id, el);
                        else nodeButtonRefs.current.delete(node.id);
                      }}
                      type="button"
                      className={`baeum-graph-node is-${node.role} ${isSelected ? 'is-selected' : ''}`}
                      data-node-id={node.id}
                      data-role={node.role}
                      data-selected={isSelected ? 'true' : 'false'}
                      aria-pressed={isSelected}
                      aria-label={`${node.label} · ${node.gradeLabel} · ${ROLE_LABELS[node.role]}`}
                      style={cardStyle}
                      onClick={() => {
                        if (suppressClickRef.current) return;
                        setSelectedId(node.id);
                        setLiveStatus(`${node.label} 개념을 선택했습니다.`);
                      }}
                      onDoubleClick={() => {
                        if (suppressClickRef.current) return;
                        recenterOnNode(node);
                      }}
                      onKeyDown={(e) => handleNodeKeyDown(e, node)}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          width: '100%',
                          gap: 6,
                        }}
                      >
                        <span
                          className="baeum-graph-node-grade"
                          style={{
                            fontSize: 12,
                            fontWeight: 750,
                            color: gradeColor,
                            whiteSpace: 'nowrap',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                          }}
                        >
                          {node.gradeLabel}
                        </span>
                        <span
                          className="baeum-graph-node-role"
                          style={{
                            fontSize: 11,
                            fontWeight: 700,
                            color: metaColor,
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {ROLE_LABELS[node.role]}
                        </span>
                      </div>

                      <div
                        className="baeum-graph-node-title"
                        style={{
                          fontSize: 14.5,
                          fontWeight: 800,
                          lineHeight: 1.32,
                          color: titleColor,
                          display: '-webkit-box',
                          WebkitLineClamp: 2,
                          WebkitBoxOrient: 'vertical',
                          overflow: 'hidden',
                          width: '100%',
                          wordBreak: 'keep-all',
                        }}
                      >
                        {node.label}
                      </div>

                      <div
                        className="baeum-graph-node-meta"
                        style={{
                          fontSize: 11.5,
                          fontWeight: 600,
                          color: metaColor,
                          whiteSpace: 'nowrap',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          width: '100%',
                        }}
                      >
                        {node.domain ? `${node.domain} · ${node.code}` : node.code}
                      </div>
                    </button>
                  );
                })}
              </div>
            )}

            {/* Subtle canvas usage helper */}
            <div
              className="baeum-graph-canvas-hint"
              aria-hidden="true"
              style={{
                position: 'absolute',
                left: 12,
                bottom: 10,
                padding: '5px 10px',
                borderRadius: 'var(--radius-sm, 6px)',
                background: 'rgba(255, 255, 255, 0.92)',
                border: '1px solid var(--hairline, #e4e9f0)',
                fontSize: 12,
                fontWeight: 600,
                color: 'var(--muted, #3f495b)',
                pointerEvents: 'none',
              }}
            >
              드래그로 이동 · 휠로 확대/축소 · 더블클릭으로 중심 재설정
            </div>
          </div>

          {/* Right-side Inspector Panel (stacks below on <= 768px) */}
          <aside
            className="baeum-graph-inspector"
            aria-label="선택한 개념 상세 정보"
            style={inspectorStyle}
          >
            {!selectedNode ? (
              <p className="hint" style={{ margin: 0 }}>
                캔버스에서 개념 카드를 선택하면 상세 정보와 연결 근거가 여기에 표시됩니다.
              </p>
            ) : (
              <>
                <div className="baeum-graph-inspector-head" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
                    <Badge
                      label={selectedNode.gradeLabel}
                      variant={
                        selectedNode.role === 'prereq'
                          ? 'blue'
                          : selectedNode.role === 'succ'
                            ? 'green'
                            : 'neutral'
                      }
                    />
                    <Badge
                      label={ROLE_LABELS[selectedNode.role]}
                      variant={
                        selectedNode.role === 'prereq'
                          ? 'info'
                          : selectedNode.role === 'succ'
                            ? 'success'
                            : 'neutral'
                      }
                    />
                    {selectedNode.domain && (
                      <span
                        className="baeum-graph-inspector-domain"
                        style={{ fontSize: 12.5, fontWeight: 650, color: 'var(--muted, #3f495b)' }}
                      >
                        {selectedNode.domain}
                      </span>
                    )}
                  </div>

                  <h3
                    className="baeum-graph-inspector-title"
                    style={{
                      margin: '2px 0 0',
                      fontSize: 18,
                      fontWeight: 800,
                      lineHeight: 1.35,
                      letterSpacing: '-0.02em',
                      color: 'var(--ink, #141923)',
                    }}
                  >
                    {selectedNode.label}
                  </h3>

                  <div
                    className="baeum-graph-inspector-code"
                    style={{ fontSize: 12.5, color: 'var(--muted, #3f495b)', fontWeight: 600 }}
                  >
                    코드: {selectedNode.code}
                  </div>
                </div>

                {/* Action buttons */}
                <div
                  className="baeum-graph-inspector-actions"
                  style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
                >
                  {onSelectUnit && selectedMatchingUnit && (
                    <Button
                      label="이 단원으로 선택하기"
                      variant="primary"
                      size="lg"
                      width="100%"
                      icon={<Check size={16} aria-hidden="true" />}
                      onClick={() => {
                        onSelectUnit(selectedMatchingUnit);
                        onClose();
                      }}
                      style={{ minHeight: 44 }}
                    />
                  )}

                  {mode === 'type' && onSelectType && !selectedNode.isPlaceholder && (
                    <Button
                      label="이 세부유형 선택하기"
                      variant={onSelectUnit && selectedMatchingUnit ? 'secondary' : 'primary'}
                      size="lg"
                      width="100%"
                      icon={<Check size={16} aria-hidden="true" />}
                      onClick={() => {
                        onSelectType(selectedNode.id);
                        onClose();
                      }}
                      style={{ minHeight: 44 }}
                    />
                  )}

                  <Button
                    label={
                      selectedNode.id === activeFocusId
                        ? '이 개념 중심으로 보기'
                        : '이 개념을 중심으로 펼치기'
                    }
                    variant="secondary"
                    size="lg"
                    width="100%"
                    icon={<GitBranch size={15} aria-hidden="true" />}
                    isDisabled={Boolean(selectedNode.isPlaceholder)}
                    onClick={() => {
                      if (selectedNode.id === activeFocusId) {
                        centerOnNode(selectedNode.id);
                      } else {
                        recenterOnNode(selectedNode);
                      }
                    }}
                    style={{ minHeight: 44 }}
                  />
                </div>

                {/* Type core / ops summary when in type mode */}
                {selectedNode.coreText && (
                  <section
                    className="baeum-graph-inspector-section"
                    style={{
                      padding: '12px 14px',
                      borderRadius: 'var(--radius-md, 10px)',
                      background: 'var(--surface-subtle, #f6f8fb)',
                      border: '1px solid var(--hairline, #e4e9f0)',
                    }}
                  >
                    <h4 style={{ margin: '0 0 6px', fontSize: 13, fontWeight: 800, color: 'var(--ink, #141923)' }}>
                      풀이 핵심
                    </h4>
                    <p style={{ margin: 0, fontSize: 13.5, lineHeight: 1.58, color: 'var(--text, #27303f)' }}>
                      {selectedNode.coreText}
                    </p>
                    {selectedNode.ops && selectedNode.ops.length > 0 && (
                      <div style={{ marginTop: 8, fontSize: 12.5, color: 'var(--muted, #3f495b)' }}>
                        수행 요소: {selectedNode.ops.join(' · ')}
                      </div>
                    )}
                  </section>
                )}

                {/* 2022 개정 성취기준 원문 */}
                <section className="baeum-graph-inspector-section">
                  <h4
                    style={{
                      margin: '0 0 8px',
                      fontSize: 13.5,
                      fontWeight: 800,
                      color: 'var(--ink, #141923)',
                    }}
                  >
                    2022 개정 성취기준 원문
                  </h4>
                  {selectedNode.standardIds.length === 0 ? (
                    <p className="hint" style={{ margin: 0 }}>
                      등록된 성취기준 코드가 없습니다.
                    </p>
                  ) : (
                    <ul
                      className="baeum-graph-standards-list"
                      style={{
                        listStyle: 'none',
                        padding: 0,
                        margin: 0,
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 8,
                      }}
                    >
                      {selectedNode.standardIds.map((sid) => {
                        const std = stdMap.get(sid);
                        return (
                          <li
                            key={sid}
                            className="baeum-graph-standard-item"
                            style={{
                              padding: '10px 12px',
                              borderRadius: 'var(--radius-md, 10px)',
                              border: '1px solid var(--hairline, #e4e9f0)',
                              background: 'var(--surface-subtle, #f6f8fb)',
                              fontSize: 13,
                              lineHeight: 1.6,
                              color: 'var(--text, #27303f)',
                            }}
                          >
                            <div
                              style={{
                                fontWeight: 800,
                                color: 'var(--accent, #1d56b8)',
                                marginBottom: 3,
                                fontSize: 12.5,
                              }}
                            >
                              [{sid}] {std?.domain ? `· ${std.domain}` : ''}
                            </div>
                            <div>{std?.text || '교육과정 성취기준 원문을 확인해 주세요.'}</div>
                          </li>
                        );
                      })}
                    </ul>
                  )}

                  {selectedNode.rootQuestion && (
                    <div
                      className="baeum-graph-root-question"
                      style={{
                        marginTop: 10,
                        padding: '10px 12px',
                        borderRadius: 'var(--radius-md, 10px)',
                        border: '1px solid #b7cef1',
                        background: 'var(--soft, #edf3fc)',
                        fontSize: 13,
                        lineHeight: 1.55,
                        color: 'var(--ink, #141923)',
                      }}
                    >
                      <strong style={{ color: 'var(--accent, #1d56b8)' }}>뿌리 개념 확인 질문:</strong>{' '}
                      {selectedNode.rootQuestion}
                    </div>
                  )}
                </section>

                {/* 연결 이유와 적용 조건 */}
                <section className="baeum-graph-inspector-section">
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                      marginBottom: 8,
                    }}
                  >
                    <h4 style={{ margin: 0, fontSize: 13.5, fontWeight: 800, color: 'var(--ink, #141923)' }}>
                      연결 이유와 적용 조건
                    </h4>
                    <Badge label={`${inspectorLinks.length}건`} variant="neutral" />
                  </div>

                  {inspectorLinks.length === 0 ? (
                    <p className="hint" style={{ margin: 0 }}>
                      이 개념에 직접 연결된 상세 근거 항목이 없습니다.
                    </p>
                  ) : (
                    <ul
                      className="baeum-graph-links-list"
                      style={{
                        listStyle: 'none',
                        padding: 0,
                        margin: 0,
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 10,
                      }}
                    >
                      {inspectorLinks.map((entry) => (
                        <li
                          key={entry.id}
                          className={`baeum-graph-link-card is-${entry.direction}`}
                          style={{
                            padding: '11px 12px',
                            borderRadius: 'var(--radius-md, 10px)',
                            border: '1px solid var(--line, #d4dbe4)',
                            background: 'var(--surface, #ffffff)',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: 6,
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
                            <Badge label={entry.badgeLabel} variant={entry.badgeVariant} />
                            <span
                              style={{
                                fontSize: 12.5,
                                fontWeight: 750,
                                color: 'var(--ink, #141923)',
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 4,
                                flexWrap: 'wrap',
                              }}
                            >
                              <span>{entry.fromLabel}</span>
                              <ArrowRight size={13} aria-hidden="true" />
                              <span>{entry.toLabel}</span>
                            </span>
                          </div>

                          <p
                            style={{
                              margin: 0,
                              fontSize: 13,
                              lineHeight: 1.58,
                              color: 'var(--text, #27303f)',
                            }}
                          >
                            {entry.rationale}
                          </p>

                          {entry.condition && (
                            <p
                              style={{
                                margin: 0,
                                fontSize: 12.5,
                                lineHeight: 1.5,
                                color: 'var(--muted, #3f495b)',
                              }}
                            >
                              <strong>적용 조건:</strong> {entry.condition}
                            </p>
                          )}

                          {entry.targetNodeId &&
                            entry.targetNodeId !== selectedNode.id && (
                              <div style={{ marginTop: 2 }}>
                                <Button
                                  label="연결 개념 중심으로 보기"
                                  variant="ghost"
                                  size="md"
                                  onClick={() => {
                                    const targetId = entry.targetNodeId!;
                                    if (layout.nodes.some((n) => n.id === targetId)) {
                                      setSelectedId(targetId);
                                      centerOnNode(targetId);
                                    } else if (mode === 'unit' && unitMap.has(targetId)) {
                                      setFocusUnitId(targetId);
                                      setSelectedId(targetId);
                                    } else if (mode === 'type' && typeById.has(targetId)) {
                                      setFocusTypeId(targetId);
                                      setSelectedId(targetId);
                                    }
                                  }}
                                  style={{ minHeight: 44 }}
                                />
                              </div>
                            )}
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              </>
            )}
          </aside>
        </div>

        {/* Accessible screen reader status region */}
        <div
          role="status"
          aria-live="polite"
          style={{
            position: 'absolute',
            width: 1,
            height: 1,
            padding: 0,
            margin: -1,
            overflow: 'hidden',
            clip: 'rect(0, 0, 0, 0)',
            whiteSpace: 'nowrap',
            border: 0,
          }}
        >
          {liveStatus}
        </div>
      </div>
    </div>
  );

  if (typeof document === 'undefined') return null;
  return createPortal(modalNode, document.body);
}
