import { test, expect } from '../support/fixtures';
import { expectStatus } from '../support/api';
import { db } from '../support/db';
import { captureDownload, sha256 } from '../support/files';
import { isOpen } from '../support/known-bugs';
import type { Tenant } from '../support/tenants';
import {
  AGREEMENT,
  GFC,
  bugOnPage,
  choose,
  docsNamed,
  drawingsOf,
  listedNames,
  openUpload,
  pdf,
  pressUpload,
  projectVault,
  rowOf,
  successOf,
  uploadDoc,
  uploadForm,
  wide,
} from '../documents/_helpers';
import { readMenu } from '../projects/_helpers';
import { PROVISION, asApi, companySetup, journeyTenant, open, projectAt, userOf } from './_helpers';

/**
 * T-JRN-086…090: the cross-module items that sit at the end of J2 in the plan (a firm-level screen, the project's
 * documents and the menu heads).
 *
 * **Plan deviation (tenant).** The plan puts these rows on the procure-to-pay tenant (`rg-jrn-p2p`), "continuing" J2. J2 is
 * its own serial spec file, and Playwright's serial state cannot be shared between two spec files, so these rows run in a
 * tenant of their own (`journeyTenant('docs', …)`), with the company set up and the project JAL-01 the rows name. No row
 * needs anything J2 built: 086 and 090 need only the right logins, and 087 to 089 need the project.
 *
 * **Setup roles.** The files in 088 are registered by `accountant` (it holds `upload_document` and reaches every project, so
 * it can file with no project id, as the seed does) and the drawing issued by `engineer`; none of them goes through a role a
 * fix of RPT-B-1 would refuse.
 */

