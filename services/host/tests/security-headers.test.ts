import { describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import { createApp } from '../src/app.js';

/**
 * The API's own headers, on a tenantless route and on a refused tenant route:
 * `nosniff` and `no-store` on every answer, HSTS only when the request came
 * over HTTPS, and no CORS header at all — no browser origin may read the API.
 */
const pool = { query: vi.fn(async () => ({ rows: [] })), connect: vi.fn() } as unknown as pg.Pool;
const app = createApp({ pool, resolver: { resolve: vi.fn(async () => null) } });

describe('the API’s response headers', () => {
  it('sends nosniff and no-store, and no HSTS over plain HTTP', async () => {
    const res = await app.request('http://api.test/healthz');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('strict-transport-security')).toBeNull();
  });

  it('sends HSTS when the request came over HTTPS, directly or through a proxy', async () => {
    const direct = await app.request('https://api.test/healthz');
    expect(direct.headers.get('strict-transport-security')).toBe('max-age=63072000; includeSubDomains');
    const forwarded = await app.request('http://api.test/healthz', { headers: { 'x-forwarded-proto': 'https' } });
    expect(forwarded.headers.get('strict-transport-security')).toBe('max-age=63072000; includeSubDomains');
  });

  it('keeps them on an authenticated route’s refusal, and allows no browser origin', async () => {
    const res = await app.request('http://api.test/api/v1/projects', { headers: { origin: 'http://localhost:3000' } });
    // no organisation in the request: refused before any route (RPT-E-10: the answer, not a range)
    expect(res.status).toBe(403);
    expect(await res.clone().json()).toMatchObject({ code: 'TENANT_NOT_RESOLVED', message: 'No organisation could be determined for this request.' });
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });
});
