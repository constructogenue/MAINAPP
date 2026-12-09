import { createHash } from 'node:crypto';
import { test, expect } from '../support/fixtures';
import { uniqueName } from '../support/ids';
import { db } from '../support/db';
import { formHydrated } from '../support/hydration';
import { expectNotThrottled } from '../support/throttle';
import { expectOutsideRole } from '../support/reach';

/**
 * T-ADM-011b: Settings › Tally issues and revokes the organisation's connector keys (RPT-A-3), which the platform console
 * says an organisation does for itself (T-ADM-011). The page is `apps/web/app/(shell)/settings/tally/`, the keys are
 * `tenancy.connector_keys`. Driven as the organisation's administrator, who holds the settings permission.
 */

test('T-SET-267 · Settings › Tally: issue a key (shown once), see it listed after a reload, revoke it, see it revoked after a reload', async ({ tenant, as, testId }) => {
  // the run's own label: the tenant keeps the keys earlier runs issued, revoked
  const label = uniqueName('Tally PC', testId);
  const page = await as('admin');
  await page.goto('/settings/tally');
  await expectNotThrottled(page);
  const issue = page.locator('form').filter({ has: page.getByRole('button', { name: 'Issue a key', exact: true }) });
  await formHydrated(issue.getByRole('button', { name: 'Issue a key', exact: true }));
  await issue.getByLabel('Label').fill(label);
  await issue.getByRole('button', { name: 'Issue a key', exact: true }).click();

  // the key is in the answer, once: its prefix and its plaintext
  const said = issue.locator('.notice');
  await expect(said).toHaveText(/^Key [A-Za-z0-9]+ issued\. Copy it now, into the connector's set-up; it is not shown again: cog_ck_\S+$/);
  const [, prefix, plaintext] = /^Key (\S+) issued\. Copy it now, into the connector's set-up; it is not shown again: (\S+)$/.exec(((await said.textContent()) ?? '').trim()) ?? [];
  // eight letters and digits, as `tenancy.issue_connector_key` holds a prefix to (migration 0161)
  expect(prefix, 'the prefix the sentence names').toMatch(/^[A-Za-z0-9]{8}$/);
  expect(plaintext?.startsWith(`cog_ck_${String(prefix)}_`), 'the plaintext carries the prefix it was named by').toBe(true);

  // the write landed: a live key of this organisation with this label, and the plaintext is not what is stored
  const stored = await db.one(
    `SELECT key_prefix, label, revoked_at IS NULL AS live, encode(key_hash, 'hex') AS hash_hex FROM tenancy.connector_keys WHERE tenant_id = $1 AND label = $2`,
    [tenant.id, label],
  );
  expect(stored).toMatchObject({ key_prefix: prefix, label, live: true });
  // what is kept is the key's SHA-256 and nothing else of it: the connector's key is checked against that hash
  expect(stored['hash_hex'], 'only the hash of the key is kept').toBe(createHash('sha256').update(String(plaintext), 'utf8').digest('hex'));

  // listed after a reload, live, and the plaintext is gone from the page
  await page.reload();
  const row = page.locator('table.tbl tbody tr').filter({ hasText: label });
  await expect(row).toHaveCount(1);
  await expect(row.locator('code')).toHaveText(`cog_ck_${String(prefix)}_…`);
  await expect(row.locator('.pill')).toHaveText('Live');
  // read once the page has replaced its loading view, or the absence below is the skeleton's
  await expect(page.locator('[aria-busy="true"]:visible'), 'the page, not its loading view').toHaveCount(0);
  expect(await page.locator('main').innerText(), 'a key is shown once').not.toContain(String(plaintext));

  // revoke it: the page asks first, naming the key
  await row.getByRole('button', { name: 'Revoke', exact: true }).click();
  const ask = page.getByRole('alertdialog');
  await expect(ask.getByRole('heading')).toHaveText(`Revoke key ${String(prefix)}?`);
  await expect(ask).toContainText('The connector holding it is refused from its next call, and the key cannot be used again.');
  await ask.getByRole('button', { name: 'Revoke', exact: true }).click();
  await expect(row.locator('.pill')).toHaveText(/^Revoked /);
  expect(await db.value(`SELECT revoked_at IS NOT NULL FROM tenancy.connector_keys WHERE tenant_id = $1 AND label = $2`, [tenant.id, label])).toBe(true);

  // and after a reload: revoked, with nothing left to press
  await page.reload();
  const after = page.locator('table.tbl tbody tr').filter({ hasText: label });
  await expect(after.locator('.pill')).toHaveText(/^Revoked /);
  await expect(after.getByRole('button', { name: 'Revoke', exact: true })).toHaveCount(0);
  await expectNotThrottled(page);

  // a role without the settings permission is refused the page, with nothing to issue or revoke (the API refuses it too:
  // T-SEC-287)
  const proc = await as('proc');
  await proc.goto('/settings/tally');
  await expectOutsideRole(proc, 'Refused');
  await expect(proc.getByRole('button', { name: 'Issue a key', exact: true })).toHaveCount(0);
  await expect(proc.getByRole('button', { name: 'Revoke', exact: true })).toHaveCount(0);
});
