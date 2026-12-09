import { runRow, test } from './_helpers-a';
import './_rows-a-identity-settings';

/** The tests of the rows in `_rows-a-identity-settings.ts` (plan 70, section (a)): the bodies live there so the route audit (T-SEC-134) can run them too. */

test('T-SEC-071 · POST /identity/invites: the administrator invites; zero-role and sales are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-071', sec));

test('T-SEC-072 · PUT /identity/roles/:roleKey/grants: the administrator sets a role\'s grants; zero-role and sales are refused', async ({ sec }) => runRow('T-SEC-072', sec));

test('T-SEC-073 · POST /identity/roles: the administrator adds a role; zero-role and sales are refused', async ({ sec }) => runRow('T-SEC-073', sec));

test('T-SEC-074 · DELETE /identity/roles/:roleKey: the administrator retires an unused role; zero-role and sales are refused', async ({ sec }) => runRow('T-SEC-074', sec));

// The plan has bug:CF-RG-04: the symptom is the old accepted write, and CF-RG-04 is fixed (not in OPEN_BUGS), so the fixed branch
// (403 in the guard's words, no rate recorded) runs.
test('T-SEC-075 · POST /finance/tax-rates: the administrator records a tax rate; zero-role and sales are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-075', sec));

test('T-SEC-076 · POST /shell/history: any staff login, zero-role included, writes only its own rows', async ({ sec }) => runRow('T-SEC-076', sec));

test('T-SEC-077 · PATCH /shell/preferences: any staff login, zero-role included, changes only its own row', async ({ sec }) => runRow('T-SEC-077', sec));

test('T-SEC-078 · POST /shell/views: own views for any staff; a shared view needs manage_settings', async ({ sec }) => runRow('T-SEC-078', sec));

test('T-SEC-079 · DELETE /shell/views/:viewId: a person deletes their own view; another person\'s own view and a shared view are refused', async ({ sec }) => runRow('T-SEC-079', sec));

test('T-SEC-080 · POST /records/:entityType/:entityId/comments: procurement comments on an order; zero-role and the designer are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-080', sec));

test('T-SEC-081 · POST /notifications/read-all: any staff login, zero-role included, marks only its own notifications read', async ({ sec }) => runRow('T-SEC-081', sec));

test('T-SEC-082 · POST /notifications/:id/read: a person reads their own notification; another person naming it changes nothing', async ({ sec }) => runRow('T-SEC-082', sec));

test('T-SEC-083 · PUT /settings/modules/:key: the administrator switches a module; zero-role and sales are refused', async ({ secSettings: sec }) => runRow('T-SEC-083', sec));

test('T-SEC-084 · PUT /settings/number-series/:moduleType: the administrator changes a numbering format; zero-role and sales are refused', async ({ secSettings: sec }) => runRow('T-SEC-084', sec));

test('T-SEC-085 · POST /settings/trade-packages: the administrator adds a trade package; zero-role and sales are refused', async ({ secSettings: sec }) => runRow('T-SEC-085', sec));

test('T-SEC-086 · PUT /settings/trade-packages/:tradePackageId: the administrator edits a trade package; zero-role and sales are refused', async ({ secSettings: sec }) => runRow('T-SEC-086', sec));

test('T-SEC-087 · PUT /settings/company: the administrator saves the company profile; zero-role and sales are refused', async ({ secSettings: sec }) => runRow('T-SEC-087', sec));

test('T-SEC-088 · PUT /settings/operational: the administrator saves the operational defaults; zero-role and sales are refused', async ({ secSettings: sec }) => runRow('T-SEC-088', sec));

test('T-SEC-089 · PUT /settings/terminology: the administrator saves the firm\'s words; zero-role and sales are refused', async ({ secSettings: sec }) => runRow('T-SEC-089', sec));

test('T-SEC-090 · PUT /settings/tax-setup: the administrator answers the tax questions; zero-role and sales are refused', async ({ secSettings: sec }) => runRow('T-SEC-090', sec));

test('T-SEC-091 · POST /settings/tax-setup/complete: the administrator completes the tax review; zero-role and sales are refused', async ({ secSettings: sec }) => runRow('T-SEC-091', sec));

test('T-SEC-092 · POST /settings/tax/statutory-values: the administrator loads the provisional values; zero-role and sales are refused', async ({ secSettings: sec }) => runRow('T-SEC-092', sec));

test('T-SEC-093 · POST /settings/client-accounts/:principalId/projects: the administrator links a client login to a project; zero-role and sales are refused', async ({ sec }) => runRow('T-SEC-093', sec));

test('T-SEC-094 · DELETE /settings/client-accounts/:principalId/projects/:projectId: the administrator revokes a client link; zero-role and sales are refused', async ({ sec }) => runRow('T-SEC-094', sec));

test('T-SEC-095 · POST /settings/vendor-accounts/:principalId/vendors: the administrator links a vendor login to a vendor; zero-role and sales are refused', async ({ sec }) => runRow('T-SEC-095', sec));

test('T-SEC-096 · DELETE /settings/vendor-accounts/:principalId/vendors/:vendorId: the administrator revokes a vendor link; zero-role and sales are refused', async ({ sec }) => runRow('T-SEC-096', sec));
