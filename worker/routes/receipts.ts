import type { WorkerEnv } from '../env.ts';
import {
  AuthServiceUnavailableError,
  hasSupabaseConfig,
  sbAdminFetch,
  verifyTeacherAuth,
} from '../auth.ts';
import { limitPublicReceipt, settlePublicReceipt } from '../publicLimits.ts';
import { jsonResponse, readBodyCapped } from '../securityHeaders.ts';
import { gateFigure } from '../../src/lib/figure/gate.ts';
import { readFigurePresentation } from '../../src/lib/figure/presentation.ts';
import { sanitizePublicIllustration } from '../../src/lib/illustration/types.ts';
import type { HStepsStage, ReceiptSnapshot } from '../../src/types/domain.ts';
import { servePublicReceiptIllustration } from './illustrations.ts';
import {
  callRoom,
  saveVariantInCaseRoom,
  handleTeacherLiveRoute,
  legacyVariantNoteId,
  loadOwnedReceipt,
  loadReceiptSiblings,
  publicLiveInfo,
  purgeReceiptInk,
  sanitizeAnswerKey,
} from './live.ts';
import { liveItemsForSnapshot } from '../../src/lib/live/answerKey.ts';
import type { LiveItemKey, ReceiptAnswerKey } from '../../src/lib/live/protocol.ts';
import type { SheetItem, SheetNote } from '../../src/lib/sheet/types.ts';
import { sheetItemFromSnapshot, sheetItemHash, sheetItemsFromSnapshot } from '../../src/lib/sheet/item.ts';
import { atiEnabled } from '../ati/config.ts';
import { atiUnitOf, closeAtiLinkIfUnused, ensureAtiLink, loadAtiSettings } from '../ati/links.ts';
import { loadAtiDashboardLookup, publicAtiInfo } from './ati.ts';

const SHORT_CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const SHORT_CODE_RE = /^(?=.*[2-9])[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{6}$/i;
const LEGACY_TOKEN_RE = /^[a-f0-9]{32}$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COLOR_RE = /^#[0-9a-f]{3,8}$/i;
const VALID_STAGES: ReadonlySet<string> = new Set(['scan', 'express', 'feedback', 'reflect']);
const MAX_RECEIPT_BODY_BYTES = 64_000;

export function normalizeReceiptToken(raw: string): string | null {
  const cleaned = String(raw || '').trim();
  if (SHORT_CODE_RE.test(cleaned)) return cleaned.toUpperCase();
  if (LEGACY_TOKEN_RE.test(cleaned)) return cleaned.toLowerCase();
  return null;
}

export function generateShortReceiptCode(): string {
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const bytes = crypto.getRandomValues(new Uint8Array(6));
    let code = '';
    for (let i = 0; i < 6; i += 1) {
      code += SHORT_CODE_ALPHABET[bytes[i] & 31];
    }
    if (SHORT_CODE_RE.test(code)) return code;
  }
  const bytes = crypto.getRandomValues(new Uint8Array(5));
  let tail = '';
  for (let i = 0; i < 5; i += 1) tail += SHORT_CODE_ALPHABET[bytes[i] & 31];
  return `7${tail}`;
}

export function resolvePublicReceiptOrigin(request: Request, env: WorkerEnv): string {
  const reqOrigin = new URL(request.url).origin;
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(reqOrigin)) {
    return reqOrigin;
  }
  const configured = (env.PUBLIC_RECEIPT_ORIGIN || '').trim().replace(/\/+$/, '');
  if (/^https:\/\/[a-z0-9.-]+$/i.test(configured)) {
    return configured;
  }
  return reqOrigin;
}

export function buildShortReceiptUrl(origin: string, token: string): string {
  const cleanOrigin = origin.replace(/\/+$/, '');
  return SHORT_CODE_RE.test(token) ? `${cleanOrigin}/${token.toUpperCase()}` : `${cleanOrigin}/r/${token}`;
}

function safeStr(v: unknown, max: number): string {
  return typeof v === 'string' ? v.slice(0, max) : '';
}

function safeColor(v: unknown, fallback: string): string {
  return typeof v === 'string' && COLOR_RE.test(v.trim()) ? v.trim() : fallback;
}

/**
 * Explicit allowlist sanitizer for student-facing receipt snapshots.
 * Strips all teacher-only fields (answers, diagnoses, internal observations, rubrics, lookFor, ifStuck).
 */
