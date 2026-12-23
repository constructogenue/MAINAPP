import type { ReactNode } from 'react';
import { revalidatePath } from 'next/cache';
import { API_ROUTES } from '@cog/contracts';
import { load } from '@cog/design-system';
import { apiAsCaller } from '../../lib/api';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Notifications · HRMS' };

async function markAllRead(): Promise<void> {
  'use server';
  await load(await apiAsCaller(), API_ROUTES.markAllNotificationsRead, {});
  revalidatePath('/notifications');
}

export default async function NotificationsPage(): Promise<ReactNode> {
  const res = await load(await apiAsCaller(), API_ROUTES.notifications, {});
  const items = res.kind === 'ok' ? res.data.items : [];
  const unread = items.filter((n) => n.readAt === null).length;

  return (
    <div style={{ maxWidth: 840, margin: '0 auto', display: 'grid', gap: 14 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <div>
          <h1 style={{ margin: 0, fontSize: 22 }}>Notifications</h1>
          <p style={{ margin: '4px 0 0', fontSize: 13, color: '#52525b' }}>
            {unread > 0 ? `${unread} unread` : 'All caught up'}
          </p>
        </div>
        {unread > 0 ? (
          <form action={markAllRead}>
            <button
              type="submit"
              style={{
                padding: '7px 12px',
                borderRadius: 6,
                border: '1px solid #d4d4d8',
                background: '#fff',
                cursor: 'pointer',
                fontSize: 13,
              }}
            >
              Mark all read
            </button>
          </form>
        ) : null}
      </div>

      {items.length === 0 ? (
        <div style={{ background: '#fff', border: '1px solid #e4e4e7', borderRadius: 10, padding: 20, fontSize: 13, color: '#71717a' }}>
          No notifications for your account yet.
        </div>
      ) : (
        <div style={{ display: 'grid', gap: 8 }}>
          {items.map((n) => (
            <div
              key={n.id}
              style={{
                background: n.readAt === null ? '#fffbeb' : '#fff',
                border: '1px solid #e4e4e7',
                borderRadius: 10,
                padding: '12px 16px',
              }}
            >
              <div style={{ fontWeight: 600, fontSize: 14 }}>{n.summary}</div>
              {n.actor?.name ? (
                <div style={{ fontSize: 12, color: '#3f3f46', marginTop: 4 }}>
                  From: {n.actor.name}
                </div>
              ) : null}
              <div style={{ fontSize: 11, color: '#71717a', marginTop: 6 }}>
                {new Date(n.createdAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
