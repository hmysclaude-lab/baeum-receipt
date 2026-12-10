import { describe, expect, it } from 'vitest';
import { CURRENT_VERSION, RELEASE_CATEGORIES, RELEASE_NOTES, formatReleaseDate } from '../src/lib/releaseNotes.ts';
import worker from '../worker/index.ts';
import type { WorkerEnv } from '../worker/env.ts';

/** 업데이트 내역 (decided 2026-12-10): newest first, calendar versions, public at /updates. */

describe('release notes data', () => {
  it('lists releases newest first with unique calendar versions that match their dates', () => {
    expect(RELEASE_NOTES.length).toBeGreaterThan(0);
    expect(CURRENT_VERSION).toBe(RELEASE_NOTES[0].version);
    const key = (v: string) => v.split('.').map((n) => n.padStart(4, '0')).join('.');
    for (let i = 0; i < RELEASE_NOTES.length; i += 1) {
      const r = RELEASE_NOTES[i];
      expect(r.version).toMatch(/^\d{4}\.\d{2}\.\d{2}\.[1-9]\d*$/);
      expect(r.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(r.version.startsWith(`${formatReleaseDate(r.date)}.`)).toBe(true);
      expect(Number.isNaN(Date.parse(`${r.date}T00:00:00+09:00`))).toBe(false);
      if (i > 0) expect(key(RELEASE_NOTES[i - 1].version) > key(r.version)).toBe(true);
    }
    expect(new Set(RELEASE_NOTES.map((r) => r.version)).size).toBe(RELEASE_NOTES.length);
  });

  it('gives every release a category, a title and at least one change in plain sentences', () => {
    for (const r of RELEASE_NOTES) {
      expect(RELEASE_CATEGORIES).toContain(r.category);
      expect(r.title.trim().length).toBeGreaterThan(10);
      expect(r.changes.length).toBeGreaterThan(0);
      for (const change of r.changes) {
        expect(change.trim()).toBe(change);
        expect(change.length).toBeGreaterThan(15);
        expect(change.endsWith('.')).toBe(true);
        // No internal names in teacher-facing text.
        expect(change).not.toMatch(/Durable Object|Supabase|Worker|migration|마이그레이션|커밋|commit/i);
      }
      expect(new Set(r.changes).size).toBe(r.changes.length);
    }
  });

  it('formats dates with dots', () => {
    expect(formatReleaseDate('2026-12-10')).toBe('2026.12.10');
  });
});

describe('/updates is a public page of the app', () => {
  const env = {
    ASSETS: { fetch: async () => new Response('<!doctype html><title>배움잇다</title>', { status: 200, headers: { 'Content-Type': 'text/html' } }) },
    SUPABASE_URL: 'https://test.supabase.co',
  } as unknown as WorkerEnv;
  const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
  const get = (path: string) => worker.fetch(new Request(`https://re.atimath.app${path}`), env, ctx);

  it('serves the app shell with the same headers as /privacy and keeps unknown paths closed', async () => {
    const updates = await get('/updates');
    const privacy = await get('/privacy');
    expect(updates.status).toBe(200);
    expect(updates.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    expect(updates.headers.get('Cache-Control')).toBe('no-cache');
    expect(updates.headers.get('Content-Security-Policy')).toBe(privacy.headers.get('Content-Security-Policy'));
    expect((await get('/updates/')).status).toBe(404);
    expect((await get('/update')).status).toBe(404);
    expect((await get('/changelog')).status).toBe(404);
  });
});