export function pickStudentSafeSnapshot(raw: unknown, overrideSerialNo?: string): ReceiptSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const stage = typeof r.stage === 'string' && VALID_STAGES.has(r.stage) ? (r.stage as HStepsStage) : null;
  if (!stage) return null;

  const out: ReceiptSnapshot = {
    serialNo: overrideSerialNo || safeStr(r.serialNo, 40) || 'R-000000-001',
    stage,
    issuedAt: safeStr(r.issuedAt, 40),
    studentLabel: safeStr(r.studentLabel, 40),
    unitLabel: safeStr(r.unitLabel, 80),
    title: safeStr(r.title, 80) || '질문 영수증',
    badgeText: safeStr(r.badgeText, 40),
    badgeColor: safeColor(r.badgeColor, '#2674e0'),
    totalCount: Math.max(0, Math.min(50, Math.round(Number(r.totalCount) || 0))),
    totalLabel: safeStr(r.totalLabel, 24) || '항목',
  };

  // The core problem's figure: drawn only from a spec that passes the gate, its layout re-read against it.
  if (r.problemFigure && typeof r.problemFigure === 'object') {
    const gated = gateFigure(r.problemFigure);
    if (gated.ok) {
      out.problemFigure = gated.spec;
      if (r.problemFigurePresentation !== undefined) {
        out.problemFigurePresentation = readFigurePresentation(r.problemFigurePresentation, gated.spec, gated.scene);
      }
    }
  }
  if (!out.problemFigure && typeof r.problemFigureText === 'string' && r.problemFigureText.trim()) {
    out.problemFigureText = r.problemFigureText.slice(0, 1_000);
  }
  const safeProblemIllustration = sanitizePublicIllustration(r.problemIllustration);
  if (safeProblemIllustration) {
    out.problemIllustration = safeProblemIllustration;
  }
  if (typeof r.problemText === 'string' && r.problemText.trim()) {
    out.problemText = r.problemText.slice(0, 3_000);
  }

  if (Array.isArray(r.prereqs)) {
    const prereqs = r.prereqs
      .slice(0, 6)
      .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === 'object'))
      .map((p) => ({
        grade: safeStr(p.grade, 24),
        concept: safeStr(p.concept, 120),
        detail: safeStr(p.detail, 300),
      }))
      .filter((p) => p.concept);
    if (prereqs.length) out.prereqs = prereqs;
  }

  if (r.resultBadge && typeof r.resultBadge === 'object') {
    const rb = r.resultBadge as Record<string, unknown>;
    const label = safeStr(rb.label, 40);
    if (label) {
      out.resultBadge = {
        label,
        color: safeColor(rb.color, '#191f28'),
        bg: safeColor(rb.bg, '#f2f4f6'),
      };
    }
  }

  if (r.lookHere && typeof r.lookHere === 'object') {
    const lh = r.lookHere as Record<string, unknown>;
    const text = safeStr(lh.text, 600);
    if (text) {
      out.lookHere = {
        heading: safeStr(lh.heading, 60),
        text,
        color: safeColor(lh.color, '#191f28'),
        bg: safeColor(lh.bg, '#f8fafc'),
      };
    }
  }

  if (typeof r.reviewUnitLabel === 'string' && r.reviewUnitLabel.trim()) {
    out.reviewUnitLabel = r.reviewUnitLabel.slice(0, 80);
  }

  if (Array.isArray(r.questions)) {
    const qs = r.questions
      .slice(0, 20)
      .filter((q): q is Record<string, unknown> => Boolean(q && typeof q === 'object'))
      .map((q, idx) => {
        const rawId = safeStr(q.id, 40);
        const safeId = /^[a-zA-Z0-9_-]{1,40}$/.test(rawId) ? rawId : `q_${idx + 1}`;
        return {
          id: safeId,
          text: safeStr(q.text, 1_000),
          ...(typeof q.sub === 'string' && q.sub.trim() ? { sub: q.sub.slice(0, 120) } : {}),
        };
      })
      .filter((q) => q.text);
    if (qs.length) out.questions = qs;
  }

  if (Array.isArray(r.strategies)) {
    const strategies = r.strategies
      .slice(0, 5)
      .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object'))
      .map((s) => ({
        name: safeStr(s.name, 60),
        how: safeStr(s.how, 500),
      }))
      .filter((s) => s.name);
    if (strategies.length) out.strategies = strategies;
  }

  if (typeof r.teacherMessage === 'string' && r.teacherMessage.trim()) {
    out.teacherMessage = r.teacherMessage.slice(0, 500);
  }

  if (r.reconstructedItem && typeof r.reconstructedItem === 'object') {
    const ri = r.reconstructedItem as Record<string, unknown>;
    const prompt = safeStr(ri.prompt, 3_000);
    if (prompt) {
      let safeFigure: ReceiptSnapshot['reconstructedItem'] extends infer T
        ? T extends { figure?: infer F }
          ? F
          : never
        : never = null;
      let safePresentation: unknown;
      if (ri.figure && typeof ri.figure === 'object') {
        const gated = gateFigure(ri.figure);
        if (gated.ok) {
          safeFigure = gated.spec;
          if (ri.figurePresentation !== undefined) safePresentation = readFigurePresentation(ri.figurePresentation, gated.spec, gated.scene);
        }
      }
      const rawBox = ri.box && typeof ri.box === 'object' ? (ri.box as Record<string, unknown>) : null;
      const boxKind = rawBox?.kind === 'statements' ? 'statements' : rawBox?.kind === 'conditions' ? 'conditions' : null;
      const boxItems = rawBox && Array.isArray(rawBox.items) ? rawBox.items.map((x) => safeStr(x, 500)).filter(Boolean).slice(0, 5) : [];
      const points = ri.points === 2 || ri.points === 3 || ri.points === 4 ? ri.points : undefined;
      const choices = Array.isArray(ri.choices)
        ? ri.choices
            .slice(0, 8)
            .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
            .map((c, idx) => ({
              id: safeStr(c.id, 12) || String(idx + 1),
              text: safeStr(c.text, 300),
            }))
            .filter((c) => c.text)
        : undefined;

      const safeIllustration = sanitizePublicIllustration(ri.illustration);

      out.reconstructedItem = {
        title: safeStr(ri.title, 120),
        difficultyLabel: safeStr(ri.difficultyLabel, 40),
        ...(typeof ri.originalProblem === 'string' && ri.originalProblem.trim()
          ? { originalProblem: ri.originalProblem.slice(0, 2_000) }
          : {}),
        prompt,
        ...(choices && choices.length ? { choices } : {}),
        ...(typeof ri.hint === 'string' && ri.hint.trim() ? { hint: ri.hint.slice(0, 500) } : {}),
        figure: safeFigure,
        ...(safePresentation !== undefined ? { figurePresentation: safePresentation } : {}),
        ...(typeof ri.figureText === 'string' && ri.figureText.trim()
          ? { figureText: ri.figureText.slice(0, 1_000) }
          : {}),
        ...(safeIllustration ? { illustration: safeIllustration } : {}),
        ...(boxKind && boxItems.length ? { box: { kind: boxKind, items: boxItems } } : {}),
        ...(points ? { points } : {}),
      };
    }
  }

  return out;
}

