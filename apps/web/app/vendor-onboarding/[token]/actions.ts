'use server';

import { failed, optionalText, succeeded, text, type ActionState } from '@cog/design-system';
import { apiBaseUrl } from '../../../lib/api';

/** Submit the public self-serve vendor onboarding form to the host API. */
export async function submitVendorOnboarding(
  token: string,
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  const code = text(form, 'code');
  const name = text(form, 'name');
  if (code.length === 0 || name.length === 0) {
    return failed('Both vendor code and legal name are required.');
  }

  const optional = (field: string): Record<string, string> =>
    optionalText(form, field) === undefined ? {} : { [field]: text(form, field) };

  try {
    const res = await fetch(`${apiBaseUrl()}/invite/v1/vendor-onboarding`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token,
        code,
        name,
        ...optional('gstin'),
        ...optional('pan'),
        ...optional('email'),
        ...optional('phone'),
        ...optional('address'),
      }),
    });
    const data = (await res.json().catch(() => ({}))) as {
      name?: string;
      error?: { message?: string };
    };
    if (!res.ok) {
      return failed(data.error?.message ?? 'Could not complete registration. Check the details and try again.');
    }
    return succeeded(`${data.name ?? name} has been registered. You may close this page.`);
  } catch {
    return failed('The registration service could not be reached. Please try again.');
  }
}
