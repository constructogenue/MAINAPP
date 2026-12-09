import { describe, expect, it } from 'vitest';
import { bp, paise, toRupeeString } from '@cog/money';
import {
  PurchaseOrderError,
  applyEdit,
  canTransition,
  lineTotals,
  purchaseOrderTotals,
  quantity,
  carryBoqLinks,
  requiresReapproval,
  sameContent,
  transition,
  type PurchaseOrder,
  type PurchaseOrderLine,
} from '../src/index.js';

const line = (over: Partial<PurchaseOrderLine> = {}): PurchaseOrderLine => ({
  description: 'Vitrified tile 600x600',
  hsnSac: '6907',
  quantity: quantity(10n),
  unitRate: paise(50_000n), // ₹500.00
  gstRate: bp(1800),
  ...over,
});

const po = (over: Partial<PurchaseOrder> = {}): PurchaseOrder => ({
  id: '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
  number: 'PO-2026-0001',
  state: 'draft',
  vendorId: 'v_1',
  lines: [line()],
  version: 1,
  ...over,
});

describe('line totals are computed, never accepted', () => {
  it('multiplies quantity by unit rate exactly', () => {
    const t = lineTotals(line());
    expect(toRupeeString(t.taxable)).toBe('5000.00'); // 10 x ₹500
    expect(toRupeeString(t.gst)).toBe('900.00'); // 18%
  });

  it('handles a fractional quantity without a float', () => {
    // 12.375 x ₹237.50 = ₹2939.0625 -> ₹2939.06 at paise precision.
    const t = lineTotals(line({ quantity: quantity(12n, 375_000n), unitRate: paise(23_750n) }));
    expect(toRupeeString(t.taxable)).toBe('2939.06');
  });

  it('rejects a negative quantity rather than producing a credit by accident', () => {
    expect(() => lineTotals(line({ quantity: quantity(-1n) }))).toThrow();
  });
});

describe('GST is rounded per invoice, never per line', () => {
  it('does not lose the tax across forty small lines', () => {
    // The defect the boundary exists to prevent: forty lines of ₹5.00 at 9%
    // give 45 paise each. Rounded per line to the rupee that is ₹0 each and ₹0
    // in total; the invoice figure is ₹18.
    const lines = Array.from({ length: 40 }, () =>
      line({ quantity: quantity(1n), unitRate: paise(500n), gstRate: bp(900) }),
    );
    const totals = purchaseOrderTotals(lines);
    expect(toRupeeString(totals.taxable)).toBe('200.00');
    expect(toRupeeString(totals.gst)).toBe('18.00');
  });

  it('keeps line GST at paise precision for the e-invoice and GSTR-1', () => {
    const t = lineTotals(line({ quantity: quantity(1n), unitRate: paise(500n), gstRate: bp(900) }));
    expect(toRupeeString(t.gst)).toBe('0.45');
  });
});

describe('totals cannot be supplied by a caller', () => {
  it('exposes no input by which a client could assert a total', () => {
    // write.js:55 trusts a client-supplied gst_amount, and :157 trusts the line
    // total itself. This takes lines and returns totals; there is no parameter
    // to trust.
    const totals = purchaseOrderTotals([line()]);
    expect(Object.keys(totals).sort()).toEqual(['gross', 'gst', 'taxable']);
  });
});

describe('optimistic locking is not optional', () => {
  it('rejects a stale write', () => {
    expect(() =>
      applyEdit({
        current: po({ version: 4 }),
        lines: [line()],
        vendorId: 'v_1',
        number: 'PO-2026-0001',
        expectedVersion: 3,
      }),
    ).toThrow(PurchaseOrderError);
  });

  it('cannot be skipped by omitting the version', () => {
    // In the legacy code the check applies only when the client sends
    // expectedVersion, so the client decides whether it applies to itself.
    expect(() =>
      applyEdit({
        current: po(),
        lines: [line()],
        vendorId: 'v_1',
        number: 'PO-2026-0001',
        expectedVersion: undefined as unknown as number,
      }),
    ).toThrow(/expectedVersion is required/);
  });

  it('increments the version on every accepted write', () => {
    const next = applyEdit({
      current: po({ version: 2 }),
      lines: [line()],
      vendorId: 'v_1',
      number: 'PO-2026-0001',
      expectedVersion: 2,
    });
    expect(next.version).toBe(3);
  });
});