/**
 * What a receipt prints on its sheets, per pad slot: the snapshot through `pickStudentSafeSnapshot` (the same
 * whitelist as the student's page), then `sheetItemsFromSnapshot`. Nothing the whitelist drops can reach a sheet.
 * Used for the room's copy of the item and for the teacher's workspace answer, so both build it the same way.
 */
export function sheetItemsForReceiptRow(row: { snapshot?: unknown; serial_no?: unknown }): Partial<Record<LiveItemKey, SheetItem>> {
  const safe = pickStudentSafeSnapshot(row.snapshot, typeof row.serial_no === 'string' ? row.serial_no : undefined);
  return safe ? sheetItemsFromSnapshot(safe) : {};
}

// Before printed items identified notes, two different figures could share one prompt-and-choices note.
// Adopt such a note only when the old receipts agree on what it prints. New issues never alter old mappings.
const LEGACY_VARIANT_LIMIT = 16;

type StoredNoteSnapshot = ReceiptSnapshot & { variantSheetHash?: string; variantNoteId?: string };

async function snapshotForCaseNote(
  env: WorkerEnv, storage: DurableObjectStorage, teacherId: string, caseId: string, snapshot: ReceiptSnapshot,
): Promise<StoredNoteSnapshot> {
  const item = sheetItemFromSnapshot(snapshot, 'reconstructed');
  if (!item) return snapshot;
  const variantSheetHash = sheetItemHash(item);
  const scope = `/rest/v1/receipts?teacher_id=eq.${encodeURIComponent(teacherId)}&case_id=eq.${encodeURIComponent(caseId)}&live_scope=eq.case&select=snapshot`;
  async function read(filter: string): Promise<Array<{ snapshot: StoredNoteSnapshot }>> {
    const res = await sbAdminFetch(env, scope + filter);
    if (!res.ok) throw new Error(`case note lookup ${res.status}`);
    const rows = await res.json();
    if (!Array.isArray(rows)) throw new Error('case note lookup: expected rows');
    return rows;
  }

  // Reissues keep their first mapping after a legacy source receipt is removed.
  const [saved] = await read(`&snapshot->>variantSheetHash=eq.${variantSheetHash}&limit=1`);
  if (saved?.snapshot.variantNoteId) {
    return { ...snapshot, variantSheetHash, variantNoteId: saved.snapshot.variantNoteId };
  }

  // Consider the same bounded inventory for every spelling of the incoming item. Concurrent first issues
  // resolve identically even when whitespace or inline-choice formatting differs in the raw prompts.
  const old = await read(`&snapshot->>variantNoteId=is.null&snapshot->reconstructedItem=not.is.null&limit=${LEGACY_VARIANT_LIMIT + 1}`);
  let variantNoteId = variantSheetHash;
  if (old.length <= LEGACY_VARIANT_LIMIT) {
    const eligible = new Set<string>();
    const conflicting = new Set<string>();
    for (const { snapshot: previous } of old) {
      if (!previous.reconstructedItem) continue;
      const oldId = legacyVariantNoteId(previous.reconstructedItem);
      const printed = sheetItemsForReceiptRow({ snapshot: previous }).reconstructed;
      if (printed && sheetItemHash(printed) === variantSheetHash) eligible.add(oldId);
      else conflicting.add(oldId);
    }
    for (const id of conflicting) eligible.delete(id);
    if (eligible.size === 1) {
      const [legacyId] = eligible;
      // During a rolling release, an older Worker can still issue an unmarked receipt. A legacy key
      // already adopted for another printed sheet cannot be adopted a second time.
      const [adopted] = await read(`&snapshot->>variantNoteId=eq.${legacyId}&limit=1`);
      if (!adopted || adopted.snapshot.variantSheetHash === variantSheetHash) {
        const frozen = await storage.get<SheetNote>(`sh:variant:${legacyId}`);
        if (frozen !== undefined && (typeof frozen?.hash !== 'string' || !/^[0-9a-f]{16}$/.test(frozen.hash))) {
          throw new Error('invalid frozen sheet');
        }
        if (!frozen || frozen.hash === variantSheetHash) variantNoteId = legacyId;
      }
    }
  }
  return { ...snapshot, variantNoteId, variantSheetHash };
}

interface ReceiptInsert {
  case_id: string | null;
  teacher_id: string;
  serial_no: string;
  stage: HStepsStage;
  student_label: string;
  unit_label: string;
  snapshot: StoredNoteSnapshot;
  share_enabled: boolean;
  expires_at: string;
  memo_enabled: boolean;
  reveal_answers: boolean;
  answer_key: ReceiptAnswerKey | null;
  live_scope: 'case' | 'receipt' | null;
  ati_enabled?: boolean;
}

async function insertReceipt(env: WorkerEnv, row: ReceiptInsert): Promise<Response> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const res = await sbAdminFetch(env, '/rest/v1/receipts', {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify({ ...row, share_token: generateShortReceiptCode() }),
    });
    if (res.ok) return res;
    if (res.status !== 409) break;
  }
  return jsonResponse({ error: '영수증 발급 저장에 실패했습니다.' }, 500);
}

