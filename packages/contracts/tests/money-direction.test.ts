import { describe, expect, it } from 'vitest';
import { API_ROUTES } from '../src/index.js';

/**
 * Money a caller sends is `paiseInput`, capped at twenty digits; money the API answers is `paiseWire`, with no length
 * (RPT-C-20). A request contract that takes `paiseWire` lets ten million digits through to a bigint parse, which stalled the
 * API for every tenant. So every route's request is walked, field by field, and none may hold the uncapped shape.
 */

const UNCAPPED = '/^(0|-?[1-9][0-9]*)$/';
const CAPPED = '/^(0|-?[1-9][0-9]{0,19})$/';

interface ZodLike {
  readonly _zod: { readonly def: Record<string, unknown> };
}

const isSchema = (v: unknown): v is ZodLike => typeof v === 'object' && v !== null && '_zod' in v;

/** Every string schema under `root`, with the field path that reaches it and the patterns its checks hold. */
function strings(root: unknown): Array<{ path: string; patterns: string[] }> {
  const found: Array<{ path: string; patterns: string[] }> = [];
  const seen = new Set<unknown>();
  const visit = (node: unknown, path: string): void => {
    if (!isSchema(node) || seen.has(node)) return;
    seen.add(node);
    const def = node._zod.def;
    if (def['type'] === 'string') {
      const checks = (def['checks'] as ZodLike[] | undefined) ?? [];
      found.push({ path, patterns: checks.map((c) => String(c._zod.def['pattern'])).filter((p) => p !== 'undefined') });
    }
    if (def['type'] === 'lazy' && typeof def['getter'] === 'function') visit((def['getter'] as () => unknown)(), path);
    for (const [key, value] of Object.entries(def)) {
      if (key === 'checks') continue;
      if (isSchema(value)) visit(value, path);
      else if (Array.isArray(value)) value.forEach((v) => visit(v, path));
      else if (key === 'shape' && typeof value === 'object' && value !== null) {
        for (const [field, schema] of Object.entries(value)) visit(schema, path === '' ? field : `${path}.${field}`);
      }
    }
  };
  visit(root, '');
  return found;
}

const routes = Object.entries(API_ROUTES) as Array<[string, { request?: unknown; response?: unknown }]>;

describe('money by direction (RPT-C-20)', () => {
  it('no route takes uncapped money from a caller', () => {
    const uncapped = routes.flatMap(([name, r]) =>
      strings(r.request)
        .filter((s) => s.patterns.includes(UNCAPPED) && !s.patterns.includes(CAPPED))
        .map((s) => `${name}: ${s.path}`),
    );
    expect(uncapped).toEqual([]);
  });

  it('finds the capped money it is looking for, so the walk reaches the fields', () => {
    const capped = routes.flatMap(([name, r]) => strings(r.request).filter((s) => s.patterns.includes(CAPPED)).map((s) => `${name}: ${s.path}`));
    expect(capped).toContain('pricePurchaseOrder: lines.unitRate');
    expect(capped).toContain('vendorPortalSubmitBill: amountClaimed');
    // 29 on 2026-11-08; 28 on 2026-11-24: a stock receipt no longer takes a typed price (`unitRatePaise`, gone from
    // `stockMovementInput`): it is priced from the order line it delivers (J-05, RPT-D-17)
    expect(capped.length).toBeGreaterThanOrEqual(28);
  });

  it('answers money with no cap, so a computed figure never fails its own parse', () => {
    const answered = routes.flatMap(([name, r]) => strings(r.response).filter((s) => s.patterns.includes(CAPPED)).map((s) => `${name}: ${s.path}`));
    expect(answered).toEqual([]);
    const uncapped = routes.flatMap(([, r]) => strings(r.response).filter((s) => s.patterns.includes(UNCAPPED)));
    expect(uncapped.length).toBeGreaterThan(30);
  });
});