describe('re-approval on a change to what the order says', () => {
  const approved = po({ state: 'approved', version: 1 });

  it('resets an approved order to draft when the total changes', () => {
    const next = applyEdit({
      current: approved,
      lines: [line({ quantity: quantity(11n) })],
      vendorId: 'v_1',
      number: 'PO-2026-0001',
      expectedVersion: 1,
    });
    expect(next.state).toBe('draft');
  });

  it('resets when the vendor changes', () => {
    const next = applyEdit({
      current: approved,
      lines: [line()],
      vendorId: 'v_2',
      number: 'PO-2026-0001',
      expectedVersion: 1,
    });
    expect(next.state).toBe('draft');
  });

  it('catches a change that the old float tolerance let through', () => {
    // Legacy: `Math.abs(existing.po_value - totalVal) > 0.5`. A sub-rupee
    // change slipped past an approval gate because money was a float. The
    // comparison is now exact, so one paise per unit is a financial change.
    const next = applyEdit({
      current: approved,
      lines: [line({ unitRate: paise(50_001n) })],
      vendorId: 'v_1',
      number: 'PO-2026-0001',
      expectedVersion: 1,
    });
    expect(next.state).toBe('draft');
  });

  it('resets when a line changes and the total does not (RPT-D-4)', () => {
    const edited = (lines: readonly PurchaseOrderLine[]) =>
      applyEdit({ current: approved, lines, vendorId: 'v_1', number: 'PO-2026-0001', expectedVersion: 1 }).state;
    expect(edited([line({ description: 'Something else at the same price' })])).toBe('draft');
    expect(edited([line({ hsnSac: '9999' })])).toBe('draft');
    expect(edited([line({ tradeCode: 'CIVIL' })])).toBe('draft');
    expect(edited([line({ boqItemId: 'boq_1' })])).toBe('draft');
    // the same quantity and rate moved between two lines leaves the total alone, and is not the order that was approved
    const two = po({ state: 'approved', version: 1, lines: [line({ description: 'A' }), line({ description: 'B' })] });
    expect(applyEdit({ current: two, lines: [line({ description: 'B' }), line({ description: 'A' })], vendorId: 'v_1', number: 'PO-2026-0001', expectedVersion: 1 }).state).toBe('draft');
  });

  it('sends back an order still waiting: a chain part-way through decided what it read (RPT-D-4)', () => {
    const waiting = po({ state: 'pending_approval', version: 1 });
    expect(applyEdit({ current: waiting, lines: [line({ unitRate: paise(1n) })], vendorId: 'v_1', number: 'PO-2026-0001', expectedVersion: 1 }).state).toBe('draft');
    expect(applyEdit({ current: waiting, lines: [line()], vendorId: 'v_2', number: 'PO-2026-0001', expectedVersion: 1 }).state).toBe('draft');
    expect(applyEdit({ current: waiting, lines: [line()], vendorId: 'v_1', number: 'PO-2026-0002', expectedVersion: 1 }).state).toBe('pending_approval');
  });

  it('reads a trade code as it is stored, and keeps a BOQ link an edit cannot name', () => {
    const on = (lines: readonly PurchaseOrderLine[]) => po({ state: 'approved', version: 1, lines });
    expect(sameContent(on([line({ tradeCode: 'CIVIL' })]), on([line({ tradeCode: 'civil' })]))).toBe(true);
    const raised = [line({ boqItemId: 'boq_1' })];
    // the same line, sent back with no link: still that line, and still linked
    expect(carryBoqLinks(raised, [line()])).toEqual(raised);
    expect(sameContent(on(raised), on(carryBoqLinks(raised, [line()])))).toBe(true);
    // another line in that place is not the BOQ line any more
    expect(carryBoqLinks(raised, [line({ description: 'Something else' })])[0]?.boqItemId).toBeUndefined();
  });

  it('keeps each line its BOQ link by the line it says it is, wherever it now sits (CF-PO-03)', () => {
    const raised = [line({ description: 'A', boqItemId: 'boq_a' }), line({ description: 'B', boqItemId: 'boq_b' })];
    // line 1 cleared in Edit lines: B moves up, and is still B
    expect(carryBoqLinks(raised, [line({ description: 'B' })], [2]).map((l) => l.boqItemId)).toEqual(['boq_b']);
    // B's description corrected, in its place: still B's line
    expect(carryBoqLinks(raised, [line({ description: 'A' }), line({ description: 'B, corrected' })], [1, 2]).map((l) => l.boqItemId)).toEqual(['boq_a', 'boq_b']);
    // a row added says no line, and is linked to nothing, even in a place a linked line held
    expect(carryBoqLinks(raised, [line({ description: 'A' }), line({ description: 'B' })], [1, undefined]).map((l) => l.boqItemId)).toEqual(['boq_a', undefined]);
    // a line whose unit changed counts something else: not the BOQ line's any more
    const inMetres = [line({ description: 'A', uom: 'sqm', boqItemId: 'boq_a' })];
    expect(carryBoqLinks(inMetres, [line({ description: 'A', uom: 'sqft' })], [1])[0]?.boqItemId).toBeUndefined();
    expect(carryBoqLinks(inMetres, [line({ description: 'A', uom: 'sqm' })], [1])[0]?.boqItemId).toBe('boq_a');
  });

  it('reads a unit changed as a change, and a unit kept as none (O-01)', () => {
    const on = (lines: readonly PurchaseOrderLine[]) => po({ state: 'approved', version: 1, lines });
    expect(sameContent(on([line({ uom: 'm' })]), on([line({ uom: 'm' })]))).toBe(true);
    expect(sameContent(on([line({ uom: 'm' })]), on([line({ uom: 'nos' })]))).toBe(false);
    expect(sameContent(on([line({ uom: 'm' })]), on([line()]))).toBe(false);
    expect(applyEdit({ current: on([line({ uom: 'm' })]), lines: [line({ uom: 'nos' })], vendorId: 'v_1', number: 'PO-2026-0001', expectedVersion: 1 }).state).toBe('draft');
    // one unit in two spellings is the same line (D-17): a line stored "Sq.ft" before units had one spelling, sent back
    // unchanged and read as "sqft", leaves an approved order approved; a different unit still sends it back
    expect(sameContent(on([line({ uom: 'Sq.ft' })]), on([line({ uom: 'sqft' })]))).toBe(true);
    expect(applyEdit({ current: on([line({ uom: 'Nos.' })]), lines: [line({ uom: 'nos' })], vendorId: 'v_1', number: 'PO-2026-0001', expectedVersion: 1 }).state).toBe('approved');
    expect(sameContent(on([line({ uom: 'Sq.ft' })]), on([line({ uom: 'sqm' })]))).toBe(false);
  });

  it('leaves an edit that changes nothing alone', () => {
    expect(applyEdit({ current: approved, lines: [line()], vendorId: 'v_1', number: 'PO-2026-0001', expectedVersion: 1 }).state).toBe('approved');
  });

  it('does not reset a draft order, which was never approved', () => {
    expect(requiresReapproval(po(), po({ lines: [line({ quantity: quantity(99n) })] }))).toBe(false);
  });

  it('renumbering alone does not reset approval', () => {
    const next = applyEdit({
      current: approved,
      lines: [line()],
      vendorId: 'v_1',
      number: 'PO-2026-0099',
      expectedVersion: 1,
    });
    expect(next.state).toBe('approved');
  });
});