test.describe.serial('JX · documents and menu heads', () => {
  let tenant: Tenant;
  let projectId = '';
  const SHEET = 'JAL-01 measurement sheet (rev A).pdf';
  let sheetBytes: Buffer;
  let sheetId = '';

  test.beforeAll(async () => {
    test.setTimeout(PROVISION);
    tenant = await journeyTenant('docs', ['admin', 'finance', 'manager', 'proc', 'engineer', 'accountant']);
    await companySetup(tenant);
    const project = await projectAt(tenant, { code: 'JAL-01', name: 'Jalatarang Foods, Peenya plant fit-out', clientName: 'Jalatarang Foods Private Limited' });
    projectId = project.id;
    sheetBytes = pdf(626, 'T-JRN-087');
  });

  test('T-JRN-086 · J7.9 Today offers New project and Raise an order to finance', { tag: ['@bug'] }, async ({ asUser }) => {
    const page = await asUser(userOf(tenant, 'finance'));
    await open(page, '/');
    const header = page.locator('main header.pgh');
    // the page rendered: its heading is drawn before anything is said about its buttons
    await expect(header.locator('h1.pt')).toBeVisible();
    await bugOnPage(page, 'N-05', {
      symptom: async () => {
        await expect(header.getByRole('link', { name: 'New project' })).toBeVisible();
        await expect(header.getByRole('link', { name: 'Raise an order' })).toBeVisible();
      },
      fixed: async () => {
        await expect(header.getByRole('link', { name: 'New project' })).toHaveCount(0);
        await expect(header.getByRole('link', { name: 'Raise an order' })).toHaveCount(0);
      },
    });
  });

  test('T-JRN-087 · JX.1 A project document downloads byte for byte', async ({ asUser }) => {
    // Plan deviation (role): the plan uploads as the manager, whose default grant holds no `upload_document`
    // (`packages/contracts/src/authz.ts`, the `manager` row; the tab draws no Upload form for it). The engineer, whose grant
    // holds it, uploads through the same tab; the manager then finds and downloads the file, which is the hand-off.
    const engineer = await asUser(userOf(tenant, 'engineer'));
    await openUpload(engineer, projectVault(projectId));
    await choose(engineer, SHEET, sheetBytes);
    await pressUpload(engineer);
    await expect(successOf(uploadForm(engineer))).toHaveText(`${SHEET} stored and registered.`);
    const page = await asUser(userOf(tenant, 'manager'));
    const stored = await docsNamed(tenant, SHEET);
    expect(stored).toHaveLength(1);
    const doc = stored[0];
    if (doc === undefined) throw new Error('the upload registered no document');
    sheetId = doc.id;
    expect(doc).toMatchObject({ entityType: 'project', entityId: projectId, projectId, sizeBytes: 626, checksum: sha256(sheetBytes) });

    await open(page, projectVault(projectId));
    for (const reloaded of [false, true]) {
      if (reloaded) await page.reload();
      await expect(rowOf(page, SHEET)).toHaveCount(1);
    }
    const minted = await page.request.get(`/documents/${sheetId}/download`, { maxRedirects: 0 });
    expect(minted.status()).toBe(303);
    const served = await fetch(minted.headers()['location'] ?? '');
    expect(served.status).toBe(200);
    const disposition = served.headers.get('content-disposition') ?? '';
    expect(disposition).toMatch(/^attachment;/);
    expect(decodeURIComponent(/filename\*=UTF-8''([^;]+)/.exec(disposition)?.[1] ?? '')).toBe(SHEET);
    const file = await captureDownload(page, () => rowOf(page, SHEET).getByRole('link', { name: SHEET, exact: true }).click());
    expect(file.suggestedName).toBe(SHEET);
    expect(file.sha256).toBe(sha256(sheetBytes));
    expect(file.sha256).toBe(doc.checksum);
    expect(file.bytes.subarray(0, 4).toString('latin1')).toBe('%PDF');
  });

  test('T-JRN-088 · JX.2 Project › Documents omits the project\'s other files', { tag: ['@bug'] }, async ({ asUser }) => {
    // A drawing and a signed agreement registered to JAL-01 in the vault: entity type `drawing` and `agreement`, the entity
    // the project (as the seed registers every project document, O-08's Evidence). That is a type that does not match its
    // entity, which CF-MNY-09's fix may refuse (rule 26), so this setup is made only while CF-MNY-09 is open.
    const seedWay = isOpen('CF-MNY-09');
    // no project id on them is the setup O-08 logs, and a scoped login cannot file one that way (ADR-0018): the accounts
    // login reaches every project and holds the upload
    const filer = asApi(userOf(tenant, 'accountant'));
    if (seedWay) {
      await uploadDoc(filer, { fileName: GFC, bytes: pdf(30_000, 'T-JRN-088:gfc'), entityType: 'drawing', entityId: projectId });
      await uploadDoc(filer, { fileName: AGREEMENT, bytes: pdf(20_000, 'T-JRN-088:agreement'), entityType: 'agreement', entityId: projectId });
    } else {
      // UNOBSERVED: with CF-MNY-09 fixed, O-08's setup (files of other entity types filed against a project id) cannot be
      // made through any surface that is known, so the drawing's file (T-JRN-089 needs it) is registered as the project's own
      // document, which lists on the tab whether or not O-08 is fixed, and the agreement is not registered.
      await uploadDoc(filer, { fileName: GFC, bytes: pdf(30_000, 'T-JRN-088:gfc'), entityType: 'project', entityId: projectId });
    }
    const held = await db.many(
      `SELECT file_name, entity_type, project_id::text AS project_id FROM workflow.documents WHERE tenant_id = $1 AND entity_id = $2 ORDER BY file_name`,
      [tenant.id, projectId],
    );
    // the vault rows exist
    expect(held.map((r) => [r['file_name'], r['entity_type']])).toEqual(
      seedWay
        ? [
            [AGREEMENT, 'agreement'],
            [GFC, 'drawing'],
            [SHEET, 'project'],
          ]
        : [
            [GFC, 'project'],
            [SHEET, 'project'],
          ],
    );
    const page = await asUser(userOf(tenant, 'manager'));
    await open(page, projectVault(projectId));
    await expect(page.locator('main header.pgh')).toContainText('JAL-01');
    const listed = (await listedNames(page)).sort();
    if (!seedWay) {
      expect(held.map((r) => r['project_id'])).toEqual([projectId, projectId]);
      expect(listed).toEqual([GFC, SHEET].sort());
      return;
    }
    await bugOnPage(page, 'O-08', {
      symptom: async () => {
        // `project_id` is set only for entity type `project` (`services/workflow/src/application/documents.ts:294`), and the
        // tab lists only the file that carries it
        expect(held.map((r) => r['project_id'])).toEqual([null, null, projectId]);
        expect(listed).toEqual([SHEET]);
      },
      fixed: async () => {
        expect(listed).toEqual([AGREEMENT, GFC, SHEET].sort());
      },
    });
  });

  test('T-JRN-089 · JX.3 A drawing\'s file cannot be opened', { tag: ['@bug'] }, async ({ asUser }) => {
    const gfc = (await docsNamed(tenant, GFC))[0];
    if (gfc === undefined) throw new Error('T-JRN-088 registered the drawing file');
    const no = 'A-101';
    expectStatus(
      await asApi(userOf(tenant, 'engineer')).post<{ id: string }>(`/api/v1/projects/${projectId}/drawings`, {
        projectId,
        drawingNo: no,
        title: 'Ground floor plan, reflected ceiling',
        category: 'interior',
        revision: 'Rev 2',
        documentId: gfc.id,
      }),
      201,
      `issue drawing ${no}`,
    );
    expect(await db.value(`SELECT document_id::text FROM projects.gfc_drawings WHERE tenant_id = $1 AND project_id = $2 AND drawing_no = $3`, [tenant.id, projectId, no])).toBe(gfc.id);
    const page = await asUser(userOf(tenant, 'manager'));
    // the File column is priority 3: hidden between 520 and 1100 px (CF-RG-35)
    await wide(page);
    await open(page, drawingsOf(projectId));
    await expect(page.locator('main h1')).toContainText('Drawings');
    const cell = page.locator('main table.tbl tbody tr').filter({ has: page.locator('td[data-p="1"]', { hasText: new RegExp(`^${no}$`) }) }).locator('td[data-label="File"]');
    await expect(cell).toHaveCount(1);
    const opens = async (): Promise<void> => {
      const file = await captureDownload(page, () => cell.getByRole('link').click());
      expect(file.suggestedName).toBe(GFC);
      expect(file.sha256).toBe(gfc.checksum);
    };
    await bugOnPage(page, 'O-09', {
      symptom: async () => {
        await expect(cell).toHaveText('in the vault');
        await expect(cell.getByRole('link')).toHaveCount(0);
      },
      fixed: opens,
    });
  });

  test('T-JRN-090 · JX.4 Orders and Stock sit under Build, with no Procurement head', { tag: ['@bug'] }, async ({ asUser }) => {
    const page = await asUser(userOf(tenant, 'proc'));
    await open(page, `/projects/${projectId}`);
    const projectMenu = await readMenu(page);
    await open(page, '/');
    const firmMenu = await readMenu(page);
    await bugOnPage(page, 'CF-TST-05', {
      symptom: async () => {
        // Plan deviation (exact list): proc holds no `operations`, so Site is never drawn for proc (as T-PO-110, T-SHELL-038).
        expect(projectMenu).toContain('Build (BOQ, Takeoff, Orders, Recce, Stock)');
        expect(firmMenu).toContain('Buying (Orders, Vendors, Agreed rates, Stock)');
        expect(firmMenu.some((m) => m.startsWith('Procurement'))).toBe(false);
      },
      fixed: async () => {
        expect(firmMenu).toContain('Procurement (Orders, Stock, Vendors, Agreed rates)');
        const projectHead = projectMenu.find((m) => m.startsWith('Procurement ('));
        expect(projectHead).toBeDefined();
        for (const entry of ['Orders', 'Plan', 'Stock']) expect(projectHead).toContain(entry);
        expect(projectMenu.some((m) => /^Build \(.*Orders/.test(m))).toBe(false);
      },
    });
  });
});
