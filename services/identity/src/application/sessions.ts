import { createHash, randomBytes } from 'node:crypto';
import type { TxLike } from './authz.js';

/**
 * The session a browser holds (RPT-B-2; `packages/contracts/src/session.ts`). The
 * table is reachable only through the functions of migration 0127, so these work
 * on a connection with no tenant context, which is what a sign-in has.
 */

/** A working day, and no longer. The cookie runs out at the same moment. */
export const SESSION_SECONDS = 60 * 60 * 8;

function hashOf(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

export async function openSession(
  tx: TxLike,
  externalId: string,
): Promise<{ readonly token: string; readonly expiresAt: string }> {
  const token = `ses_${randomBytes(32).toString('base64url')}`;
  const [row] = await tx.query<{ expires_at: Date }>('SELECT identity.open_session($1, $2, $3) AS expires_at', [
    hashOf(token),
    externalId,
    SESSION_SECONDS,
  ]);
  if (row === undefined) throw new Error('open_session returned nothing');
  return { token, expiresAt: new Date(row.expires_at).toISOString() };
}

/** Whose session this is, or null when it is unknown, ended or out of time. */
export async function sessionExternalId(tx: TxLike, token: string): Promise<string | null> {
  const [row] = await tx.query<{ external_id: string | null }>('SELECT identity.session_external_id($1) AS external_id', [hashOf(token)]);
  return row?.external_id ?? null;
}

export async function closeSession(tx: TxLike, token: string): Promise<void> {
  await tx.query('SELECT identity.close_session($1)', [hashOf(token)]);
}

/** Every session of one person: they have been disabled, and a copy of any cookie stops working now. */
export async function closeSessionsOf(tx: TxLike, externalId: string): Promise<void> {
  await tx.query('SELECT identity.close_sessions_of($1)', [externalId]);
}