/** Called inside the case room's issuance queue. The committed receipt row records the decision for the next issue. */
export async function saveCaseVariant(request: Request, env: WorkerEnv, storage: DurableObjectStorage): Promise<Response> {
  const row = await request.json() as ReceiptInsert;
  if (!row.case_id || row.live_scope !== 'case' || !row.snapshot?.reconstructedItem) return new Response('invalid case receipt', { status: 400 });
  try {
    row.snapshot = await snapshotForCaseNote(env, storage, row.teacher_id, row.case_id, row.snapshot);
  } catch {
    return jsonResponse({ error: '기존 풀이 노트를 확인하지 못했습니다. 잠시 후 다시 발급해 주세요.' }, 503);
  }
  return insertReceipt(env, row);
}

/** The room's last reads, per receipt (contract 4.2-3: repeated proposals within 60 s cost no request). */
const SHEET_ITEM_TTL_MS = 60_000;
const SHEET_ITEM_CACHE_MAX = 256;
const sheetItemReads = new Map<string, { at: number; items: Partial<Record<LiveItemKey, SheetItem>> }>();

/**
 * What a receipt prints on the sheet of one pad slot, for the room (worker/live/receiptRoom.ts): the stored
 * snapshot through `pickStudentSafeSnapshot`, then `sheetItemFromSnapshot` (`sheetItemsForReceiptRow`). The last
 * read of each receipt is kept in memory for 60 s; a failed read is not kept.
 * null: the receipt has no such item. Throws when the row cannot be read.
 */
export async function loadSheetItemForReceipt(env: WorkerEnv, receiptId: string, slot: LiveItemKey): Promise<SheetItem | null> {
  const now = Date.now();
  const kept = sheetItemReads.get(receiptId);
  if (kept && now >= kept.at && now - kept.at < SHEET_ITEM_TTL_MS) return kept.items[slot] ?? null;
  if (!hasSupabaseConfig(env)) throw new Error('sheet item: receipt store not configured');
  const res = await sbAdminFetch(env, `/rest/v1/receipts?id=eq.${encodeURIComponent(receiptId)}&select=serial_no,snapshot`);
  if (!res.ok) throw new Error(`sheet item: receipt read ${res.status}`);
  const rows = (await res.json()) as unknown;
  if (!Array.isArray(rows)) throw new Error('sheet item: receipt read gave no list');
  const row = rows[0] as { snapshot?: unknown; serial_no?: unknown } | undefined;
  // A receipt that is gone has nothing to print: that is an answer, not a failed read.
  const items = row && typeof row === 'object' ? sheetItemsForReceiptRow(row) : {};
  sheetItemReads.delete(receiptId);
  sheetItemReads.set(receiptId, { at: now, items });
  while (sheetItemReads.size > SHEET_ITEM_CACHE_MAX) {
    const oldest = sheetItemReads.keys().next().value;
    if (oldest === undefined) break;
    sheetItemReads.delete(oldest);
  }
  return items[slot] ?? null;
}

/** The lookup of a code on a public route. A DB that does not answer says nothing about the code. */
async function lookUpPublicReceipt(env: WorkerEnv, request: Request, token: string, path: string): Promise<Response> {
  const res = await sbAdminFetch(env, path).catch((err: unknown) => {
    settlePublicReceipt(request, token, 'unknown');
    throw err;
  });
  if (!res.ok) settlePublicReceipt(request, token, 'unknown');
  return res;
}

const PUBLIC_RECEIPT_HEADERS = {
  'X-Robots-Tag': 'noindex, nofollow, noarchive',
  'Referrer-Policy': 'no-referrer',
};

