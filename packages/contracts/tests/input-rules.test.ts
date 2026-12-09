import { describe, expect, it } from 'vitest';
import { requestImprestInput, sanctionImprestInput, reconcileImprestInput } from '../src/api/siteops.js';
import { addDeliverableInput, saveBriefInput } from '../src/api/design-build.js';
import { canonicalUnit, unitInput } from '../src/units.js';

const issues = (r: { success: boolean; error?: { issues: Array<{ path: PropertyKey[]; message: string }> } }): string[] =>
  r.success ? [] : (r.error?.issues ?? []).map((i) => `${i.path.join('.')}: ${i.message}`);

describe('imprest amounts: the field is named, as the CHECK names none (CF-RG-56)', () => {
  const project = '11111111-1111-4111-8111-111111111111';

  it('an amount asked for is more than nothing', () => {
    expect(issues(requestImprestInput.safeParse({ projectId: project, purpose: 'Petty cash', amountRequested: '0' }))).toEqual([
      'amountRequested: must be more than nothing',
    ]);
    expect(issues(requestImprestInput.safeParse({ projectId: project, purpose: 'Petty cash', amountRequested: '-500' }))).toEqual([
      'amountRequested: must be more than nothing',
    ]);
    expect(requestImprestInput.safeParse({ projectId: project, purpose: 'Petty cash', amountRequested: '1' }).success).toBe(true);
  });

  it('a sanction and a reconciliation may be nothing, and never below it', () => {
    expect(sanctionImprestInput.safeParse({ amountSanctioned: '0', expectedVersion: 1 }).success).toBe(true);
    expect(issues(sanctionImprestInput.safeParse({ amountSanctioned: '-5', expectedVersion: 1 }))).toEqual(['amountSanctioned: cannot be negative']);
    expect(issues(reconcileImprestInput.safeParse({ amountReconciled: '-5', expectedVersion: 1 }))).toEqual(['amountReconciled: cannot be negative']);
  });
});

describe("the brief's ordering rule", () => {
  const base = { expectedBriefId: null, expectedEditVersion: 0 };

  it('refuses an amount that is not one, without throwing, and does not call it negative', () => {
    expect(() => saveBriefInput.safeParse({ ...base, budgetMinPaise: '1', budgetMaxPaise: '12.5' })).not.toThrow();
    const said = issues(saveBriefInput.safeParse({ ...base, budgetMinPaise: '1', budgetMaxPaise: '12.5' }));
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/^budgetMaxPaise: money must be a digit-only string/);
    expect(() => saveBriefInput.safeParse({ ...base, budgetMinPaise: 'abc', budgetMaxPaise: '1' })).not.toThrow();
  });

  it('still says a maximum below the minimum', () => {
    expect(issues(saveBriefInput.safeParse({ ...base, budgetMinPaise: '3200000', budgetMaxPaise: '2500000' }))).toEqual([
      'budgetMaxPaise: is below Budget from',
    ]);
  });
});

describe('units: one spelling, and nothing an object inherits (D-17)', () => {
  it('reads a known spelling as the list has it and keeps any other as typed', () => {
    expect(['sq.ft', 'Sq Ft', 'sft', 'R.M.T', 'Nos.'].map(canonicalUnit)).toEqual(['sqft', 'sqft', 'sqft', 'rmt', 'nos']);
    expect(canonicalUnit(' bag ')).toBe('bag');
  });

  it('answers a name every object carries as the text typed, never what the object inherits', () => {
    expect(['constructor', '__proto__', 'toString', 'hasOwnProperty'].map((u) => unitInput(24).parse(u))).toEqual([
      'constructor',
      '__proto__',
      'toString',
      'hasOwnProperty',
    ]);
  });
});

describe("a deliverable's link: a web address or nothing (CF-RG-107)", () => {
  const body = (fileUrl?: string): unknown => ({ name: 'GFC set, level 2', ...(fileUrl === undefined ? {} : { fileUrl }) });
  const SAID = 'fileUrl: A link to the file is a web address starting http:// or https://, or nothing.';

  it('takes an http or https address, an empty one, or none', () => {
    for (const fileUrl of ['https://drive.example.test/gfc.pdf', 'http://intranet.example.test/a?b=1#c', 'HTTPS://EXAMPLE.TEST/X', '', undefined]) {
      expect(issues(addDeliverableInput.safeParse(body(fileUrl))), String(fileUrl)).toEqual([]);
    }
  });

  it('refuses a script, a data address, a path, a bare host and an address with a space or a line in it', () => {
    for (const fileUrl of [
      'javascript:alert(1)',
      'JavaScript:alert(1)',
      ' javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'file:///C:/drawings/gfc.pdf',
      '//evil.example/gfc.pdf',
      'drive.example.test/gfc.pdf',
      '\\\\server\\share\\gfc.pdf',
      'https://',
      'https://drive.example.test/a b.pdf',
      'https://drive.example.test/a\njavascript:alert(1)',
    ]) {
      expect(issues(addDeliverableInput.safeParse(body(fileUrl))), fileUrl).toEqual([SAID]);
    }
  });
});
