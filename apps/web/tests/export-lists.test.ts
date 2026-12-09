import { describe, expect, it } from 'vitest';
import type { ApiClient } from '@cog/contracts';
import { EXPORT_LISTS } from '../app/(shell)/export/lists';

/** A client that answers every list with one empty page and remembers what each route was asked. */
function recording(): { client: ApiClient; asked: Array<{ path: string; query: Record<string, string> }> } {
  const asked: Array<{ path: string; query: Record<string, string> }> = [];
  const client = {
    call: async (route: { path: string }, options: { query?: Record<string, string> }) => {
      asked.push({ path: route.path, query: { ...(options.query ?? {}) } });
      return { ok: true, status: 200, data: { items: [], nextCursor: null, prevCursor: null, count: 0, position: 0 } };
    },
  } as unknown as ApiClient;
  return { client, asked };
}

async function queryOf(list: string, screen: Record<string, string>, path: string): Promise<Record<string, string>> {
  const { client, asked } = recording();
  const entry = EXPORT_LISTS[list];
  if (entry === undefined) throw new Error(`no export ${list}`);
  await entry.rows(client, new URLSearchParams(screen), '2026-11-17');
  const call = asked.find((a) => a.path === path);
  if (call === undefined) throw new Error(`${list} never asked ${path}`);
  return call.query;
}

describe('an export asks for what its screen shows', () => {
  it('Projects: the tab and the search (CF-RG-21)', async () => {
    expect(await queryOf('projects', { state: 'in_progress', q: 'Anuvanshik' }, '/api/v1/projects')).toMatchObject({
      state: 'in_progress',
      q: 'Anuvanshik',
    });
  });

  it('Vendors: the status, the search and the order (CF-RG-62)', async () => {
    expect(await queryOf('vendors', { status: 'inactive', q: 'Kaveri', sort: 'name:asc' }, '/api/v1/purchase-orders/vendors')).toMatchObject({
      status: 'inactive',
      q: 'Kaveri',
      sort: 'name:asc',
    });
  });

  it("Stock: the store and the search, as a project's Stock link now carries its store (CF-RG-58)", async () => {
    expect(await queryOf('stock', { site: 'Hinjewadi site store', q: 'Cement' }, '/api/v1/purchase-orders/stock')).toMatchObject({
      warehouse: 'Hinjewadi site store',
      q: 'Cement',
    });
  });
});

describe('the documents export (O-06, RPT-C-32)', () => {
  it('says which project and record each file is on', () => {
    expect(EXPORT_LISTS['documents']?.headers).toEqual(['File', 'Folder', 'Type', 'Size (bytes)', 'Registered on', 'Project', 'Record']);
  });

  const PROJECT = '11111111-1111-4111-8111-111111111111';
  const RECORD = '22222222-2222-4222-8222-222222222222';
  const doc = {
    id: '33333333-3333-4333-8333-333333333333',
    entityType: '=HYPERLINK("x")',
    entityId: RECORD,
    fileName: 'Commercial proposal, rev C.pdf',
    contentType: 'application/pdf',
    sizeBytes: 1200,
    checksum: 'x',
    objectKey: 'k',
    uploadedBy: PROJECT,
    createdAt: '2026-11-17T05:00:00Z',
    projectId: PROJECT,
  };

  /** Projects in two windows, the document's on the second; `projectsFail` answers the projects read with a refusal. */
  function client(projectsFail: boolean): ApiClient {
    return {
      call: async (route: { path: string }, options: { query?: Record<string, string> }) => {
        if (route.path === '/api/v1/projects') {
          if (projectsFail) return { ok: false, status: 503, error: { code: 'DEPENDENCY_UNAVAILABLE', message: 'down' } };
          const second = options.query?.['cursor'] === 'next';
          return {
            ok: true,
            status: 200,
            data: {
              items: second ? [{ id: PROJECT, code: '=SUK-01' }] : [{ id: RECORD, code: 'LIP-01' }],
              nextCursor: second ? null : 'next',
              prevCursor: null,
              count: 2,
              position: second ? 1 : 0,
            },
          };
        }
        return { ok: true, status: 200, data: { items: [doc], nextCursor: null, prevCursor: null, count: 1, position: 0 } };
      },
    } as unknown as ApiClient;
  }

  it("names a project past the first window of projects, and guards a typed folder as a cell", async () => {
    const result = await EXPORT_LISTS['documents']?.rows(client(false), new URLSearchParams(), '2026-11-17');
    expect(result?.kind).toBe('ok');
    if (result?.kind !== 'ok') return;
    expect(result.rows).toEqual([
      // a typed folder and a typed project code are both guarded as cells
      ['Commercial proposal, rev C.pdf', `'=HYPERLINK("x")`, 'application/pdf', '1200', '2026-11-17', "'=SUK-01", RECORD],
    ]);
  });

  it('refuses rather than print blank codes when the projects cannot be read', async () => {
    const result = await EXPORT_LISTS['documents']?.rows(client(true), new URLSearchParams(), '2026-11-17');
    expect(result).toMatchObject({ kind: 'refused', error: { code: 'DEPENDENCY_UNAVAILABLE' } });
  });
});
