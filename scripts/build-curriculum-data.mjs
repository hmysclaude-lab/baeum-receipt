#!/usr/bin/env node
/**
 * Compiles official 2022 curriculum data (435 standards, 19 courses, 509 content elements),
 * H-STEPS elementary/middle units & diagnostic BANK, high school units & 214 prerequisite links,
 * and 배움잇다's 12,969+ verified learning types & 29,448 verified prerequisite links
 * into compact static JSON shards under `public/data/`.
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const PROJECT_ROOT = path.resolve(import.meta.dirname, '..');
const MLB_DATA_DIR = '/Volumes/ssdmacmini 1/han ex/aa/math-learning-bridge/data';
const HSTEPS_SCRIPT = '/Volumes/ssdmacmini 1/han ex/.agy-profiles/hmysclaude/.gemini/antigravity-cli/brain/2dba4cb1-c880-4bef-9b4d-1d05258a613a/scratch/rea-zippy-sprite/extracted/inline-script-3.js';
const OUT_DIR = path.join(PROJECT_ROOT, 'public', 'data');

fs.mkdirSync(OUT_DIR, { recursive: true });

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

// 1. Load official 2022 curriculum from 배움잇다
const analysisCurr = readJson(path.join(MLB_DATA_DIR, 'analysis-curriculum.json'));
const currMap = readJson(path.join(MLB_DATA_DIR, 'curriculum-map.json'));
const highLinks = readJson(path.join(MLB_DATA_DIR, 'high-curriculum-links.json'));

const courses = (analysisCurr.courses || []).map((c) => ({
  id: c.id,
  title: c.title,
  label: c.label,
  schoolLevel: c.school_level,
  gradeBand: c.grade_band,
  category: c.category,
  domains: c.domains || [],
  standardCount: c.standard_count || 0,
}));

const standards = (analysisCurr.standards || []).map((s) => ({
  id: s.id,
  text: s.text,
  courseId: s.course_id,
  course: s.course,
  schoolLevel: s.school_level,
  gradeBand: s.grade_band,
  domain: s.domain,
  contentElementIds: s.content_element_ids || [],
}));

const stdById = new Map(standards.map((s) => [s.id, s]));

const contentElements = (currMap.content_elements || []).map((ce) => ({
  id: ce.id,
  label: ce.label,
  category: ce.category,
  gradeBand: ce.grade_band,
  schoolLevel: ce.school_level,
  domain: ce.domain,
}));

const standardLinks = (highLinks.links || []).map((l) => ({
  from: l.from,
  to: l.to,
  type: l.type || 'supports',
  rationale: l.rationale || '',
  condition: l.condition || '',
}));

// 2. Extract H-STEPS UNITS + BANK cleanly from inline-script-3.js (inert sandbox slice)
function extractHstepsBase() {
  if (!fs.existsSync(HSTEPS_SCRIPT)) {
    return { UNITS: [], BANK: {} };
  }
  const src = fs.readFileSync(HSTEPS_SCRIPT, 'utf8');
  const startUnits = src.indexOf('const UNITS = [');
  const endBank = src.indexOf('function bq(id,lv)');
  if (startUnits < 0 || endBank < 0) return { UNITS: [], BANK: {} };
  const snippet = src.slice(startUnits, endBank)
    .replace(/^const UNITS =/, 'var UNITS =')
    .replace(/\nconst U =[\s\S]*?\nconst BANK=/, '\nvar BANK=');
  const ctx = { Object };
  vm.runInNewContext(snippet + '\n;({ UNITS, BANK })', ctx);
  return { UNITS: ctx.UNITS || [], BANK: ctx.BANK || {} };
}

const { UNITS: hstepsUnitsRaw, BANK: hstepsBankRaw } = extractHstepsBase();

function formatGradeLabel(g, s) {
  if (g === '12') return '초1~2';
  if (g.startsWith('m')) return `중${g.slice(1)}`;
  return s ? `초${g}-${s}` : `초${g}`;
}
function formatShortGrade(g) {
  if (g === '12') return '초1~2';
  if (g.startsWith('m')) return `중${g.slice(1)}`;
  return `초${g}`;
}

const units = hstepsUnitsRaw.map((u) => {
  const schoolLevel = u.g.startsWith('m') ? 'middle' : 'elementary';
  const firstStd = u.c?.map((cid) => stdById.get(cid)).find(Boolean);
  return {
    id: u.id,
    schoolLevel,
    gradeCode: u.g,
    gradeLabel: formatGradeLabel(u.g, u.s || ''),
    shortGrade: formatShortGrade(u.g),
    semester: u.s || '',
    name: u.n,
    aliases: u.a || [],
    standardIds: u.c || [],
    prereqUnitIds: u.p || [],
    rootQuestion: u.q || '',
    domain: firstStd?.domain || '',
  };
});

// Map standardId -> unitId (for wiring high-school prereqs back to middle/high units!)
const stdToUnitId = new Map();
for (const u of units) {
  for (const sid of u.standardIds) {
    if (!stdToUnitId.has(sid)) stdToUnitId.set(sid, u.id);
  }
}

// 3. Build structured High School units from 2022 official courses × domains
const highCourses = courses.filter((c) => c.schoolLevel === 'high');
const HIGH_SHORT = {
  '10공수1': '고·공수1',
  '10공수2': '고·공수2',
  '12대수': '고·대수',
  '12미적1': '고·미적1',
  '12확통': '고·확통',
  '12미적2': '고·미적2',
  '12기하': '고·기하',
  '12경제': '고·경제',
  '12인공': '고·인공',
  '12직무': '고·직무',
  '12기본1': '고·기본1',
  '12기본2': '고·기본2',
  '12실용': '고·실용',
  '12수문': '고·수문',
  '12수탐': '고·수탐',
};

const highUnits = [];
for (const course of highCourses) {
  const courseStds = standards.filter((s) => s.courseId === course.id);
  const byDomain = new Map();
  for (const s of courseStds) {
    const dom = s.domain || course.title;
    if (!byDomain.has(dom)) byDomain.set(dom, []);
    byDomain.get(dom).push(s);
  }
  let idx = 1;
  for (const [domain, stds] of byDomain.entries()) {
    const uid = `h_${course.id}_${idx++}`;
    const ceLabels = [];
    const ceById = new Map(contentElements.map((c) => [c.id, c.label]));
    for (const st of stds) {
      for (const ceId of st.contentElementIds) {
        const lbl = ceById.get(ceId);
        if (lbl && !ceLabels.includes(lbl)) ceLabels.push(lbl);
      }
    }
    const unit = {
      id: uid,
      schoolLevel: 'high',
      gradeCode: course.id,
      gradeLabel: course.title,
      shortGrade: HIGH_SHORT[course.id] || `고·${course.title.slice(0, 3)}`,
      semester: '',
      name: domain,
      aliases: [course.title, ...ceLabels.slice(0, 6)],
      standardIds: stds.map((s) => s.id),
      prereqUnitIds: [],
      rootQuestion: `${course.title} 「${domain}」에서 핵심 개념(${ceLabels.slice(0, 2).join(', ') || domain})의 뜻을 자신의 말로 설명해 볼까요?`,
      domain,
    };
    highUnits.push(unit);
    for (const st of stds) {
      if (!stdToUnitId.has(st.id)) stdToUnitId.set(st.id, uid);
    }
  }
}

// Wire high-school prerequisite unit IDs from high-curriculum-links.json
for (const hu of highUnits) {
  const prereqSet = new Set();
  for (const sid of hu.standardIds) {
    for (const link of standardLinks) {
      if (link.to === sid) {
        const fromUnit = stdToUnitId.get(link.from);
        if (fromUnit && fromUnit !== hu.id) prereqSet.add(fromUnit);
      }
    }
  }
  hu.prereqUnitIds = Array.from(prereqSet).slice(0, 6);
}

const allUnits = [...units, ...highUnits];

// Convert H-STEPS BANK + add middle/high diagnostic ladders
const bank = {};
for (const [uid, entry] of Object.entries(hstepsBankRaw)) {
  bank[uid] = {
    points: entry.p || [],
    levels: (entry.L || []).map(([level, text, answer]) => ({ level, text, answer })),
  };
}

// Add curated middle-school diagnostic ladders so middle school offline mode is rich too!
const MIDDLE_BANK = {
  m1_prime: {
    points: ['소수와 합성수 구별', '거듭제곱 표기', '소인수분해', '최대공약수·최소공배수 활용'],
    levels: [
      { level: '기초', text: '1은 소수일까요, 합성수일까요? 약수의 개수로 설명해 볼까요?', answer: '둘 다 아님 (약수가 1개뿐)' },
      { level: '확인', text: '36을 소인수분해하고, 소인수를 모두 말해 볼까요?', answer: '2²×3², 소인수 2, 3' },
      { level: '발전', text: '2³×3²과 2²×3×5의 최대공약수와 최소공배수는 어떻게 구할까요?', answer: '최대공약수 2²×3=12, 최소공배수 2³×3²×5=360' },
    ],
  },
  m1_int: {
    points: ['양수와 음수·수직선', '절댓값과 대소 관계', '유리수의 덧셈·뺄셈', '유리수의 곱셈·나눗셈과 역수'],
    levels: [
      { level: '기초', text: '수직선에서 -3과 -5 중 어느 수가 오른쪽에 있고 더 클까요?', answer: '-3이 오른쪽에 있어 더 큼' },
      { level: '확인', text: '(-3)-(-5)를 덧셈으로 바꾸어 계산하고 수직선으로 설명해 볼까요?', answer: '(-3)+(+5)=+2' },
      { level: '발전', text: '(-2/3)÷(4/9)를 곱셈으로 바꿀 때 어느 수를 뒤집어야 할까요?', answer: '나누는 수 4/9를 9/4로 뒤집어 계산 → -3/2' },
    ],
  },
  m1_expr: {
    points: ['문자를 사용한 식 표현', '곱셈·나눗셈 기호 생략', '식의 값 대입', '일차식과 동류항 계산'],
    levels: [
      { level: '기초', text: '한 자루에 a원인 연필 3자루와 500원짜리 지우개 1개의 값은 식으로 어떻게 쓸까요?', answer: '3a+500' },
      { level: '확인', text: '3(x-2)를 괄호를 풀어 전개할 때 -2에도 3을 곱하는 이유는 무엇일까요?', answer: '분배법칙: 3x-6' },
      { level: '발전', text: '2(3x-1)-(4x-5)에서 빼기 괄호를 풀 때 부호가 어떻게 바뀔까요?', answer: '6x-2-4x+5=2x+3' },
    ],
  },
  m1_eq: {
    points: ['등식의 성질', '이항의 원리', '괄호·분수·소수 계수 일차방정식', '실생활 방정식 세우기'],
    levels: [
      { level: '기초', text: '2x+3=11에서 양변에서 3을 빼도 등식이 성립하는 이유는 무엇일까요?', answer: '등식의 양변에서 같은 수를 빼도 등식이 성립' },
      { level: '확인', text: '3x-4=x+6에서 x와 -4를 이항할 때 부호가 왜 바뀔까요?', answer: '양변에 같은 수를 더하거나 빼는 과정의 축약, x=5' },
      { level: '발전', text: '(x-1)/2 = (x+2)/3 을 풀 때 양변에 어떤 수를 곱하면 편할까요?', answer: '분모의 최소공배수 6을 곱함, 3(x-1)=2(x+2) → x=7' },
    ],
  },
  m2_linfunc: {
    points: ['함수의 뜻과 함숫값', '기울기(y증가량/x증가량)', 'x절편과 y절편', '일차함수 그래프 그리기'],
    levels: [
      { level: '기초', text: '일차함수 y=2x+1에서 x가 1만큼 커질 때 y는 얼마만큼 변할까요?', answer: '2만큼 커짐 (기울기 2)' },
      { level: '확인', text: '두 점 (1, 3)과 (3, 7)을 지나는 직선의 기울기는 어떻게 구할까요?', answer: '(7-3)/(3-1)=2' },
      { level: '발전', text: 'y=-2x+4의 그래프에서 x절편과 y절편은 각각 무엇일까요?', answer: 'x절편 2, y절편 4' },
    ],
  },
  m3_factor: {
    points: ['공통인수 묶기', '완전제곱식', '합차 공식', 'x²+(a+b)x+ab 인수분해'],
    levels: [
      { level: '기초', text: '2x²+6x에서 두 항의 공통인수는 무엇일까요?', answer: '2x → 2x(x+3)' },
      { level: '확인', text: 'x²+5x+6을 인수분해할 때 곱해서 6, 더해서 5인 두 수는 무엇일까요?', answer: '2와 3 → (x+2)(x+3)' },
      { level: '발전', text: '4x²-9를 합차 공식으로 인수분해해 볼까요?', answer: '(2x+3)(2x-3)' },
    ],
  },
};
Object.assign(bank, MIDDLE_BANK);

// 4. Build verified learning type shards (12,969+ profiles & 29,448 verified links)
const sfTax = readJson(path.join(MLB_DATA_DIR, 'schoolflat-taxonomy.json'));
const sfProfiles = readJson(path.join(MLB_DATA_DIR, 'schoolflat-type-profiles.json'));
const sfLinks = readJson(path.join(MLB_DATA_DIR, 'schoolflat-type-links.json'));

const nodeById = new Map();
for (const n of sfTax.nodes || []) {
  nodeById.set(n.id, n);
}

// Read classifications to map node_id -> assessed standard IDs
const nodeStandards = new Map();
for (const lvl of ['elementary', 'middle', 'high']) {
  const cfPath = path.join(MLB_DATA_DIR, `schoolflat-classification-${lvl}.json`);
  if (!fs.existsSync(cfPath)) continue;
  const cf = readJson(cfPath);
  for (const dec of cf.decisions || []) {
    const nid = dec?.selector?.node_id;
    if (!nid) continue;
    const sids = (dec.assessed || []).map((a) => a.standard_id).filter(Boolean);
    if (sids.length) nodeStandards.set(nid, sids);
  }
}

// Build prereq & succ adjacency from 29,448 verified links
const prereqsByTarget = new Map();
const succsBySource = new Map();
for (const l of sfLinks.links || []) {
  if (!l.from || !l.to) continue;
  const grade = l.grade === 'background' ? 'background' : 'direct';
  if (!prereqsByTarget.has(l.to)) prereqsByTarget.set(l.to, []);
  prereqsByTarget.get(l.to).push({
    targetId: l.from,
    grade,
    reason: l.reason || '',
    condition: l.condition || '',
  });
  if (!succsBySource.has(l.from)) succsBySource.set(l.from, []);
  succsBySource.get(l.from).push({
    targetId: l.to,
    grade,
    reason: l.reason || '',
    condition: l.condition || '',
  });
}

const profileItems = sfProfiles.items || {};
const shards = { elementary: [], middle: [], high: [] };

function resolveAncestors(node) {
  let unitLabel = '';
  let conceptLabel = '';
  let cur = node;
  let guard = 0;
  let inheritedStandards = nodeStandards.get(node.id) || [];
  while (cur && guard++ < 8) {
    if (cur.kind === 'concept' && !conceptLabel) conceptLabel = cur.label || '';
    if (cur.kind === 'unit') unitLabel = cur.label || '';
    if (!inheritedStandards.length && nodeStandards.has(cur.id)) {
      inheritedStandards = nodeStandards.get(cur.id);
    }
    cur = cur.parent_id ? nodeById.get(cur.parent_id) : null;
  }
  return { unitLabel, conceptLabel, standardIds: inheritedStandards };
}

function makeGradeLabel(node) {
  if (node.school_level === 'elementary') {
    return node.source_grade ? `초${node.source_grade}-${node.source_semester || 1}` : '초등';
  }
  if (node.school_level === 'middle') {
    return node.source_grade ? `중${node.source_grade}-${node.source_semester || 1}` : '중등';
  }
  return node.course_label || node.course_id || '고등';
}

const typeIdSet = new Set([...Object.keys(profileItems), ...prereqsByTarget.keys(), ...succsBySource.keys()]);
let typesTotal = 0;

for (const tid of typeIdSet) {
  const node = nodeById.get(tid);
  if (!node) continue;
  const lvl = node.school_level;
  if (!shards[lvl]) continue;
  const prof = profileItems[tid] || {};
  const { unitLabel, conceptLabel, standardIds } = resolveAncestors(node);
  shards[lvl].push({
    id: tid,
    label: node.label || '',
    schoolLevel: lvl,
    courseId: node.course_id || '',
    gradeLabel: makeGradeLabel(node),
    unitLabel,
    conceptLabel,
    core: prof.core || '',
    ops: (prof.ops || []).slice(0, 4),
    standardIds: standardIds.slice(0, 3),
    prereqs: prereqsByTarget.get(tid) || [],
    succs: succsBySource.get(tid) || [],
  });
  typesTotal += 1;
}

const corePayload = {
  version: '2026.12.09',
  counts: {
    courses: courses.length,
    standards: standards.length,
    contentElements: contentElements.length,
    units: allUnits.length,
    standardLinks: standardLinks.length,
    typesTotal,
    verifiedLinksTotal: (sfLinks.links || []).length,
  },
  courses,
  standards,
  contentElements,
  units: allUnits,
  standardLinks,
  bank,
};

fs.writeFileSync(path.join(OUT_DIR, 'curriculum-core.json'), JSON.stringify(corePayload));
for (const lvl of ['elementary', 'middle', 'high']) {
  const payload = { schoolLevel: lvl, count: shards[lvl].length, items: shards[lvl] };
  fs.writeFileSync(path.join(OUT_DIR, `types-${lvl}.json`), JSON.stringify(payload));
}

console.log('Built curriculum data successfully:');
console.log(JSON.stringify(corePayload.counts, null, 2));
for (const f of fs.readdirSync(OUT_DIR)) {
  const sz = fs.statSync(path.join(OUT_DIR, f)).size;
  console.log(`  ${f}: ${(sz / 1024).toFixed(1)} KB`);
}
