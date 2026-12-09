import { describe, expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import type { TenantContext } from '@cog/contracts';
import { DocumentNotFound, downloadLink, registerDocument as registerChecked, startUpload } from '../../src/application/documents.js';

/** The record a file hangs off is the composition root's to know (CF-MNY-09); these tests are about the bytes and the keys. */
const registerDocument = (
  t: Parameters<typeof registerChecked>[0],
  c: Parameters<typeof registerChecked>[1],
  s: Parameters<typeof registerChecked>[2],
  i: Parameters<typeof registerChecked>[3],
): ReturnType<typeof registerChecked> => registerChecked(t, c, s, i, async () => true);
import { VaultError } from '../../src/domain/vault.js';
import { memoryObjectStore as memoryStore } from '@cog/service-kit';
import { pdfBytes } from './pdf-bytes.js';
import { A_ONE, B_ONE, TENANT_A, TENANT_B, asTenant, tx, withPersonFixture } from './person-fixture.js';

withPersonFixture();

const ctx = (tenantId: string, principalId: string): TenantContext =>
  ({ tenantId, principal: { id: principalId, kind: 'user' }, requestId: 'test' }) as unknown as TenantContext;

/**
 * Object storage is outside Postgres, so no policy protects a key: the tenant
 * prefix is the boundary, and these are the negative cases for it. Tenant B
 * can neither register tenant A's object as its own nor get a download link to
 * it, and a file whose bytes are not the type it claims is refused and gone.
 */
describe('the vault’s objects, across tenants', () => {
  it('registers what is stored: the size, type and checksum come from the bytes, not the caller', async () => {
    const store = memoryStore();
    const upload = startUpload(store, ctx(TENANT_A, A_ONE), { fileName: 'brief.pdf', contentType: 'application/pdf', sizeBytes: 64 });
    // the form puts the bytes under a staging key (RPT-C-31); the document is kept under its own
    expect(upload.objectKey).toMatch(new RegExp(`^tenants/${TENANT_A}/uploads/[0-9a-f-]{36}$`));
    const bytes = pdfBytes('brief');
    store.objects.set(upload.objectKey, { bytes, contentType: 'application/pdf' });

    const doc = await asTenant(TENANT_A, () =>
      registerDocument(tx, ctx(TENANT_A, A_ONE), store, { objectKey: upload.objectKey, entityType: 'vendor', entityId: 'v1', fileName: 'brief.pdf' }),
    );
    expect(doc.objectKey).toBe(upload.objectKey.replace('/uploads/', '/documents/'));
    expect(doc.sizeBytes).toBe(bytes.length);
    expect(doc.checksum).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(Buffer.from(store.objects.get(doc.objectKey)?.bytes ?? [])).toEqual(Buffer.from(bytes));
    expect(store.objects.has(upload.objectKey), 'the staged copy is let go').toBe(false);
  });

  it('the upload form cannot replace bytes already registered (RPT-C-31)', async () => {
    const store = memoryStore();
    const upload = startUpload(store, ctx(TENANT_A, A_ONE), { fileName: 'scope.pdf', contentType: 'application/pdf', sizeBytes: 64 });
    const first = pdfBytes('first');
    store.objects.set(upload.objectKey, { bytes: first, contentType: 'application/pdf' });
    const doc = await asTenant(TENANT_A, () =>
      registerDocument(tx, ctx(TENANT_A, A_ONE), store, { objectKey: upload.objectKey, entityType: 'vendor', entityId: 'v1', fileName: 'scope.pdf' }),
    );
    // the same form, posted again within its minutes: it lands under the staging key, beside nothing registered
    store.objects.set(upload.objectKey, { bytes: pdfBytes('second'), contentType: 'application/pdf' });
    expect(Buffer.from(store.objects.get(doc.objectKey)?.bytes ?? [])).toEqual(Buffer.from(first));
    expect(doc.checksum).toBe(createHash('sha256').update(first).digest('hex'));
    // and registering it again is refused before storage is asked, as any second registration of one key is
    await expect(
      asTenant(TENANT_A, () => registerDocument(tx, ctx(TENANT_A, A_ONE), store, { objectKey: upload.objectKey, entityType: 'vendor', entityId: 'v1', fileName: 'scope.pdf' })),
    ).rejects.toThrow('That file is already registered.');
    expect(Buffer.from(store.objects.get(doc.objectKey)?.bytes ?? [])).toEqual(Buffer.from(first));
  });

  it('tenant B cannot register tenant A’s key, and storage is never asked', async () => {
    const store = memoryStore();
    const theirs = `tenants/${TENANT_A}/uploads/${randomUUID()}`;
    store.objects.set(theirs, { bytes: pdfBytes('a'), contentType: 'application/pdf' });
    await expect(
      asTenant(TENANT_B, () => registerDocument(tx, ctx(TENANT_B, B_ONE), store, { objectKey: theirs, entityType: 'vendor', entityId: 'v1', fileName: 'x.pdf' })),
    ).rejects.toThrow(VaultError);
    // a key that only looks like B's, walking out of the prefix
    await expect(
      asTenant(TENANT_B, () =>
        registerDocument(tx, ctx(TENANT_B, B_ONE), store, { objectKey: `tenants/${TENANT_B}/uploads/../../${TENANT_A}/uploads/x`, entityType: 'vendor', entityId: 'v1', fileName: 'x.pdf' }),
      ),
    ).rejects.toThrow(/outside this tenant/);
    expect(store.calls).toEqual([]);
    expect(store.objects.has(theirs)).toBe(true);
  });

  it('tenant B cannot get a download link to tenant A’s document', async () => {
    const store = memoryStore();
    const key = `tenants/${TENANT_A}/uploads/${randomUUID()}`;
    store.objects.set(key, { bytes: pdfBytes('a'), contentType: 'application/pdf' });
    const doc = await asTenant(TENANT_A, () =>
      registerDocument(tx, ctx(TENANT_A, A_ONE), store, { objectKey: key, entityType: 'vendor', entityId: 'v1', fileName: 'a.pdf' }),
    );
    store.calls.length = 0;
    await expect(asTenant(TENANT_B, () => downloadLink(tx, ctx(TENANT_B, B_ONE), store, doc.id))).rejects.toThrow(DocumentNotFound);
    expect(store.calls).toEqual([]);
    // and A can
    const link = await asTenant(TENANT_A, () => downloadLink(tx, ctx(TENANT_A, A_ONE), store, doc.id));
    expect(link.url).toContain(doc.objectKey);
  });

  it("takes a contractor's working files: a DWG drawing, an XLSX workbook and a DOCX document (O-10)", async () => {
    const files = [
      { name: 'plan-L2.dwg', type: 'image/vnd.dwg', head: [0x41, 0x43, 0x31, 0x30, 0x33, 0x32] },
      { name: 'BOQ-client.xlsx', type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', head: [0x50, 0x4b, 0x03, 0x04] },
      { name: 'Agreement.docx', type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', head: [0x50, 0x4b, 0x03, 0x04] },
    ];
    for (const file of files) {
      const store = memoryStore();
      const staged = `tenants/${TENANT_A}/uploads/${randomUUID()}`;
      const key = staged.replace('/uploads/', '/documents/');
      store.objects.set(staged, { bytes: new Uint8Array([...file.head, ...new Array<number>(64).fill(0x20)]), contentType: file.type });
      await asTenant(TENANT_A, () =>
        registerDocument(tx, ctx(TENANT_A, A_ONE), store, { objectKey: staged, entityType: 'vendor', entityId: 'v1', fileName: file.name }),
      );
      const [row] = await asTenant(TENANT_A, () =>
        tx.query<{ content_type: string; file_name: string }>('SELECT content_type, file_name FROM workflow.documents WHERE object_key = $1', [key]),
      );
      expect(row, file.name).toEqual({ content_type: file.type, file_name: file.name });
      expect(store.objects.has(key), file.name).toBe(true);
    }
  });

  it('a renamed executable declared as a PDF is refused, and its object is gone', async () => {
    const store = memoryStore();
    const staged = `tenants/${TENANT_A}/uploads/${randomUUID()}`;
    const key = staged.replace('/uploads/', '/documents/');
    store.objects.set(staged, { bytes: new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00, 0x04, 0x00, 0x00, 0x00]), contentType: 'application/pdf' });
    await expect(
      asTenant(TENANT_A, () => registerDocument(tx, ctx(TENANT_A, A_ONE), store, { objectKey: staged, entityType: 'vendor', entityId: 'v1', fileName: 'invoice.pdf' })),
      // in the upload form's words (O-10)
    ).rejects.toThrow('This file is not a PDF.');
    // neither copy is kept
    expect(store.objects.has(staged)).toBe(false);
    expect(store.objects.has(key)).toBe(false);
    const [row] = await asTenant(TENANT_A, () => tx.query<{ n: number }>('SELECT count(*)::int AS n FROM workflow.documents WHERE object_key = $1', [key]));
    expect(row?.n).toBe(0);
  });

  it('nothing uploaded under the key is refused, not registered as an empty record', async () => {
    const store = memoryStore();
    await expect(
      asTenant(TENANT_A, () =>
        registerDocument(tx, ctx(TENANT_A, A_ONE), store, { objectKey: `tenants/${TENANT_A}/uploads/${randomUUID()}`, entityType: 'vendor', entityId: 'v1', fileName: 'a.pdf' }),
      ),
    ).rejects.toThrow(/nothing is stored/);
  });
});
