import { describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import { routesOf } from '@cog/service-kit';
import { createApp } from '../src/app.js';
import { AUDITED, cleaned, withheldChanged } from '../src/api/audit-trail.js';

/**
 * **Every write on `/api/v1` is on the tenant's trail, or excused by name** (RPT-E-3). The table in `audit-trail.ts` holds
 * each one: what the record is and how to read it, or why the route writes no row of the table's (it writes its own, or
 * changes nothing the firm keeps). A route added later fails here until somebody decides which, so the trail cannot go
 * quiet route by route. The other direction too: an entry whose route was renamed would sit here looking like a trail
 * while the renamed route wrote nothing.
 *
 * The app is built with every optional mount, as the route-grants test builds it, so no prefix is out of sight.
 */
const pool = { query: vi.fn(async () => ({ rows: [] })), connect: vi.fn() } as unknown as pg.Pool;
const verify = vi.fn(async () => null);
const WRITES = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function writes(): string[] {
  const app = createApp({ pool, resolver: { resolve: vi.fn(async () => null) }, platform: { verify }, invite: { verify } });
  return [
    ...new Set(
      routesOf(app)
        .filter((r) => r.path.startsWith('/api/v1/') && WRITES.has(r.method))
        .map((r) => `${r.method} ${r.path}`),
    ),
  ];
}

describe('the audit trail', () => {
  const routes = writes();

  it('sees the API’s writes, the portals’ among them (an empty list would pass everything below)', () => {
    // 146 on 2026-11-17 (a survey's submit and approve, CF-PO-20; a selection's change, CF-PRJ-16; a room's rename,
    // CF-PRJ-25); 150 on 2026-11-24 (the Tally connector's keys issued and revoked, RPT-A-3; a bill returned, J-07; a daily
    // report filed, CF-PO-18; the client's acknowledgement and design decisions, J-08): a write added or removed moves this, and
    // the entry for it with it
    expect(routes.length).toBe(153);
    expect(routes).toContain('POST /api/v1/portal/vendor/bills');
  });

  it('holds every write, audited or exempt', () => {
    expect(routes.filter((r) => AUDITED[r] === undefined), 'writes the trail does not name').toEqual([]);
  });

  it('names no route that does not exist', () => {
    const registered = new Set(routes);
    expect(Object.keys(AUDITED).filter((k) => !registered.has(k)), 'entries for routes that are not there').toEqual([]);
  });

  it('gives each exemption its reason, and each audited write a snake_case type and verb', () => {
    for (const [key, spec] of Object.entries(AUDITED)) {
      if ('exempt' in spec) expect(spec.exempt.length, key).toBeGreaterThan(20);
      else {
        expect(spec.type, key).toMatch(/^[a-z_]+$/);
        expect(spec.verb, key).toMatch(/^[a-z_]+$/);
      }
    }
  });

  it('withholds every secret, tax or bank identifier, keeps the flags about them, and drops the tenant column', () => {
    const kept = cleaned({
      id: 'a',
      tenant_id: 't',
      name: 'Sthapatya Glass Works',
      key: 'gst_works_contract',
      tds_payee_class: 'company',
      gstin: '27AAAAA0000A1Z2',
      pan: 'AAAAA0000A',
      payee_pan: 'AAAAA0000A',
      pan_inoperative: false,
      tan: 'PNEA00000A',
      cin: 'U00000MH2000PTC000000',
      bank_name: 'A bank',
      bank_ifsc: 'HDFC0000001',
      token_hash: 'x',
      inputs_hash: 'y',
      checksum: 'z',
    });
    expect(kept).toEqual({
      id: 'a',
      name: 'Sthapatya Glass Works',
      key: 'gst_works_contract',
      tds_payee_class: 'company',
      gstin: '[redacted]',
      pan: '[redacted]',
      payee_pan: '[redacted]',
      // the 206AA switch is a fact about a PAN, not one: a TDS change turns it, and the trail shows it turn
      pan_inoperative: false,
      tan: '[redacted]',
      cin: '[redacted]',
      bank_name: 'A bank',
      bank_ifsc: '[redacted]',
      token_hash: '[redacted]',
      inputs_hash: '[redacted]',
      checksum: 'z',
    });
    expect(cleaned({ pan: null, lines: [{ id: 'l', payee_pan: 'AAAAA0000A' }] })).toEqual({ pan: null, lines: [{ id: 'l', payee_pan: '[redacted]' }] });
  });

  it('names a withheld column the action changed, and no other', () => {
    expect(withheldChanged({ pan: 'AAAAA0000A', gstin: 'X', name: 'a' }, { pan: 'BBBBB1111B', gstin: 'X', name: 'b' })).toEqual(['pan']);
    expect(withheldChanged(null, { pan: 'AAAAA0000A', name: 'a' })).toEqual(['pan']);
    expect(withheldChanged({ pan: null }, { pan: null })).toEqual([]);
  });
});
