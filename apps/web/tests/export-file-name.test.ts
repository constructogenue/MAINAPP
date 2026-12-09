import { describe, expect, it } from 'vitest';
import type { ApiClient } from '@cog/contracts';
import { EXPORT_LISTS, fileNameFor, type ExportList } from '../app/(shell)/export/lists';

const PROJECT = '6c17cbe0-ff49-422d-93d2-6fa1403ffc00';
const OTHER = '0b4f3c1e-2a6d-4e8f-9c1b-7d5e3a2f1c00';

/** A client whose project read answers with this code, or is refused. */
function clientWith(code: string | null): ApiClient {
  return {
    call: async () =>
      code === null
        ? { ok: false, status: 403, error: { code: 'FORBIDDEN', message: 'No.', requestId: 'r1' } }
        : { ok: true, status: 200, data: { code } },
  } as unknown as ApiClient;
}

/** A client that answers each project with its own code, so the name says which of the two was read. */
const byProject = {
  call: async (_route: unknown, options: { params: { projectId: string } }) => ({
    ok: true,
    status: 200,
    data: { code: options.params.projectId === PROJECT ? 'JAL-01' : 'BLR-07' },
  }),
} as unknown as ApiClient;

function list(key: string): ExportList {
  const spec = EXPORT_LISTS[key];
  if (spec === undefined) throw new Error(`no ${key} export`);
  return spec;
}

describe('fileNameFor: the name a file downloads as (O-07)', () => {
  const day = '2026-11-17';
  const orders = list('orders');
  const bills = list('bills');
  const boq = list('boq');
  const vendors = list('vendors');
  const form26q = list('form-26q');

  it('is the list and the day when nothing narrows it', async () => {
    expect(await fileNameFor(clientWith('X'), orders, new URLSearchParams(), day)).toBe(`${orders.filename}-${day}.csv`);
  });

  it('names the project by its code, which is a token fit for a file name', async () => {
    expect(await fileNameFor(clientWith('JAL 01/A'), bills, new URLSearchParams({ projectId: PROJECT }), day)).toBe(`${bills.filename}-JAL-01-A-${day}.csv`);
    expect(await fileNameFor(clientWith('JAL-01'), bills, new URLSearchParams({ project: PROJECT }), day)).toBe(`${bills.filename}-JAL-01-${day}.csv`);
    expect(await fileNameFor(clientWith('JAL-01'), boq, new URLSearchParams({ projectId: PROJECT }), day)).toBe(`${boq.filename}-JAL-01-${day}.csv`);
  });

  it('names the orders for the project their screen narrows them by, `project`, and never for `projectId`, which they ignore', async () => {
    expect(await fileNameFor(clientWith('JAL-01'), orders, new URLSearchParams({ project: PROJECT }), day)).toBe(`${orders.filename}-JAL-01-${day}.csv`);
    // the orders read with only `projectId` are every project's: the file is named for none of them
    expect(await fileNameFor(clientWith('JAL-01'), orders, new URLSearchParams({ projectId: PROJECT }), day)).toBe(`${orders.filename}-${day}.csv`);
    // with both, the rows are narrowed by `project` alone, and so is the name
    expect(await fileNameFor(byProject, orders, new URLSearchParams({ project: OTHER, projectId: PROJECT }), day)).toBe(`${orders.filename}-BLR-07-${day}.csv`);
  });

  it('names no project on a list that is never narrowed to one, whatever the request carries', async () => {
    expect(await fileNameFor(clientWith('JAL-01'), vendors, new URLSearchParams({ project: PROJECT }), day)).toBe(`${vendors.filename}-${day}.csv`);
    expect(await fileNameFor(clientWith('JAL-01'), vendors, new URLSearchParams({ projectId: PROJECT }), day)).toBe(`${vendors.filename}-${day}.csv`);
  });

  it('names a report for its project only when the report narrows to one', async () => {
    const narrowing = list('report-projectRollup');
    const firmWide = list('report-pipelineSummary');
    // neither takes a period, so neither name carries one
    expect(await fileNameFor(clientWith('JAL-01'), narrowing, new URLSearchParams({ projectId: PROJECT }), day)).toBe(`${narrowing.filename}-JAL-01-${day}.csv`);
    expect(await fileNameFor(clientWith('JAL-01'), firmWide, new URLSearchParams({ projectId: PROJECT }), day)).toBe(`${firmWide.filename}-${day}.csv`);
  });

  it('names the project the rows are narrowed to when both names are given: the screen’s `project`, as the rows read it', async () => {
    expect(await fileNameFor(byProject, bills, new URLSearchParams({ project: PROJECT, projectId: OTHER }), day)).toBe(`${bills.filename}-JAL-01-${day}.csv`);
    expect(await fileNameFor(byProject, bills, new URLSearchParams({ projectId: OTHER, project: PROJECT }), day)).toBe(`${bills.filename}-JAL-01-${day}.csv`);
    expect(await fileNameFor(byProject, bills, new URLSearchParams({ project: OTHER, projectId: PROJECT }), day)).toBe(`${bills.filename}-BLR-07-${day}.csv`);
  });

  it('leaves out a project the caller cannot read, and an id that is not one', async () => {
    expect(await fileNameFor(clientWith(null), bills, new URLSearchParams({ project: PROJECT }), day)).toBe(`${bills.filename}-${day}.csv`);
    expect(await fileNameFor(clientWith(null), orders, new URLSearchParams({ project: PROJECT }), day)).toBe(`${orders.filename}-${day}.csv`);
    expect(await fileNameFor(clientWith('JAL-01'), bills, new URLSearchParams({ project: 'not-an-id' }), day)).toBe(`${bills.filename}-${day}.csv`);
    // the orders hand `project` to the API as it is; a name is still read only for an id
    expect(await fileNameFor(clientWith('JAL-01'), orders, new URLSearchParams({ project: 'not-an-id' }), day)).toBe(`${orders.filename}-${day}.csv`);
  });

  it('names a quarter, lower-cased, only a well-formed one, and only on the list that reads one', async () => {
    expect(await fileNameFor(clientWith('X'), form26q, new URLSearchParams({ quarter: '2026-27-Q2' }), day)).toBe(`${form26q.filename}-2026-27-q2-${day}.csv`);
    expect(await fileNameFor(clientWith('X'), form26q, new URLSearchParams({ quarter: 'Q9' }), day)).toBe(`${form26q.filename}-${day}.csv`);
    // the orders take no quarter, so their file is not named for one
    expect(await fileNameFor(clientWith('X'), orders, new URLSearchParams({ quarter: '2026-27-Q2' }), day)).toBe(`${orders.filename}-${day}.csv`);
  });
});
