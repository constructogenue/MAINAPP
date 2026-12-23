import { redirect } from 'next/navigation';
import { API_ROUTES } from '@cog/contracts';
import { load } from '@cog/design-system';
import { apiAsCaller } from '../lib/api';
import { currentCredential } from '../lib/session';

export const dynamic = 'force-dynamic';

export default async function HomePage(): Promise<never> {
  if ((await currentCredential()) === null) redirect('/sign-in');
  const me = await load(await apiAsCaller(), API_ROUTES.myEntitlements, {});
  if (me.kind === 'refused') redirect('/sign-in');
  if (me.kind === 'ok' && me.data.modules.includes('hrms')) {
    redirect('/admin');
  }
  redirect('/me');
}
