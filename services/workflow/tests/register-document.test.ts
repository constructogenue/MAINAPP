import { describe, expect, it } from 'vitest';
import type { TenantContext, TenantId } from '@cog/contracts';
import { memoryObjectStore } from '@cog/service-kit';
import { registerDocument } from '../src/application/documents.js';
import { VaultError } from '../src/domain/vault.js';

const T = '33333333-3333-4333-8333-333333333333' as TenantId;
const D = '44444444-4444-4444-8444-444444444444';
const STAGED = `tenants/${T}/uploads/${D}`;
const KEPT = `tenants/${T}/documents/${D}`;
const CTX = { tenantId: T, principal: { id: '55555555-5555-4555-8555-555555555555', kind: 'staff', roles: [] } } as unknown as TenantContext;
const INPUT = { objectKey: STAGED, fileName: 'drawing.pdf', entityType: 'drawing', entityId: '66666666-6666-4666-8666-666666666666', projectId: null };

/**
 * A transaction that finds nothing registered and no twin, and refuses the row when `insertFails` says so, as a constraint or a
 * lost connection would. Nothing here reaches a database: the rules are the store's, which is the point (RPT-C-31).
 */
function tx(insertFails: boolean) {
  return {
    query: async <R>(sql: string): Promise<R[]> => {
      if (insertFails && sql.includes('INSERT INTO workflow.documents')) throw new Error('the row could not be written');
      return [];
    },
  };
}

async function staged(): Promise<ReturnType<typeof memoryObjectStore>> {
  const store = memoryObjectStore();
  await store.put(STAGED, new TextEncoder().encode('%PDF-1.7\n% a drawing\n%%EOF\n'), 'application/pdf');
  return store;
}

describe('a registration lets go what no row holds (RPT-C-31, CF-MNY-09)', () => {
  it('lets the staged bytes go when the record named is not one, refused before they are read', async () => {
    const store = await staged();
    await expect(registerDocument(tx(false) as never, CTX, store, INPUT, async () => false)).rejects.toThrow(
      new VaultError('A file is attached to a record: choose what it is attached to, and which one, from the lists.'),
    );
    expect(await store.head(STAGED)).toBeNull();
    expect(await store.head(KEPT)).toBeNull();
  });

  it('lets the document’s copy go when its row cannot be written, the staged one already gone', async () => {
    const store = await staged();
    await expect(registerDocument(tx(true) as never, CTX, store, INPUT, async () => true)).rejects.toThrow('the row could not be written');
    expect(await store.head(KEPT)).toBeNull();
    expect(await store.head(STAGED)).toBeNull();
  });
});
