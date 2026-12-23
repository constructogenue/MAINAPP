import type { ReactNode } from 'react';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { API_ROUTES } from '@cog/contracts';
import { identifiesNobody, load } from '@cog/design-system';
import { apiAsCaller } from '../../lib/api';
import { currentCredential } from '../../lib/session';
import { signOut } from '../actions/session';

export async function HrmsShell({
  active,
  requireAdmin = false,
  children,
}: {
  active: 'me' | 'admin' | 'notifications';
  requireAdmin?: boolean;
  children: ReactNode;
}): Promise<ReactNode> {
  if ((await currentCredential()) === null) redirect('/sign-in');
  const client = await apiAsCaller();
  const [who, tenant, ent, inbox] = await Promise.all([
    load(client, API_ROUTES.whoami, {}),
    load(client, API_ROUTES.tenantSettings, {}),
    load(client, API_ROUTES.myEntitlements, {}),
    load(client, API_ROUTES.notifications, {}),
  ]);
  if (identifiesNobody(who)) redirect('/sign-in');

  const tenantName = tenant.kind === 'ok' ? tenant.data.legalName : 'HRMS Portal';
  const initials =
    tenantName
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((w) => w[0]?.toUpperCase() ?? '')
      .join('') || 'HR';
  const isHrAdmin = ent.kind === 'ok' && ent.data.modules.includes('hrms');
  const unread =
    inbox.kind === 'ok' ? inbox.data.items.filter((n) => n.readAt === null).length : 0;

  if (requireAdmin && !isHrAdmin) {
    redirect('/me');
  }

  return (
    <div style={{ minHeight: '100vh', display: 'flex', flexDirection: 'column' }}>
      <header
        style={{
          height: 54,
          background: '#18181b',
          color: '#fff',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '0 18px',
          gap: 12,
          position: 'sticky',
          top: 0,
          zIndex: 30,
        }}
      >
        <Link
          href={isHrAdmin ? '/admin' : '/me'}
          style={{ display: 'flex', alignItems: 'center', gap: 10, color: '#fff', textDecoration: 'none', minWidth: 0 }}
        >
          <span
            style={{
              width: 28,
              height: 28,
              borderRadius: 6,
              background: '#f59e0b',
              color: '#18181b',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontWeight: 800,
              fontSize: 11,
              flexShrink: 0,
            }}
          >
            {initials}
          </span>
          <span
            style={{
              fontWeight: 600,
              fontSize: 14,
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              maxWidth: 220,
            }}
          >
            {tenantName}
          </span>
        </Link>

        <nav style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Link
            href="/me"
            style={{
              padding: '6px 12px',
              borderRadius: 6,
              fontSize: 13,
              fontWeight: 500,
              color: active === 'me' ? '#18181b' : '#e4e4e7',
              background: active === 'me' ? '#fff' : 'transparent',
              textDecoration: 'none',
            }}
          >
            My HRMS
          </Link>
          {isHrAdmin ? (
            <Link
              href="/admin"
              style={{
                padding: '6px 12px',
                borderRadius: 6,
                fontSize: 13,
                fontWeight: 500,
                color: active === 'admin' ? '#18181b' : '#e4e4e7',
                background: active === 'admin' ? '#fff' : 'transparent',
                textDecoration: 'none',
              }}
            >
              HR Console
            </Link>
          ) : null}
          <Link
            href="/notifications"
            style={{
              padding: '6px 12px',
              borderRadius: 6,
              fontSize: 13,
              fontWeight: 500,
              color: active === 'notifications' ? '#18181b' : '#e4e4e7',
              background: active === 'notifications' ? '#fff' : 'transparent',
              textDecoration: 'none',
            }}
          >
            Notices{unread > 0 ? ` (${unread})` : ''}
          </Link>
          <form action={signOut}>
            <button
              type="submit"
              style={{
                padding: '6px 10px',
                borderRadius: 6,
                border: '1px solid #3f3f46',
                background: 'transparent',
                color: '#e4e4e7',
                fontSize: 12,
                cursor: 'pointer',
              }}
            >
              Sign out
            </button>
          </form>
        </nav>
      </header>

      <main style={{ flex: 1, padding: '16px 20px' }}>{children}</main>

      <footer
        style={{
          padding: '12px 16px 18px',
          textAlign: 'center',
          fontSize: 11,
          color: '#71717a',
          letterSpacing: '0.03em',
        }}
      >
        Powered by Construct-O-Genie
      </footer>
    </div>
  );
}
