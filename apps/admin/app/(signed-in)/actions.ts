'use server';

import { revalidatePath } from 'next/cache';
import { API_ROUTES, disableLoginInput } from '@cog/contracts';
import { failed, load, refused, succeeded, text, type ActionState } from '@cog/design-system';
import { apiAsCaller } from '../../lib/api';

/**
 * Creating an organisation.
 *
 * **This replaces `seed.mjs`**, which does the same five things by hand as the
 * migration role: a tenant row inside a tenant context, a first principal, the
 * lookup that makes them resolvable, a slug and an app origin. M6's done-when
 * is that onboarding is self-service with no SQL run by hand, and the reason
 * the script is not simply kept is stated there: if a development script and
 * the product provision differently, the one exercised daily stays correct, and
 * it is not the product's.
 *
 * A duplicate slug and a re-used administrator come back as the same refusal,
 * deliberately: a form that distinguishes them says whether an address is
 * already a user of this product somewhere.
 */
export async function provisionTenant(
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  const slug = text(form, 'slug').toLowerCase();
  const legalName = text(form, 'legalName');
  const appOrigin = text(form, 'appOrigin');
  const adminEmail = text(form, 'adminEmail');
  const adminExternalId = text(form, 'adminExternalId');

  if (
    slug.length === 0 ||
    legalName.length === 0 ||
    appOrigin.length === 0 ||
    adminEmail.length === 0 ||
    adminExternalId.length === 0
  ) {
    return failed('Every field is required. An organisation with no administrator has nobody who can sign in.');
  }

  const result = await load(await apiAsCaller(), API_ROUTES.provisionTenant, {
    body: { slug, legalName, appOrigin, adminEmail, adminExternalId },
  });
  if (result.kind !== 'ok') {
    // The refusal the provisioning log records, a slug or an administrator already in use, answers CONFLICT
    // (`tenancy.provision_tenant`, migration 0026): read the page again, so the list shows that attempt now (CF-PTL-11).
    // The host's other CONFLICTs (the attempt limit, a refusal raised by the function) record nothing, and a reread
    // costs them nothing: the session is live, and the form keeps its refusal and what was typed. A refusal of the
    // session or the role (401, 403) is not read again: the page would be drawn for a session that is gone, losing both
    // (T-NFR-066, N-12).
    if (result.kind === 'refused' && result.error.code === 'CONFLICT') revalidatePath('/');
    return refused(result);
  }

  revalidatePath('/');
  return succeeded(
    `${result.data.slug} created, with ${adminEmail} as its first administrator. ` +
      'They can sign in now.',
  );
}

/** Keep one login of an organisation out, at its request: the case a firm cannot do for itself. */
export async function disableTenantLogin(_previous: ActionState, form: FormData): Promise<ActionState> {
  const tenantId = text(form, 'loginTenantId');
  if (tenantId.length === 0) return failed('Choose an organisation.');
  const parsed = disableLoginInput.safeParse({ email: text(form, 'email') });
  if (!parsed.success) return failed('Give the address of the login to disable.');
  const result = await load(await apiAsCaller(), API_ROUTES.disableTenantLogin, { params: { tenantId }, body: parsed.data });
  if (result.kind !== 'ok') return refused(result);
  return succeeded(`${parsed.data.email} is disabled, and every session of theirs has ended. The organisation sees this on its activity log.`);
}

/** Set or clear an organisation's plan label. The platform principal is checked by the database. */
export async function setTenantPlan(_previous: ActionState, form: FormData): Promise<ActionState> {
  const tenantId = text(form, 'tenantId');
  if (tenantId.length === 0) return failed('Choose an organisation.');
  const plan = text(form, 'plan');
  const result = await load(await apiAsCaller(), API_ROUTES.setTenantPlan, {
    params: { tenantId },
    body: { plan: plan === '' ? null : plan },
  });
  if (result.kind !== 'ok') return refused(result);
  revalidatePath('/');
  return succeeded(plan === '' ? 'Plan cleared.' : `Plan set to ${plan}.`);
}
