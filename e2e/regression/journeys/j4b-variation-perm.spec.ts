import { test, expect } from '../support/fixtures';
import { expectNotThrottled } from '../support/throttle';
import type { Tenant } from '../support/tenants';
import {
  card,
  coPath,
  decideForm,
  fillDecision,
  listCOs,
  pagePath,
  raiseCO,
  statValue,
  submitAndWait,
  submitCO,
  type ChangeOrderWire,
} from '../variations/_helpers';
import { PROVISION, asApi, bugJoint, journeyTenant, projectAt, userOf } from './_helpers';
import { changeOrderRowById } from './_helpers-j3j4';

/**
 * J4.5b (T-JRN-091): any staff login, sales included, can record a client's approval. A tenant of its own
 * (`rg-jrn-var-perm-…`), a project, and two variations sent to the client: one for the site login's form, one for its
 * direct API call, so neither call can find the other's work already done.
 */

const SIGNED_BY = 'Client MD';

let tenant: Tenant;
let project: { id: string };
let viaForm: ChangeOrderWire;
let viaApi: ChangeOrderWire;

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  // site: a staff login that reaches Variations (`change_orders`) without `record_client_decision` (sales no longer
  // reaches them at all since N-06, so it would be refused by the module, not by the power under test)
  tenant = await journeyTenant('var-perm', ['admin', 'site']);
  const p = await projectAt(tenant, { code: 'VPM-01', name: 'Vidyut Parishkar fit-out', clientName: 'Vidyut Parishkar Pvt Ltd', originalValue: '1200000000' });
  project = { id: p.id };
  const admin = asApi(userOf(tenant, 'admin'));
  viaForm = await submitCO(admin, await raiseCO(admin, p.id, { number: 'CO-91A', title: 'Additional glass partition, MD cabin', costImpact: '4720000' }));
  viaApi = await submitCO(admin, await raiseCO(admin, p.id, { number: 'CO-91B', title: 'Additional glass partition, pantry', costImpact: '4720000' }));
});

test('T-JRN-091 · J4.5b Any staff login, sales included, can record a client\'s approval', { tag: ['@bug'] }, async ({ asUser }) => {
  expect([viaForm.version, viaApi.version]).toEqual([2, 2]);
  const page = await asUser(userOf(tenant, 'site'));
  await page.goto(pagePath(project.id));
  // `count()` does not wait: the page and the card must have rendered before "no form" can mean anything (an alert would
  // not do: it is a refusal or a crash, not the card)
  await expect(page.getByRole('heading', { level: 1, name: 'Variations', exact: true })).toBeVisible();
  await expect(card(page, 'CO-91A')).toHaveCount(1);
  const formShown = (await card(page, 'CO-91A').getByRole('button', { name: 'Record the decision' }).count()) === 1;
  if (formShown) {
    const form = await decideForm(page, 'CO-91A');
    await fillDecision(form, 'approve', SIGNED_BY);
    await submitAndWait(page, form.getByRole('button', { name: 'Record the decision' }));
  }
  const res = await asApi(userOf(tenant, 'site')).post<{ state?: string; code?: string }>(`${coPath(project.id)}/${viaApi.id}/decide`, {
    decision: 'approve',
    signedBy: SIGNED_BY,
    expectedVersion: 2,
  });
  await expectNotThrottled(page);
  const a = await changeOrderRowById(tenant, viaForm.id);
  const b = await changeOrderRowById(tenant, viaApi.id);

  // rule 24: RPT-C-28 and RPT-B-1 can each introduce the refusal (N-01 does not bear: `site` holds `change_orders`), so
  // today's exact answer holds only while both are open; once any closes, only what every fix shares (the refusal is a 403 FORBIDDEN and nothing was
  // written); the wording and where the refusal is drawn wait for the fix
  const refusedShared = async (): Promise<void> => {
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('FORBIDDEN');
    expect([b['state'], b['version'], b['decided_by']]).toEqual(['pending_client', 2, null]);
    expect([a['state'], a['version'], a['decided_by']]).toEqual(['pending_client', 2, null]);
  };
  await bugJoint(['RPT-C-28', 'RPT-B-1'], {
    today: async () => {
      expect(formShown).toBe(true);
      await expect(card(page, 'CO-91A').locator('.pill')).toHaveText('Signed off');
      expect([a['state'], a['version'], a['decided_by']]).toEqual(['client_approved', 3, SIGNED_BY]);
      await page.reload();
      await expect(card(page, 'CO-91A').locator('.pill')).toHaveText('Signed off');
      expect(res.status).toBe(200);
      expect(res.body.state).toBe('client_approved');
      expect([b['state'], b['version'], b['decided_by']]).toEqual(['client_approved', 3, SIGNED_BY]);
      // both approvals raise the contract: 1,20,00,000 + 47,200 + 47,200
      expect((await listCOs(asApi(userOf(tenant, 'admin')), project.id)).contract.current).toBe('1209440000');
      await expect(statValue(page, 'Contract, with signed-off variations')).toHaveText('₹1,20,94,400.00');
    },
    shared: refusedShared,
    fixed: async () => {
      await refusedShared();
      expect(formShown).toBe(false);
    },
  });
});
