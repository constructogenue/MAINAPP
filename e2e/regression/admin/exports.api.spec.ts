import { test, expect } from '../support/fixtures';
import { bug } from '../support/known-bugs';
import { sha256 } from '../support/files';
import { todayIST } from '../support/ids';
import {
  BHITARANG,
  SAMARACHANA,
  download,
  makeProject,
  makePurchaseOrder,
  makeVendor,
  readZip,
  requestExport,
  tableRows,
  tenantBySlug,
  uploadDocument,
  waitExported,
} from './_helpers';

/**
 * T-ADM: a tenant's export (OUT-039, CTL-347), which has no screen — the API
 * and the zip it produces.
 *
 * Plan deviation: the plan's `rg-adm-exp` is the module's pooled tenant. Each
 * test adds its own project, vendor and orders, and asserts on those by id, so
 * the other rows the pool holds do not matter.
 */

test('T-ADM-052 · A tenant export holds only that tenant\'s rows', async ({ tenant, testId }) => {
  test.setTimeout(150_000); // builds the data, then waits for the worker's export job (up to 90 s)
  const project = await makeProject(tenant, testId);
  const vendor = await makeVendor(tenant, testId);
  const orders = [];
  for (const [i, line] of [
    { description: 'Gypsum false ceiling, 12.5 mm board', quantityWhole: 120, unitRate: '8500' },
    { description: 'Acrylic emulsion, two coats', quantityWhole: 340, unitRate: '4250' },
    { description: 'Vitrified tiles 600 × 600', quantityWhole: 75, unitRate: '12000' },
  ].entries()) {
    orders.push(await makePurchaseOrder(tenant, vendor.id, project.id, `${testId}.${String(i)}`, line));
  }

  const requested = await requestExport(tenant.id);
  expect(requested.export.state).toBe('queued');
  expect(requested.download).toBeNull();
  const done = await waitExported(tenant.id, requested.export.id);
  expect(done.export.state).toBe('exported');
  const file = await download(done.download?.url ?? '');
  expect(file.status).toBe(200);
  expect(done.export.checksum).toBe(sha256(file.bytes));
  expect(done.export.sizeBytes).toBe(String(file.bytes.length));

  const entries = readZip(file.bytes);
  expect(entries.map((e) => e.name)).toContain('manifest.json');
  const foreign: string[] = [];
  // since O-13 the vault's files travel too, under files/<object key>: each under this tenant's own prefix
  for (const e of entries.filter((x) => x.name.startsWith('files/'))) {
    if (!e.name.startsWith(`files/tenants/${tenant.id}/`)) foreign.push(e.name);
  }
  for (const e of entries.filter((x) => x.name !== 'manifest.json' && !x.name.startsWith('files/'))) {
    expect(e.name, 'one JSON file per table').toMatch(/^[a-z_]+\.[a-z_0-9]+\.json$/);
    for (const r of JSON.parse(e.data.toString('utf8')) as Array<Record<string, unknown>>) {
      if ('tenant_id' in r && r['tenant_id'] !== tenant.id) foreign.push(`${e.name}: ${String(r['tenant_id'])}`);
    }
  }
  expect(foreign).toEqual([]);

  const text = entries.map((e) => e.data.toString('utf8')).join('\n');
  for (const demo of [BHITARANG, SAMARACHANA]) {
    const id = (await tenantBySlug(demo.slug))?.id ?? '';
    expect(id).not.toBe('');
    expect(text.includes(id), `${demo.slug}'s id appears in the export`).toBe(false);
  }
  const exportedOrders = tableRows(entries, 'procurement.purchase_orders').map((r) => String(r['id']));
  for (const po of orders) expect(exportedOrders).toContain(po.id);
  expect(tableRows(entries, 'projects.projects').map((r) => String(r['id']))).toContain(project.id);
});

test('T-ADM-053 · A tenant export has no files and unlabelled paise', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  test.setTimeout(150_000); // builds the data, then waits for the worker's export job (up to 90 s)
  const project = await makeProject(tenant, testId);
  const vendor = await makeVendor(tenant, testId);
  // taxable 5 × ₹3,51,999.99 = ₹17,59,999.95, the log's own figure: "175999995" paise
  const po = await makePurchaseOrder(tenant, vendor.id, project.id, testId, { description: 'Modular workstation, 6-seater cluster', quantityWhole: 5, unitRate: '35199999' });
  expect(po.taxable).toBe('175999995');
  const doc = await uploadDocument(tenant, { entityType: 'project', entityId: project.id, projectId: project.id }, `site-layout-${testId}.pdf`);

  const requested = await requestExport(tenant.id);
  const done = await waitExported(tenant.id, requested.export.id);
  expect(done.export.state).toBe('exported');
  const file = await download(done.download?.url ?? '');
  expect(file.status).toBe(200);
  const entries = readZip(file.bytes);
  const documents = tableRows(entries, 'workflow.documents').filter((r) => r['id'] === doc.id);
  const orders = tableRows(entries, 'procurement.purchase_orders').filter((r) => r['id'] === po.id);
  const manifest = entries.find((e) => e.name === 'manifest.json')?.data.toString('utf8') ?? '';
  const notJson = entries.filter((e) => !e.name.endsWith('.json')).map((e) => e.name);

  await bug('O-13', {
    symptom: async () => {
      expect(documents.map((d) => d['object_key'])).toEqual([doc.objectKey]);
      expect(notJson, 'the zip holds no file bytes').toEqual([]);
      expect(orders.map((o) => o['taxable'])).toEqual(['175999995']);
      expect(/paise|rupee|currency|unit/i.test(manifest), 'the manifest names no unit').toBe(false);
      expect(file.disposition).toContain(`export-${requested.export.id}.zip`);
    },
    fixed: async () => {
      expect(notJson.some((n) => n.includes(doc.objectKey) || n.includes(`site-layout-${testId}`)), 'the document is in the zip').toBe(true);
      expect(manifest).toMatch(/paise/i);
      expect(file.disposition).toContain(tenant.slug);
      expect(file.disposition).toContain(todayIST());
    },
  });
});
