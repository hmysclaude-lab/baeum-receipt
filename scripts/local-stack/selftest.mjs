#!/usr/bin/env node
/**
 * Checks the pretend Supabase where the live-pad scenario (tests/e2e/local-live.mjs) does not look: against the
 * real client library (supabase-js, as src/lib/api.ts uses it), against the real Worker's other routes (access
 * state, member approval, preferences, photos, revoking a receipt), and the practice sign-in in a real browser
 * (「Google 로그인」 → account chooser → signed in).
 *
 *   node scripts/local-stack/selftest.mjs      (from the repository root; starts and stops its own stack)
 *
 * One line per check, then `LOCAL STACK SELF-TEST PASSED` and exit 0, or exit 1.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { caseRow, variantItem } from './fixtures.mjs';
import { TABLES } from './pretend-supabase/schema.mjs';
import { REPO_ROOT } from './stack.mjs';
import * as h from '../../tests/e2e/local-helpers.mjs';

let failures = 0;
async function check(name, run) {
  try {
    const detail = await run();
    console.log(`PASS ${name}${detail ? ` (${detail})` : ''}`);
  } catch (err) {
    failures += 1;
    console.log(`FAIL ${name} ${String(err?.message || err).replace(/\s+/g, ' ').slice(0, 400)}`);
  }
}
function expect(condition, message) {
  if (!condition) throw new Error(message);
}

/** Tables and their columns as the SQL migrations define them (create table + add column), comments removed. */
function migrationColumns() {
  const dir = path.join(REPO_ROOT, 'supabase/migrations');
  const tables = {};
  for (const file of fs.readdirSync(dir).filter((name) => name.endsWith('.sql')).sort()) {
    const sql = fs.readFileSync(path.join(dir, file), 'utf8').replace(/--.*$/gm, '');
    for (const m of sql.matchAll(/create table (?:if not exists )?public\.(\w+)\s*\(([\s\S]*?)\n\);/gi)) {
      const columns = (tables[m[1]] ??= new Set());
      for (const line of m[2].split('\n')) {
        const name = /^\s{2}(\w+)\s+\w/.exec(line)?.[1];
        if (name && !/^(constraint|primary|foreign|unique|check)$/i.test(name)) columns.add(name);
      }
    }
    for (const m of sql.matchAll(/alter table (?:if exists )?public\.(\w+)([\s\S]*?);/gi)) {
      for (const add of m[2].matchAll(/add column (?:if not exists )?(\w+)/gi)) (tables[m[1]] ??= new Set()).add(add[1]);
    }
  }
  return tables;
}

/** supabase-js in Node, signed in as a practice account (the same calls the browser makes). */
async function clientFor(stack, user) {
  const session = stack.supabase.auth.createSession(user.id);
  const client = createClient(stack.supabaseUrl, stack.keys.anon, { auth: { persistSession: false, autoRefreshToken: false } });
  const { error } = await client.auth.setSession({ access_token: session.access_token, refresh_token: session.refresh_token });
  if (error) throw new Error(`setSession: ${error.message}`);
  return { client, session };
}