export async function handlePublicReceiptRoute(
  request: Request,
  env: WorkerEnv,
  rawToken: string,
): Promise<Response> {
  // GET /api/public/receipts/:token/illustrations/:id — Serve illustration referenced by this active receipt only
  const illMatch = /^([^/]+)\/illustrations\/([^/]+)$/.exec(rawToken);
  if (illMatch) {
    if (request.method !== 'GET') {
      return jsonResponse({ error: '허용되지 않은 메서드입니다.' }, 405, PUBLIC_RECEIPT_HEADERS);
    }
    const token = normalizeReceiptToken(illMatch[1]);
    const illustrationId = illMatch[2];
    if (!token) {
      return jsonResponse({ error: '유효하지 않은 영수증 링크입니다.' }, 400, PUBLIC_RECEIPT_HEADERS);
    }
    if (!hasSupabaseConfig(env)) {
      return jsonResponse({ error: '공유 영수증 서버가 연결되지 않았습니다.' }, 503, PUBLIC_RECEIPT_HEADERS);
    }
    const limited = await limitPublicReceipt(request, 'art', token, PUBLIC_RECEIPT_HEADERS);
    if (limited) return limited;
    const nowIso = encodeURIComponent(new Date().toISOString());
    const res = await lookUpPublicReceipt(
      env,
      request,
      token,
      `/rest/v1/receipts?share_token=eq.${encodeURIComponent(token)}&share_enabled=eq.true&expires_at=gt.${nowIso}&select=id,teacher_id,snapshot`,
    );
    if (!res.ok) {
      return jsonResponse({ error: '영수증을 불러오지 못했습니다.' }, 500, PUBLIC_RECEIPT_HEADERS);
    }
    const rows = (await res.json().catch(() => [])) as Array<{ id: string; teacher_id: string; snapshot: unknown }>;
    const row = rows[0];
    settlePublicReceipt(request, token, row ? 'exists' : 'missing');
    if (!row) {
      return jsonResponse({ error: '만료되었거나 비공개로 전환된 영수증입니다.' }, 404, PUBLIC_RECEIPT_HEADERS);
    }
    return await servePublicReceiptIllustration(env, row.snapshot, illustrationId, row.teacher_id);
  }

  const token = normalizeReceiptToken(rawToken);
  if (!token) {
    return jsonResponse({ error: '유효하지 않은 영수증 링크입니다.' }, 400, PUBLIC_RECEIPT_HEADERS);
  }
  if (!hasSupabaseConfig(env)) {
    return jsonResponse({ error: '공유 영수증 서버가 연결되지 않았습니다.' }, 503, PUBLIC_RECEIPT_HEADERS);
  }

  const nowIso = encodeURIComponent(new Date().toISOString());

  // GET /api/public/receipts/:token — Student read-only snapshot (non-expired & share_enabled only)
  if (request.method === 'GET') {
    const limited = await limitPublicReceipt(request, 'open', token, PUBLIC_RECEIPT_HEADERS);
    if (limited) return limited;
    // The ATIMATH columns exist only after migration 0010, so they are asked for only while the link is on.
    const atiOn = atiEnabled(env);
    const res = await lookUpPublicReceipt(
      env,
      request,
      token,
      `/rest/v1/receipts?share_token=eq.${encodeURIComponent(token)}&share_enabled=eq.true&expires_at=gt.${nowIso}&select=id,case_id,live_scope,serial_no,stage,snapshot,student_checks,expires_at,created_at,memo_enabled,reveal_answers${atiOn ? ',teacher_id,ati_enabled' : ''}`,
    );
    if (!res.ok) return jsonResponse({ error: '영수증을 불러오지 못했습니다.' }, 500, PUBLIC_RECEIPT_HEADERS);
    const rows = (await res.json().catch(() => [])) as Array<{
      id: string;
      serial_no: string;
      stage: string;
      snapshot: Record<string, unknown>;
      student_checks: Record<string, boolean>;
      expires_at: string;
      created_at: string;
      memo_enabled?: boolean;
      reveal_answers?: boolean;
      case_id?: string | null;
      live_scope?: 'receipt' | 'case' | null;
      teacher_id?: string;
      ati_enabled?: boolean;
    }>;
    const row = rows[0];
    settlePublicReceipt(request, token, row ? 'exists' : 'missing');
    if (!row) {
      return jsonResponse({ error: '만료되었거나 비공개로 전환된 영수증입니다.' }, 404, PUBLIC_RECEIPT_HEADERS);
    }
    // Defense-in-depth (M9): allowlist-filter snapshot on READ as well as WRITE
    const safeReadSnapshot = pickStudentSafeSnapshot(row.snapshot, row.serial_no);
    if (!safeReadSnapshot) {
      return jsonResponse({ error: '영수증 데이터가 손상되었습니다.' }, 500, PUBLIC_RECEIPT_HEADERS);
    }
    // Stage tabs: the same student's other shared receipts (best effort — the receipt itself never fails on it).
    const siblings = await loadReceiptSiblings(env, request, row, resolvePublicReceiptOrigin(request, env)).catch(() => undefined);
    // The ati button (best effort too): shown when the teacher issued this receipt for ATIMATH and the link is on.
    const ati =
      atiOn && row.ati_enabled && row.teacher_id
        ? await publicAtiInfo(env, {
            id: row.id,
            teacher_id: row.teacher_id,
            case_id: row.case_id ?? null,
            live_scope: row.live_scope ?? null,
            expires_at: row.expires_at,
            memo_enabled: Boolean(row.memo_enabled),
            reveal_answers: Boolean(row.reveal_answers),
            answer_key: null,
            snapshot: row.snapshot,
            ati_enabled: true,
          }).catch(() => undefined)
        : undefined;
    return jsonResponse(
      {
        serialNo: row.serial_no,
        stage: row.stage,
        snapshot: safeReadSnapshot,
        ...(siblings ? { siblings } : {}),
        ...(ati ? { ati } : {}),
        studentChecks: row.student_checks || {},
        expiresAt: row.expires_at,
        createdAt: row.created_at,
        ...(() => {
          const live = publicLiveInfo(request, token, {
            id: row.id,
            case_id: row.case_id ?? null,
            live_scope: row.live_scope ?? null,
            memo_enabled: Boolean(row.memo_enabled),
            reveal_answers: Boolean(row.reveal_answers),
            snapshot: row.snapshot,
          });
          return live ? { live } : {};
        })(),
      },
      200,
      PUBLIC_RECEIPT_HEADERS,
    );
  }

  // PATCH /api/public/receipts/:token — Student self-check toggle on tablet (validated against checklist IDs + expiry)
  if (request.method === 'PATCH') {
    const limited = await limitPublicReceipt(request, 'check', token, PUBLIC_RECEIPT_HEADERS);
    if (limited) return limited;
    const bodyRes = await readBodyCapped(request, 4_096);
    if (!bodyRes.ok) {
      settlePublicReceipt(request, token, 'unknown');
      return jsonResponse({ error: '요청 본문이 너무 큽니다.' }, 413, PUBLIC_RECEIPT_HEADERS);
    }
    const rawBody = bodyRes.text;
    let body: { checks?: Record<string, unknown> } | null = null;
    try {
      body = JSON.parse(rawBody) as { checks?: Record<string, unknown> };
    } catch {
      body = null;
    }
    if (!body?.checks || typeof body.checks !== 'object' || Array.isArray(body.checks)) {
      settlePublicReceipt(request, token, 'unknown');
      return jsonResponse({ error: '체크 형식이 올바르지 않습니다.' }, 400, PUBLIC_RECEIPT_HEADERS);
    }

    // Load active receipt first to validate allowed checklist question IDs & merge safely
    const existingRes = await lookUpPublicReceipt(
      env,
      request,
      token,
      `/rest/v1/receipts?share_token=eq.${encodeURIComponent(token)}&share_enabled=eq.true&expires_at=gt.${nowIso}&select=id,snapshot,student_checks`,
    );
    if (!existingRes.ok) {
      return jsonResponse({ error: '영수증 확인에 실패했습니다.' }, 500, PUBLIC_RECEIPT_HEADERS);
    }
    const existingRows = (await existingRes.json().catch(() => [])) as Array<{
      id: string;
      snapshot?: { questions?: Array<{ id?: string }> };
      student_checks?: Record<string, boolean>;
    }>;
    const existing = existingRows[0];
    settlePublicReceipt(request, token, existing ? 'exists' : 'missing');
    if (!existing) {
      return jsonResponse({ error: '만료되었거나 비공개로 전환된 영수증입니다.' }, 404, PUBLIC_RECEIPT_HEADERS);
    }

    const allowedIds = new Set<string>(
      Array.isArray(existing.snapshot?.questions)
        ? existing.snapshot!.questions
            .map((q) => (typeof q?.id === 'string' ? q.id : ''))
            .filter((id) => /^[a-zA-Z0-9_-]{1,40}$/.test(id))
        : [],
    );

    const mergedChecks: Record<string, boolean> = {};
    for (const id of allowedIds) {
      if (typeof existing.student_checks?.[id] === 'boolean') {
        mergedChecks[id] = existing.student_checks[id];
      }
    }
    let changedCount = 0;
    for (const [k, v] of Object.entries(body.checks).slice(0, 30)) {
      if (allowedIds.has(k) && typeof v === 'boolean') {
        mergedChecks[k] = v;
        changedCount += 1;
      }
    }
    if (changedCount === 0 && Object.keys(body.checks).length > 0) {
      return jsonResponse({ error: '영수증에 없는 질문 항목입니다.' }, 400, PUBLIC_RECEIPT_HEADERS);
    }

    const patchRes = await sbAdminFetch(
      env,
      `/rest/v1/receipts?share_token=eq.${encodeURIComponent(token)}&share_enabled=eq.true&expires_at=gt.${nowIso}&select=id`,
      {
        method: 'PATCH',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify({ student_checks: mergedChecks }),
      },
    );
    const updated = (await patchRes.json().catch(() => [])) as unknown[];
    if (!patchRes.ok || !updated.length) {
      return jsonResponse({ error: '만료되었거나 비공개로 전환된 영수증입니다.' }, 404, PUBLIC_RECEIPT_HEADERS);
    }
    return jsonResponse({ ok: true, studentChecks: mergedChecks }, 200, PUBLIC_RECEIPT_HEADERS);
  }

  return jsonResponse({ error: '허용되지 않은 메서드입니다.' }, 405, PUBLIC_RECEIPT_HEADERS);
}