describe('identity survives a renumber', () => {
  it('keeps the same id when the number changes', () => {
    // The legacy primary key IS the number, so renaming cascades it across five
    // tables with loose UPDATEs and no transaction. A half-completed rename
    // leaves orphans nothing can reassociate.
    const next = applyEdit({
      current: po(),
      lines: [line()],
      vendorId: 'v_1',
      number: 'PO-2026-9999',
      expectedVersion: 1,
    });
    expect(next.id).toBe(po().id);
    expect(next.number).toBe('PO-2026-9999');
  });
});

describe('the state machine is an enum, not substring matching', () => {
  it('allows only declared transitions', () => {
    expect(canTransition('draft', 'pending_approval')).toBe(true);
    expect(canTransition('approved', 'draft')).toBe(false);
    expect(canTransition('cancelled', 'draft')).toBe(false);
  });

  it('refuses an undeclared transition rather than guessing', () => {
    expect(() => transition(po({ state: 'approved' }), 'pending_approval')).toThrow(
      PurchaseOrderError,
    );
  });

  it('cannot be confused by one state name containing another', () => {
    // `stage.includes('reject')` makes "Rejected", "rejected by finance" and
    // "not rejected" indistinguishable to the legacy engine.
    expect(canTransition('draft', 'cancelled')).toBe(true);
    expect(canTransition('cancelled', 'cancelled')).toBe(false);
  });
});

describe('editing rules', () => {
  it('refuses to edit a cancelled order', () => {
    expect(() =>
      applyEdit({
        current: po({ state: 'cancelled' }),
        lines: [line()],
        vendorId: 'v_1',
        number: 'x',
        expectedVersion: 1,
      }),
    ).toThrow(/cancelled/);
  });

  it('refuses an order with no lines', () => {
    expect(() =>
      applyEdit({ current: po(), lines: [], vendorId: 'v_1', number: 'x', expectedVersion: 1 }),
    ).toThrow(/at least one line/);
  });
});
