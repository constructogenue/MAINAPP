import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { TenantContext } from '@cog/contracts';
import { documentSummary, listDocuments, registerDocument as registerChecked } from '../../src/application/documents.js';

/** The record a file hangs off is the composition root's to know (CF-MNY-09); these tests are about the bytes and the keys. */
const registerDocument = (
  t: Parameters<typeof registerChecked>[0],
  c: Parameters<typeof registerChecked>[1],
  s: Parameters<typeof registerChecked>[2],
  i: Parameters<typeof registerChecked>[3],
): ReturnType<typeof registerChecked> => registerChecked(t, c, s, i, async () => true);
import { memoryObjectStore as memoryStore } from '@cog/service-kit';
import { pdfBytes } from './pdf-bytes.js';
import { A_ONE, B_ONE, PROJECT_1, PROJECT_2, TENANT_A, TENANT_B, asTenant, tx, withPersonFixture } from './person-fixture.js';

withPersonFixture();

const ctx = (tenantId: string, principalId: string): TenantContext =>
  ({ tenantId, principal: { id: principalId, kind: 'user' }, requestId: 'test' }) as unknown as TenantContext;

const sha = 'a'.repeat(64);
const store = memoryStore();
/** A PDF stored under a fresh key of tenant A's, and the registration naming it. */
const file = (fileName: string) => {
  // where an upload form puts the bytes (RPT-C-31): registration moves them to the document's own key
  const objectKey = `tenants/${TENANT_A}/uploads/${randomUUID()}`;
  store.objects.set(objectKey, { bytes: pdfBytes(fileName), contentType: 'application/pdf' });
  return { fileName, objectKey };
};

describe('a document knows its project (0105)', () => {
  it('stamps the project from the record when the record is a project, from the caller otherwise, and null for a vendor’s', async () => {
    await asTenant(TENANT_A, async () => {
      await registerDocument(tx, ctx(TENANT_A, A_ONE), store, { entityType: 'project', entityId: PROJECT_1, ...file('brief.pdf') });
      await registerDocument(tx, ctx(TENANT_A, A_ONE), store, { entityType: 'purchase_order', entityId: randomUUID(), projectId: PROJECT_1, ...file('po-signed.pdf') });
      await registerDocument(tx, ctx(TENANT_A, A_ONE), store, { entityType: 'purchase_order', entityId: randomUUID(), projectId: PROJECT_2, ...file('po-other.pdf') });
      await registerDocument(tx, ctx(TENANT_A, A_ONE), store, { entityType: 'vendor', entityId: randomUUID(), ...file('194c.pdf') });
    });
    const p1 = await asTenant(TENANT_A, () => listDocuments(tx, { limit: 50, cursor: null, before: false }, { projectId: PROJECT_1, scope: null }));
    expect(p1.items.map((d) => d.fileName).sort()).toEqual(['brief.pdf', 'po-signed.pdf']);
    expect(p1.items.every((d) => d.projectId === PROJECT_1)).toBe(true);
    const all = await asTenant(TENANT_A, () => listDocuments(tx, { limit: 50, cursor: null, before: false }, { scope: null }));
    expect(all.items.find((d) => d.fileName === '194c.pdf')?.projectId).toBeNull();
    // the twin's folder stats are the project's, the firm's are the firm's
    const twin = await asTenant(TENANT_A, () => documentSummary(tx, PROJECT_1, null));
    expect(twin.total).toBe(2);
    expect((await asTenant(TENANT_A, () => documentSummary(tx, undefined, null))).total).toBe(4);
  });

  it('a scoped caller reads only its projects’ documents, with the count and the folder stats under the same filter (ADR-0018)', async () => {
    const page = { limit: 50, cursor: null, before: false } as const;
    const names = (p: { readonly items: ReadonlyArray<{ readonly fileName: string }> }): string[] => p.items.map((d) => d.fileName).sort();
    // an all scope: both projects' documents and the one that belongs to none
    const every = await asTenant(TENANT_A, () => listDocuments(tx, page, { scope: null }));
    expect(names(every)).toEqual(['194c.pdf', 'brief.pdf', 'po-other.pdf', 'po-signed.pdf']);
    expect(every.count).toBe(4);
    // one project: its two, and not the other project's nor the vendor's
    const one = await asTenant(TENANT_A, () => listDocuments(tx, page, { scope: [PROJECT_1] }));
    expect(names(one)).toEqual(['brief.pdf', 'po-signed.pdf']);
    expect(one.count).toBe(2);
    expect((await asTenant(TENANT_A, () => documentSummary(tx, undefined, [PROJECT_1]))).total).toBe(2);
    // an empty scope: nothing, not even the document that belongs to no project
    const none = await asTenant(TENANT_A, () => listDocuments(tx, page, { scope: [] }));
    expect(none.items).toHaveLength(0);
    expect(none.count).toBe(0);
    expect((await asTenant(TENANT_A, () => documentSummary(tx, undefined, []))).total).toBe(0);
    // asking for the other project's folder by name does not widen the scope
    const widened = await asTenant(TENANT_A, () => listDocuments(tx, page, { projectId: PROJECT_2, scope: [PROJECT_1] }));
    expect(widened.items).toHaveLength(0);
  });

  it('another tenant reads none of them by project, and cannot plant one on this tenant', async () => {
    const theirs = await asTenant(TENANT_B, () => listDocuments(tx, { limit: 50, cursor: null, before: false }, { projectId: PROJECT_1, scope: null }));
    expect(theirs.items).toHaveLength(0);
    expect((await asTenant(TENANT_B, () => documentSummary(tx, PROJECT_1, null))).total).toBe(0);
    await expect(
      asTenant(TENANT_B, () =>
        tx.query(
          `INSERT INTO workflow.documents (tenant_id, id, entity_type, entity_id, file_name, content_type, size_bytes, checksum, object_key, uploaded_by, project_id)
           VALUES ($1, $2, 'project', $3::text, 'planted.pdf', 'application/pdf', 1, $4, 'k', $5, $6::uuid)`,
          [TENANT_A, randomUUID(), PROJECT_1, sha, B_ONE, PROJECT_1],
        ),
      ),
    ).rejects.toThrow(/row-level security/i);
  });
});