const STAGE_PREFIX: Record<HStepsStage, string> = {
  scan: 'S',
  express: 'E',
  feedback: 'P',
  reflect: 'R',
};

export async function handleTeacherReceiptsRoute(
  request: Request,
  env: WorkerEnv,
  subpath: string,
): Promise<Response> {
  let user;
  try {
    user = await verifyTeacherAuth(request, env);
  } catch (err) {
    if (err instanceof AuthServiceUnavailableError) {
      return jsonResponse({ error: err.message }, 503);
    }
    return jsonResponse({ error: '인증 처리 중 오류가 발생했습니다.' }, 500);
  }
  if (!user) return jsonResponse({ error: '로그인이 필요합니다.' }, 401);
  if (!hasSupabaseConfig(env)) return jsonResponse({ error: 'Supabase 미연결 상태입니다.' }, 503);

  // Live solution pads: inbox, tickets, workspace (worker/routes/live.ts)
  const liveRes = await handleTeacherLiveRoute(request, env, user, subpath, {
    // Inbox rows gain 「탐구에서 보기」 addresses when the ATIMATH link is on (a no-op lookup otherwise).
    ...(subpath === '/submissions' ? { atiUrlFor: await loadAtiDashboardLookup(env, user.id) } : {}),
    // The workspace answer names what this receipt prints on each pad's sheet (contract 4.3, 5.2).
    sheetItemsFor: sheetItemsForReceiptRow,
  });
  if (liveRes) return liveRes;

  // POST /api/receipts — Create receipt snapshot + share token (allowlist-sanitized, server serial)
  if (subpath === '' && request.method === 'POST') {
    const bodyRes = await readBodyCapped(request, MAX_RECEIPT_BODY_BYTES);
    if (!bodyRes.ok) {
      return jsonResponse({ error: '영수증 데이터가 너무 큽니다(최대 64KB).' }, 413);
    }
    const rawBody = bodyRes.text;
    let body: {
      caseId?: unknown;
      stage?: unknown;
      studentLabel?: unknown;
      unitLabel?: unknown;
      snapshot?: unknown;
      expireDays?: unknown;
      memoEnabled?: unknown;
      revealAnswers?: unknown;
      answerKey?: unknown;
      atiEnabled?: unknown;
    } | null = null;
    try {
      body = JSON.parse(rawBody);
    } catch {
      body = null;
    }
    if (!body?.snapshot || typeof body.stage !== 'string' || !VALID_STAGES.has(body.stage)) {
      return jsonResponse({ error: '영수증 데이터 또는 단계가 올바르지 않습니다.' }, 400);
    }
    const stage = body.stage as HStepsStage;

    // Verify caseId ownership if supplied
    let verifiedCaseId: string | null = null;
    if (typeof body.caseId === 'string' && body.caseId.trim()) {
      if (!UUID_RE.test(body.caseId.trim())) {
        return jsonResponse({ error: '올바르지 않은 사례 ID 형식입니다.' }, 400);
      }
      const checkCase = await sbAdminFetch(
        env,
        `/rest/v1/cases?id=eq.${encodeURIComponent(body.caseId.trim())}&teacher_id=eq.${encodeURIComponent(user.id)}&select=id`,
      );
      const hit = checkCase.ok ? ((await checkCase.json().catch(() => null)) as Array<{ id: string }> | null) : null;
      // Not "there is no such case": issuing now would make a receipt outside the case, and its notes would not follow.
      if (!Array.isArray(hit)) return jsonResponse({ error: '사례를 확인하지 못해 영수증을 만들지 않았습니다. 잠시 후 다시 발행해 주세요.' }, 503);
      if (hit[0]?.id) verifiedCaseId = hit[0].id;
    }

    // Issue atomic server-side receipt serial
    let serialNo = `${STAGE_PREFIX[stage]}-${Date.now().toString().slice(-6)}`;
    const serialRes = await sbAdminFetch(env, '/rest/v1/rpc/next_teacher_receipt_serial', {
      method: 'POST',
      body: JSON.stringify({
        p_teacher: user.id,
        p_email: user.email,
        p_prefix: STAGE_PREFIX[stage],
      }),
    });
    if (serialRes.ok) {
      const issued = (await serialRes.json().catch(() => null)) as string | null;
      if (typeof issued === 'string' && issued.trim()) serialNo = issued.trim();
    }

    const safeSnapshot = pickStudentSafeSnapshot(body.snapshot, serialNo);
    if (!safeSnapshot || safeSnapshot.stage !== stage) {
      return jsonResponse({ error: '영수증 스냅샷 형식이 올바르지 않습니다.' }, 400);
    }

    const expireDays = Math.max(1, Math.min(30, Math.round(Number(body.expireDays) || 30)));
    const expiresAt = new Date(Date.now() + expireDays * 86400_000).toISOString();
    // 「ATIMATH 탐구로 풀기」: only while the link is on and this teacher has linked their ATIMATH account, and
    // only for a receipt with something to solve. Its ink and submission land in the pad, so it turns the pad on.
    let atiWanted = false;
    if (body.atiEnabled === true && atiEnabled(env) && liveItemsForSnapshot(safeSnapshot).length > 0) {
      const atiSettings = await loadAtiSettings(env, user.id).catch(() => null);
      atiWanted = Boolean(atiSettings?.enabled);
    }
    const memoEnabled = body.memoEnabled === true || atiWanted;
    const answerKey = memoEnabled ? sanitizeAnswerKey(body.answerKey) : null;
    // 문항당 노트: receipts of one student case share their pads (one room per case).
    const liveScope = memoEnabled ? (verifiedCaseId ? 'case' : 'receipt') : null;
    const insert: ReceiptInsert = {
      case_id: verifiedCaseId,
      teacher_id: user.id,
      serial_no: serialNo,
      stage,
      student_label: safeSnapshot.studentLabel,
      unit_label: safeSnapshot.unitLabel,
      snapshot: safeSnapshot,
      share_enabled: true,
      expires_at: expiresAt,
      memo_enabled: memoEnabled,
      reveal_answers: body.revealAnswers === true,
      answer_key: answerKey,
      live_scope: liveScope,
      // The column exists only after migration 0010, which is applied before the link is switched on.
      ...(atiWanted ? { ati_enabled: true } : {}),
    };
    let res: Response;
    try {
      res = liveScope === 'case' && verifiedCaseId && safeSnapshot.reconstructedItem
        ? await saveVariantInCaseRoom(env, verifiedCaseId, JSON.stringify(insert))
        : await insertReceipt(env, insert);
    } catch {
      return jsonResponse({ error: '영수증 발급을 완료하지 못했습니다. 잠시 후 다시 시도해 주세요.' }, 503);
    }
    if (!res.ok) return res;
    const rows = (await res.json()) as Array<{
      id: string;
      share_token: string;
      snapshot: Record<string, unknown>;
      serial_no: string;
      stage: string;
      expires_at: string;
      created_at: string;
    }>;
    const r = rows[0];
    if (liveScope === 'case') {
      // Join the case room now, not on first open: a shared note must outlive a sibling receipt even when this
      // one was never opened. (The room also re-reads the case from the DB before deleting a note.)
      await callRoom(
        env,
        {
          id: r.id,
          teacher_id: user.id,
          case_id: verifiedCaseId,
          live_scope: 'case',
          expires_at: r.expires_at,
          memo_enabled: true,
          reveal_answers: body.revealAnswers === true,
          answer_key: answerKey,
          snapshot: r.snapshot,
        },
        '/register',
        { method: 'POST' },
      ).catch((err) => console.error('live_register_failed', err));
    }
    // Make the ATIMATH run (or add this receipt's slide to the student's run) now, so the teacher can see it
    // there right away. The receipt is issued either way: a failure is retried when the student presses ati.
    let ati: { status: 'ready' | 'failed'; reason?: string; message?: string } | undefined;
    if (atiWanted) {
      // `verify`: ATIMATH is asked even when the student's run already has this problem, so the teacher is not
      // told "ready" for a lesson that is closed there.
      const ensured = await ensureAtiLink(env, user.id, atiUnitOf({ id: r.id, case_id: verifiedCaseId, live_scope: liveScope }), { verify: true }).catch(() => null);
      ati = ensured?.ok
        ? { status: 'ready' }
        : { status: 'failed', reason: ensured?.reason ?? 'unavailable', message: ensured?.message ?? 'ATIMATH에 연결하지 못했습니다. 잠시 뒤 다시 시도해 주세요.' };
    }
    const origin = resolvePublicReceiptOrigin(request, env);
    return jsonResponse({
      id: r.id,
      shareToken: r.share_token,
      shareUrl: buildShortReceiptUrl(origin, r.share_token),
      serialNo: r.serial_no,
      stage: r.stage,
      snapshot: safeSnapshot,
      expiresAt: r.expires_at,
      createdAt: r.created_at,
      ...(memoEnabled ? { memoEnabled: true } : {}),
      ...(ati ? { ati } : {}),
    });
  }

  // PATCH /api/receipts/:id — Teacher revokes or re-enables public link sharing
  if (subpath.startsWith('/') && request.method === 'PATCH') {
    const id = subpath.slice(1);
    if (!UUID_RE.test(id)) return jsonResponse({ error: '잘못된 영수증 ID입니다.' }, 400);
    const body = (await request.json().catch(() => null)) as {
      shareEnabled?: unknown;
      revealAnswers?: unknown;
      memoEnabled?: unknown;
    } | null;

    // Live pad flags (answer reveal / memo pad) — no token rotation, then tell the open room.
    if (body && typeof body.shareEnabled !== 'boolean' && (typeof body.revealAnswers === 'boolean' || typeof body.memoEnabled === 'boolean')) {
      const patch: Record<string, boolean> = {};
      if (typeof body.revealAnswers === 'boolean') patch.reveal_answers = body.revealAnswers;
      if (typeof body.memoEnabled === 'boolean') patch.memo_enabled = body.memoEnabled;
      const res = await sbAdminFetch(
        env,
        `/rest/v1/receipts?id=eq.${encodeURIComponent(id)}&teacher_id=eq.${encodeURIComponent(user.id)}&select=id,reveal_answers,memo_enabled`,
        { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: JSON.stringify(patch) },
      );
      const rows = (await res.json().catch(() => [])) as Array<{ reveal_answers: boolean; memo_enabled: boolean }>;
      if (!res.ok || !rows.length) return jsonResponse({ error: '영수증을 찾을 수 없습니다.' }, 404);
      const row = await loadOwnedReceipt(env, id, user.id).catch(() => null);
      if (row && row.memo_enabled) await callRoom(env, row, '/meta', { method: 'POST' }).catch(() => null);
      return jsonResponse({ ok: true, revealAnswers: rows[0].reveal_answers, memoEnabled: rows[0].memo_enabled });
    }

    if (typeof body?.shareEnabled !== 'boolean') {
      return jsonResponse({ error: 'shareEnabled(boolean) 값이 필요합니다.' }, 400);
    }
    // When re-enabling a previously revoked share link, rotate share_token so any leaked URL stays dead.
    let res: Response | null = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const patchPayload: Record<string, unknown> = { share_enabled: body.shareEnabled };
      if (body.shareEnabled) {
        patchPayload.share_token = generateShortReceiptCode();
      }
      res = await sbAdminFetch(
        env,
        `/rest/v1/receipts?id=eq.${encodeURIComponent(id)}&teacher_id=eq.${encodeURIComponent(user.id)}&select=id,share_enabled,share_token`,
        {
          method: 'PATCH',
          headers: { Prefer: 'return=representation' },
          body: JSON.stringify(patchPayload),
        },
      );
      if (res.ok || res.status !== 409) break;
    }
    if (!res) return jsonResponse({ error: '영수증 상태 변경에 실패했습니다.' }, 500);
    const rows = (await res.json().catch(() => [])) as Array<{
      id: string;
      share_enabled: boolean;
      share_token: string;
    }>;
    if (!res.ok || !rows.length) {
      return jsonResponse({ error: '영수증을 찾을 수 없습니다.' }, 404);
    }
    if (body.shareEnabled === false) {
      // Retention rule: stopping the share deletes the student's solution (room storage + Supabase copy).
      const row = await loadOwnedReceipt(env, id, user.id).catch(() => null);
      const purged = row ? await purgeReceiptInk(env, row) : false;
      // ATIMATH link: once no receipt of this student's unit is shared any more, the ATIMATH run is closed too.
      if (row && atiEnabled(env)) await closeAtiLinkIfUnused(env, atiUnitOf(row), 'revoked').catch(() => false);
      if (!purged) {
        // Pressing it again repeats the deletion. (The room also finds out by itself within a day.)
        return jsonResponse({ error: '공유는 껐지만 학생 풀이 기록을 지우지 못했습니다. 잠시 뒤 한 번 더 눌러 주세요.' }, 503);
      }
    }
    const origin = resolvePublicReceiptOrigin(request, env);
    return jsonResponse({
      ok: true,
      id: rows[0].id,
      shareEnabled: rows[0].share_enabled,
      ...(rows[0].share_enabled
        ? { shareToken: rows[0].share_token, shareUrl: buildShortReceiptUrl(origin, rows[0].share_token) }
        : {}),
    });
  }

  // GET /api/receipts — List teacher's recent receipts
  if (subpath === '' && request.method === 'GET') {
    const res = await sbAdminFetch(
      env,
      `/rest/v1/receipts?teacher_id=eq.${encodeURIComponent(user.id)}&order=created_at.desc&limit=50`,
    );
    if (!res.ok) return jsonResponse({ error: '영수증 목록 조회에 실패했습니다.' }, 500);
    const rows = await res.json() as Array<{ snapshot?: Record<string, unknown> }>;
    for (const row of rows) {
      if (row.snapshot) {
        delete row.snapshot.variantNoteId;
        delete row.snapshot.variantSheetHash;
      }
    }
    return jsonResponse({ items: rows });
  }

  return jsonResponse({ error: '알 수 없는 영수증 경로입니다.' }, 404);
}
