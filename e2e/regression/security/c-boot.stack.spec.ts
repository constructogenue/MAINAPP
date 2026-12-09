import { test, expect } from '../support/fixtures';
import { bug } from '../support/known-bugs';
import { api } from '../support/api';
import { altApi, OPERATOR, type AltApi } from './_helpers-c';

/**
 * The API refusing to boot (T-SEC-260, T-SEC-261, T-ADM-057): a one-off container of the review runtime API image on port
 * 4090 with other settings (`altApi`, plan line ~46), started from the test and ALWAYS removed in `finally`.
 * Project `stack`: it publishes a port and runs docker, so it is not run beside the api project.
 */

/** The container's own boot: nothing is built (the review image exists), so a minute is its worst case. */
const BOOT_WAIT_MS = 90_000;

test('T-SEC-260 · AUTH_PROVIDER=workos refuses to boot', { tag: ['@bug'] }, async () => {
  // a container start and a boot, on top of the default: this is the row's own work, not slack for a failure
  test.setTimeout(test.info().timeout + BOOT_WAIT_MS + 30_000);
  let alt: AltApi | undefined;
  try {
    // Synthetic WorkOS settings. `verify.ts` reads none today (the adapter is cold), so these names are the
    // WorkOS SDK's own (client id, API key); a real wiring that wants others must refuse naming what is missing.
    alt = await altApi({ AUTH_PROVIDER: 'workos', WORKOS_CLIENT_ID: 'client_synthetic_regress', WORKOS_API_KEY: 'sk_synthetic_regress_not_a_key' }, 't260');
    const outcome = await alt.outcome(BOOT_WAIT_MS);
    await bug('RPT-E-2', {
      symptom: async () => {
        expect(outcome.kind, 'the container exits').toBe('exited');
        if (outcome.kind !== 'exited') return;
        expect(outcome.code, 'with a non-zero status').not.toBe(0);
        expect(outcome.logs).toContain('AUTH_PROVIDER=workos is not wired yet');
      },
      fixed: async () => {
        // a correct, fail-closed wiring either boots with these settings and answers /healthz (kind 'up') or refuses
        // naming a WorkOS setting it lacks; neither may say "not wired yet"
        expect(outcome.logs).not.toContain('not wired yet');
        if (outcome.kind === 'exited') {
          expect(outcome.code, 'a refusal exits non-zero').not.toBe(0);
          expect(outcome.logs, 'and names the WorkOS setting it lacks').toMatch(/WORKOS_[A-Z_]+/);
        } else {
          expect(outcome.kind).toBe('up');
        }
      },
    });
  } finally {
    await alt?.stop();
  }
});

test('T-SEC-261 · AUTH_PROVIDER=local refuses NODE_ENV=production', async () => {
  test.setTimeout(test.info().timeout + BOOT_WAIT_MS + 30_000);
  let alt: AltApi | undefined;
  try {
    alt = await altApi({ AUTH_PROVIDER: 'local', NODE_ENV: 'production' }, 't261');
    const outcome = await alt.outcome(BOOT_WAIT_MS);
    expect(outcome.kind, `the container exits (log: ${outcome.logs.slice(-300)})`).toBe('exited');
    if (outcome.kind !== 'exited') return;
    expect(outcome.code, 'with a non-zero status').not.toBe(0);
    // names the rule
    expect(outcome.logs).toContain('the local identity provider must never be used in production');
  } finally {
    await alt?.stop();
  }
});

test('T-ADM-057 · The operator is identified by an external id alone', { tag: ['@bug'] }, async ({ tenant }) => {
  // a container start and a boot, on top of the default: this is the row's own work, not slack for a failure
  test.setTimeout(test.info().timeout + BOOT_WAIT_MS + 30_000);
  // On a shared key every holder could type the operator's address, so the API does not come up with the console on.
  // The key is made up here; nothing is ever signed in with it.
  let alt: AltApi | undefined;
  try {
    alt = await altApi({ AUTH_PROVIDER: 'test-key', AUTH_TEST_KEY: 'synthetic-regression-shared-key-0123456789', VERCEL: '1', PLATFORM_CONSOLE: 'on' }, 'a057');
    const outcome = await alt.outcome(BOOT_WAIT_MS);
    await bug('RPT-C-2', {
      symptom: async () => {
        expect(outcome.kind, `the console comes up on a shared key (log: ${outcome.logs.slice(-300)})`).toBe('up');
      },
      fixed: async () => {
        expect(outcome.kind, `the container exits (log: ${outcome.logs.slice(-300)})`).toBe('exited');
        if (outcome.kind !== 'exited') return;
        expect(outcome.code, 'with a non-zero status').not.toBe(0);
        expect(outcome.logs).toContain('PLATFORM_CONSOLE=on is refused under AUTH_PROVIDER=test-key');
      },
    });
  } finally {
    await alt?.stop();
  }

  // On the local provider, which is review mode's, the address alone stays the operator until the operator has an
  // identity-provider connection of its own (RPT-C-10, held for a real sign-in)
  const bare = api(OPERATOR);
  const whoami = await bare.get<{ kind?: string }>('/platform/v1/whoami');
  // the export half of "can provision and export any tenant" (provisioning is not spent here: its budget is shared)
  const exported = await bare.post(`/platform/v1/tenants/${tenant.id}/exports`);
  await bug('RPT-C-10', {
    symptom: async () => {
      expect(whoami.status).toBe(200);
      expect(whoami.body.kind).toBe('platform');
      expect(exported.status).toBe(202);
    },
    fixed: async () => {
      expect(whoami.status).toBe(403);
      expect(exported.status).toBe(403);
    },
  });
});
