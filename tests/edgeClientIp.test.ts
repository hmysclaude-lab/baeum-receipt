import { describe, expect, it } from 'vitest';
import { clientIpFromRequest, withTrustedClientIp } from '../worker/auth.ts';

const KEY = 'k'.repeat(48);
const PROXY_IP = '2a06:98c0:3600::103';
const make = (extra: Record<string, string> = {}, init: RequestInit = {}) =>
  new Request('https://receipt.test/api/public/receipts/ABC234?x=1', {
    ...init,
    headers: { 'CF-Connecting-IP': PROXY_IP, Cookie: 'a=1', ...extra },
  });

describe('withTrustedClientIp', () => {
  it('uses the visitor address when the proxy key matches, and drops both internal headers', async () => {
    const out = await withTrustedClientIp(
      make({ 'X-Atimath-Edge-Key': KEY, 'X-Atimath-Edge-Client-Ip': '203.0.113.7' }, { method: 'POST', body: '{"a":1}' }),
      { EDGE_CLIENT_IP_KEY: KEY },
    );
    expect(clientIpFromRequest(out)).toBe('203.0.113.7');
    expect(out.headers.get('X-Atimath-Edge-Key')).toBeNull();
    expect(out.headers.get('X-Atimath-Edge-Client-Ip')).toBeNull();
    expect([out.method, out.url, out.headers.get('Cookie')]).toEqual(['POST', 'https://receipt.test/api/public/receipts/ABC234?x=1', 'a=1']);
    expect(await out.text()).toBe('{"a":1}');
  });

  it.each([
    ['wrong key', { 'X-Atimath-Edge-Key': 'z'.repeat(48), 'X-Atimath-Edge-Client-Ip': '203.0.113.7' }, KEY],
    ['no key sent', { 'X-Atimath-Edge-Client-Ip': '203.0.113.7' }, KEY],
    ['key not configured', { 'X-Atimath-Edge-Key': '', 'X-Atimath-Edge-Client-Ip': '203.0.113.7' }, undefined],
    ['configured key too short', { 'X-Atimath-Edge-Key': 'short', 'X-Atimath-Edge-Client-Ip': '203.0.113.7' }, 'short'],
    ['malformed address', { 'X-Atimath-Edge-Key': KEY, 'X-Atimath-Edge-Client-Ip': 'evil host' }, KEY],
  ])('keeps the connection address: %s', async (_name, extra, key) => {
    const out = await withTrustedClientIp(make(extra as unknown as Record<string, string>), { EDGE_CLIENT_IP_KEY: key });
    expect(clientIpFromRequest(out)).toBe(PROXY_IP);
    expect(out.headers.get('X-Atimath-Edge-Client-Ip')).toBeNull();
  });

  it('returns ordinary requests untouched', async () => {
    const request = make();
    expect(await withTrustedClientIp(request, { EDGE_CLIENT_IP_KEY: KEY })).toBe(request);
  });
});
