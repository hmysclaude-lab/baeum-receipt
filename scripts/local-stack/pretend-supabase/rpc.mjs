import { PgError, insertRows, pgTimestamp } from './postgrest.mjs';
import { seoulDate } from './schema.mjs';

/**
 * The database functions the Worker calls (`/rest/v1/rpc/<name>`), written after their SQL in
 * supabase/migrations. All of them are service-role only in production, and here.
 */

const COUNTED = new Set(['ok', 'error', 'reserved']);

function profileOf(db, teacherId, email, firstValues) {
  let profile = db.tables.teacher_profiles.find((p) => p.id === teacherId);
  if (!profile) {
    insertRows(db, 'teacher_profiles', [{ id: teacherId, email: email ?? null, ...firstValues }]);
    profile = db.tables.teacher_profiles.find((p) => p.id === teacherId);
    return { profile, created: true };
  }
  return { profile, created: false };
}

export const RPC = {
  /** R-261211-001: per-teacher counter kept in teacher_profiles.receipt_serial, date in Asia/Seoul. */
  next_teacher_receipt_serial(db, { p_teacher, p_email, p_prefix }) {
    const prefix = String(p_prefix ?? 'R').replace(/[^A-Z0-9]/g, '').slice(0, 4) || 'R';
    const { profile, created } = profileOf(db, p_teacher, p_email, { receipt_serial: 1 });
    if (!created) {
      profile.receipt_serial += 1;
      profile.updated_at = pgTimestamp(Date.now());
    }
    const seq = String(profile.receipt_serial);
    return `${prefix}-${seoulDate().replaceAll('-', '').slice(2)}-${seq.padStart(Math.max(3, seq.length), '0')}`;
  },

  get_ai_quota_summary(db, { p_teacher, p_tier1_limit, p_tier2_limit }) {
    const today = db.tables.ai_usage_ledger.filter((r) => r.budget_day === seoulDate() && COUNTED.has(r.status));
    const t1 = today.filter((r) => r.provider_tier === 1).length;
    const t2 = today.filter((r) => r.provider_tier === 2).length;
    return [
      {
        teacher_daily: today.filter((r) => r.teacher_id === p_teacher && (r.provider_tier === 1 || r.provider_tier === 2)).length,
        tier1_has_headroom: Number(p_tier1_limit) <= 0 || t1 < Number(p_tier1_limit),
        tier2_has_headroom: Number(p_tier2_limit) <= 0 || t2 < Number(p_tier2_limit),
      },
    ];
  },

  reserve_ai_slot(db, { p_teacher, p_feature, p_tier, p_provider, p_model, p_tier_limit, p_teacher_limit }) {
    const today = db.tables.ai_usage_ledger.filter((r) => r.budget_day === seoulDate() && COUNTED.has(r.status));
    const tierFull = Number(p_tier_limit) > 0 && today.filter((r) => r.provider_tier === p_tier).length >= Number(p_tier_limit);
    const teacherFull =
      Number(p_teacher_limit) > 0 &&
      today.filter((r) => r.teacher_id === p_teacher && (r.provider_tier === 1 || r.provider_tier === 2)).length >= Number(p_teacher_limit);
    if (tierFull || teacherFull) return null;
    const [row] = insertRows(db, 'ai_usage_ledger', [
      { teacher_id: p_teacher, feature: p_feature, provider_tier: p_tier, provider_name: p_provider, model_name: p_model, status: 'reserved' },
    ]);
    return row.id;
  },

  update_teacher_photo_retention(db, { p_teacher, p_email, p_days }) {
    const days = Math.max(7, Math.min(30, Number(p_days)));
    const { profile, created } = profileOf(db, p_teacher, p_email, { photo_retention_days: days });
    if (!created) {
      profile.photo_retention_days = days;
      if (p_email) profile.email = p_email;
      profile.updated_at = pgTimestamp(Date.now());
    }
    for (const photo of db.tables.case_photos) {
      if (photo.teacher_id !== p_teacher || photo.deleted_at !== null) continue;
      const cap = Date.parse(photo.created_at) + days * 86_400_000;
      if (Date.parse(photo.expires_at) > cap) photo.expires_at = pgTimestamp(cap);
      photo.retention_days = Math.min(photo.retention_days, days);
    }
    return days;
  },

  list_expired_case_photos(db, { batch_limit = 100 } = {}) {
    const limit = Math.max(1, Math.min(Number(batch_limit) || 100, 500));
    return db.tables.case_photos
      .filter((p) => p.deleted_at === null && Date.parse(p.expires_at) <= Date.now() && p.purge_attempts < 5)
      .sort((a, b) => a.purge_attempts - b.purge_attempts || Date.parse(a.expires_at) - Date.parse(b.expires_at))
      .slice(0, limit)
      .map((p) => ({ id: p.id, storage_path: p.storage_path, purge_attempts: p.purge_attempts }));
  },

  purge_expired_receipts(db) {
    const cutoff = Date.now() - 7 * 86_400_000;
    const gone = db.tables.receipts.filter((r) => Date.parse(r.expires_at) < cutoff);
    db.tables.receipts = db.tables.receipts.filter((r) => !gone.includes(r));
    const ids = new Set(gone.map((r) => r.id));
    db.tables.receipt_solutions = db.tables.receipt_solutions.filter((s) => !ids.has(s.receipt_id));
    for (const link of db.tables.ati_links) if (ids.has(link.receipt_id)) link.receipt_id = null;
    return gone.length;
  },
};

export function callRpc(db, ctx, name, args) {
  if (!Object.hasOwn(RPC, name)) {
    throw new PgError(404, 'PGRST202', `Could not find the function public.${name} in the schema cache`);
  }
  if (ctx.role !== 'service') throw new PgError(ctx.role === 'user' ? 403 : 401, '42501', `permission denied for function ${name}`);
  return RPC[name](db, args && typeof args === 'object' ? args : {});
}