const api = (stack, session, path, init = {}) =>
  fetch(`${stack.origin}${path}`, {
    ...init,
    headers: { ...(session ? { Authorization: `Bearer ${session.access_token}` } : {}), ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
  });

const stack = await h.startStack({ log: () => {} });
let browser = null;
try {
  const { teacher, master, pending } = stack.users;
  const { client, session } = await clientFor(stack, teacher);

  await check('schema.mjs has the tables and columns of supabase/migrations', async () => {
    const real = migrationColumns();
    const differences = [];
    for (const table of new Set([...Object.keys(real), ...Object.keys(TABLES)])) {
      if (!real[table]) differences.push(`${table}: not in the migrations`);
      else if (!TABLES[table]) differences.push(`${table}: missing from schema.mjs`);
      else {
        const listed = new Set(Object.keys(TABLES[table].columns));
        for (const column of real[table]) if (!listed.has(column)) differences.push(`${table}.${column}: missing from schema.mjs`);
        for (const column of listed) if (!real[table].has(column)) differences.push(`${table}.${column}: not in the migrations`);
      }
    }
    expect(differences.length === 0, differences.join('; '));
    return `${Object.keys(real).length} tables, ${Object.values(real).reduce((n, columns) => n + columns.size, 0)} columns`;
  });

  await check('cases: save, list with follow-ups, delete (as src/lib/api.ts does)', async () => {
    const row = caseRow({ teacherId: teacher.id, title: '셀프테스트 사례' });
    const saved = await client.from('cases').upsert(row).select('id').single();
    expect(!saved.error && saved.data.id === row.id, `upsert: ${saved.error?.message}`);
    const again = await client.from('cases').upsert({ ...row, title: '고친 제목' }).select('id').single();
    expect(!again.error, `second upsert: ${again.error?.message}`);
    const followup = { id: crypto.randomUUID(), case_id: row.id, teacher_id: teacher.id, checkpoint: 'delayed_7d', due_at: new Date().toISOString(), completed_at: null, prompt_text: '다시 풀기', student_response: '', support_level: 'unselected', observation_status: 'pending', teacher_note: '' };
    const fu = await client.from('case_followups').upsert([followup]);
    expect(!fu.error, `follow-up upsert: ${fu.error?.message}`);
    const list = await client.from('cases').select('*, case_followups(*)').eq('archived', false).order('updated_at', { ascending: false }).limit(100);
    expect(!list.error && list.data.length === 1, `list: ${list.error?.message} ${list.data?.length}`);
    expect(list.data[0].title === '고친 제목' && list.data[0].case_followups.length === 1, 'the list does not show the second save with its follow-up');
    expect(Date.parse(list.data[0].updated_at) >= Date.parse(list.data[0].created_at), 'updated_at was not touched by the update');
    const gone = await client.from('cases').delete().eq('id', row.id);
    expect(!gone.error && stack.supabase.rows('case_followups').length === 0, 'deleting the case did not take its follow-ups');
    return 'upsert twice, embed, order, limit, delete with cascade';
  });

  await check('row level security and the schema refuse what production refuses', async () => {
    const foreign = await client.from('cases').upsert(caseRow({ teacherId: master.id })).select('id').single();
    expect(foreign.error?.code === '42501', `a case for another teacher: ${foreign.error?.code}`);
    const unknown = await client.from('cases').upsert({ ...caseRow({ teacherId: teacher.id }), sheet_state: {} }).select('id').single();
    expect(unknown.error?.code === 'PGRST204', `a column that needs a migration: ${unknown.error?.code}`);
    const receipt = await client.from('receipts').insert({ teacher_id: teacher.id, serial_no: 'R-1', stage: 'reflect', snapshot: {} });
    expect(receipt.error?.code === '42501', `a receipt written by the browser: ${receipt.error?.code}`);
    const kind = await client.from('reconstructed_items').insert([{ id: crypto.randomUUID(), teacher_id: teacher.id, difficulty: 'numbers', item_payload: {} }]);
    expect(kind.error?.code === '23514', `a difficulty the table's check does not allow: ${kind.error?.code}`);
    const orphan = await client.from('reconstructed_items').insert([{ id: crypto.randomUUID(), case_id: crypto.randomUUID(), teacher_id: teacher.id, difficulty: 'same', item_payload: {} }]);
    expect(orphan.error?.code === '23503', `an item for a case that is not saved: ${orphan.error?.code}`);
    const keys = await client.from('teacher_api_keys').select('*');
    expect(!keys.error && keys.data.length === 0, 'a teacher could read the API key table');
    expect(stack.supabase.unhandled.length === 0, `not reproduced: ${JSON.stringify(stack.supabase.unhandled)}`);
    expect(stack.supabase.unknownColumns.length === 1 && /sheet_state/.test(stack.supabase.unknownColumns[0].why), 'the unknown column was not put on record');
    stack.supabase.unknownColumns.length = 0;
    return '42501, PGRST204 (recorded), 23514, 23503, empty read';
  });

  await check('sessions: refresh rotates, an expired token is refused, sign-out ends it', async () => {
    const first = stack.supabase.auth.createSession(teacher.id);
    const fresh = createClient(stack.supabaseUrl, stack.keys.anon, { auth: { persistSession: false, autoRefreshToken: false } });
    await fresh.auth.setSession({ access_token: first.access_token, refresh_token: first.refresh_token });
    const refreshed = await fresh.auth.refreshSession();
    expect(!refreshed.error && refreshed.data.session.access_token !== first.access_token, `refresh: ${refreshed.error?.message}`);
    const reuse = await fetch(`${stack.supabaseUrl}/auth/v1/token?grant_type=refresh_token`, { method: 'POST', headers: { apikey: stack.keys.anon, 'Content-Type': 'application/json' }, body: JSON.stringify({ refresh_token: first.refresh_token }) });
    expect(reuse.status === 400, `a used refresh token answered ${reuse.status}`);
    const stale = stack.supabase.auth.createSession(pending.id);
    stack.supabase.auth.expireAccessTokens(pending.id);
    expect((await api(stack, stale, '/api/access/status')).status === 401, 'the Worker accepted an expired token');
    await fresh.auth.signOut({ scope: 'local' });
    const after = await api(stack, refreshed.data.session, '/api/ai/status');
    expect(after.status === 401, `after sign-out the Worker answered ${after.status}`);
    expect((await api(stack, session, '/api/ai/status')).status === 200, "signing one browser out ended the teacher's other session");
    const foreignKey = await fetch(`${stack.supabaseUrl}/rest/v1/cases`, { headers: { apikey: 'some-other-key' } });
    expect(foreignKey.status === 401 && stack.supabase.refused.length === 1, 'a request with another API key was not refused and counted');
    stack.supabase.refused.length = 0;
    return 'refresh, reuse refused, expiry, sign-out, foreign key refused';
  });

  await check('access states and member approval through the Worker', async () => {
    const waiting = stack.supabase.auth.createSession(pending.id);
    const state = await (await api(stack, waiting, '/api/access/status')).json();
    expect(state.state === 'pending', `a new account is ${state.state}`);
    expect((await api(stack, waiting, '/api/ai/status')).status === 401, 'an unapproved account reached a teacher route');
    const boss = stack.supabase.auth.createSession(master.id);
    const members = await (await api(stack, boss, '/api/admin/members')).json();
    expect(members.members?.length === 3 && members.pendingCount === 1, `member list: ${JSON.stringify(members).slice(0, 200)}`);
    expect((await api(stack, session, '/api/admin/members')).status === 403, 'a teacher could open the member list');
    const approved = await api(stack, boss, `/api/admin/members/${pending.id}/approve`, { method: 'POST' });
    expect(approved.ok, `approve answered ${approved.status}`);
    expect((await api(stack, waiting, '/api/ai/status')).status === 200, 'the approved account is still shut out');
    return 'pending → approved by the master';
  });

  await check('preferences are saved and read back', async () => {
    const put = await api(stack, session, '/api/settings/preferences', { method: 'PUT', body: JSON.stringify({ revealAnswersDefault: true, teachingLinkLabel: '우리 반' }) });
    expect(put.ok, `PUT answered ${put.status}: ${(await put.text()).slice(0, 200)}`);
    const got = await (await api(stack, session, '/api/settings/preferences')).json();
    expect(got.preferences?.revealAnswersDefault === true && got.preferences.teachingLinkLabel === '우리 반', JSON.stringify(got).slice(0, 200));
    return 'teacher_profiles upsert on id';
  });

  await check('a photo is stored, read back and deleted through the Worker', async () => {
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const up = await api(stack, session, '/api/photos', { method: 'POST', body: JSON.stringify({ slot: 'scan', base64: png }) });
    const made = await up.json();
    expect(up.ok && made.id, `upload answered ${up.status}: ${JSON.stringify(made).slice(0, 200)}`);
    const back = await api(stack, session, `/api/photos/${made.id}`);
    expect(back.ok && Buffer.from(await back.arrayBuffer()).toString('base64') === png, `reading the photo answered ${back.status}`);
    expect((await api(stack, session, `/api/photos/${made.id}`, { method: 'DELETE' })).ok, 'delete was refused');
    expect((await api(stack, session, `/api/photos/${made.id}`)).status === 404 && stack.supabase.objects.size === 0, 'the photo is still there');
    return 'case_photos row + storage object';
  });

  await check('revoking a receipt closes the link and deletes the solution', async () => {
    const receipt = await h.issueReceiptByApi(stack, session, { item: variantItem() });
    await h.seedOldInk(stack, session, { receipt, strokes: [h.inkStroke({ points: [[100, 100], [200, 100]] })] });
    const off = await api(stack, session, `/api/receipts/${receipt.id}`, { method: 'PATCH', body: JSON.stringify({ shareEnabled: false }) });
    expect(off.ok, `revoke answered ${off.status}`);
    expect((await fetch(`${stack.origin}/api/public/receipts/${receipt.shareToken}`)).status === 404, 'the revoked link still opens');
    expect(stack.supabase.rows('receipt_solutions', (r) => r.receipt_id === receipt.id).length === 0, 'the saved solution was kept');
    return '404 for the student, receipt_solutions row gone';
  });

  await check('pretend PostgREST answers GET /rest/v1/receipts?id=eq.<id>&select=serial_no,snapshot', async () => {
    const receipt = await h.issueReceiptByApi(stack, session, { item: variantItem() });
    const q = `/rest/v1/receipts?id=eq.${encodeURIComponent(receipt.id)}&select=serial_no,snapshot`;
    const res = await fetch(`${stack.supabaseUrl}${q}`, {
      headers: { apikey: stack.keys.service, Authorization: `Bearer ${stack.keys.service}` },
    });
    expect(res.ok, `service select answered ${res.status}`);
    const rows = await res.json();
    expect(Array.isArray(rows) && rows.length === 1, `expected 1 row, got ${JSON.stringify(rows).slice(0, 200)}`);
    expect(Object.keys(rows[0]).sort().join(',') === 'serial_no,snapshot', `unexpected keys: ${Object.keys(rows[0]).join(',')}`);
    expect(rows[0].serial_no === receipt.row.serial_no && Boolean(rows[0].snapshot?.reconstructedItem?.prompt), 'serial_no or snapshot missing');
    const missing = await fetch(`${stack.supabaseUrl}/rest/v1/receipts?id=eq.${crypto.randomUUID()}&select=serial_no,snapshot`, {
      headers: { apikey: stack.keys.service, Authorization: `Bearer ${stack.keys.service}` },
    });
    expect(missing.ok && (await missing.json()).length === 0, 'unknown receipt id did not return []');
    const anon = await fetch(`${stack.supabaseUrl}${q}`, { headers: { apikey: stack.keys.anon } });
    expect(anon.ok && (await anon.json()).length === 0, 'anon key could read receipts');
    return `serial ${rows[0].serial_no}, exact columns serial_no,snapshot`;
  });

  await check('practice sign-in in a browser: 「Google 로그인」 → account chooser → signed in', async () => {
    browser = await h.launchBrowser();
    const visitor = await h.newStudentContext(stack, browser, { viewport: h.VIEWPORTS.desktop, label: 'visitor', outside: 'block' });
    await visitor.page.goto(`${stack.origin}/`);
    await visitor.page.getByRole('button', { name: 'Google 계정으로 교사 로그인' }).first().click();
    await visitor.page.getByRole('heading', { name: '연습용 로그인' }).waitFor();
    expect(new URL(visitor.page.url()).origin === stack.supabaseUrl, `the sign-in page is ${visitor.page.url()}`);
    await visitor.page.getByRole('link', { name: teacher.email }).click();
    await visitor.page.waitForURL(`${stack.origin}/**`);
    await visitor.page.getByText(teacher.email).first().waitFor();
    await visitor.page.locator(h.SELECTORS.nav('submissions')).first().waitFor();
    expect(h.pageErrors(stack).length === 0, `page errors: ${h.pageErrors(stack).join(' | ')}`);
    expect(h.supabaseCoRequests(stack).length === 0, 'the page asked a real Supabase host');
    return `signed in as ${teacher.email} through the PKCE exchange`;
  });

  await check('the pretend server reproduced everything it was asked', async () => {
    const sum = stack.supabase.summary();
    expect(sum.unhandled === 0 && sum.crashes === 0 && sum.refused === 0 && sum.unknownColumns === 0, JSON.stringify({ sum, unhandled: stack.supabase.unhandled, crashes: stack.supabase.crashes }));
    return `${sum.total} requests`;
  });
} finally {
  await browser?.close().catch(() => {});
  await stack.stop();
}

if (failures === 0) console.log('LOCAL STACK SELF-TEST PASSED');
process.exit(failures === 0 ? 0 : 1);
