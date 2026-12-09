import { randomUUID } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { HTTP_STATUS, issueConnectorKeyInput, type ConnectorKey } from '@cog/contracts';
import { tenantOf, txOf, requestIdFor } from '@cog/service-kit';
import { mintConnectorKey } from '@cog/tenancy';
import { auditRecord, insertAuditRecord } from '@cog/workflow';

/**
 * An organisation's Tally connector keys (RPT-A-3): listed, issued and revoked from Settings › Tally, by whoever holds
 * `manage_settings` (route-grants.ts; `app.ts` mounts the check). The key is minted here, its plaintext answered once and
 * never stored; the database keeps its prefix and SHA-256 through `tenancy.issue_connector_key` (migration 0161), within the
 * tenant the request set, and the runtime role still reads no key. Issuing and revoking go on the trail.
 */

type Row = {
  id: string;
  key_prefix: string;
  label: string;
  created_at: Date | string;
  expires_at: Date | string | null;
  revoked_at: Date | string | null;
};

const iso = (v: Date | string): string => (v instanceof Date ? v.toISOString() : v);

function toKey(r: Row): ConnectorKey {
  return {
    id: r.id,
    prefix: r.key_prefix,
    label: r.label,
    createdAt: iso(r.created_at),
    expiresAt: r.expires_at === null ? null : iso(r.expires_at),
    revokedAt: r.revoked_at === null ? null : iso(r.revoked_at),
  };
}

function refused(c: Context, status: 400 | 404, code: 'VALIDATION_FAILED' | 'NOT_FOUND', message: string): Response {
  return c.json({ code, message, requestId: requestIdFor(c) }, status);
}

export function connectorKeyRoutes(): Hono {
  const app = new Hono();

  app.get('/settings/connector-keys', async (c) => {
    const rows = await txOf(c).query<Row>('SELECT * FROM tenancy.list_connector_keys()');
    return c.json({ items: rows.map(toKey) });
  });

  app.post('/settings/connector-keys', async (c) => {
    const parsed = issueConnectorKeyInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return refused(c, HTTP_STATUS.VALIDATION_FAILED as 400, 'VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'That key was not issued.');
    }
    const minted = mintConnectorKey();
    const tx = txOf(c);
    const [row] = await tx.query<Row>('SELECT id, key_prefix, label, created_at, NULL::timestamptz AS expires_at, NULL::timestamptz AS revoked_at FROM tenancy.issue_connector_key($1, $2, $3, $4)', [
      randomUUID(),
      minted.prefix,
      minted.hash,
      parsed.data.label,
    ]);
    if (row === undefined) throw new Error('a connector key was not recorded');
    // the prefix only: it names the key on the trail, and the secret is nobody's to keep
    await insertAuditRecord(tx, auditRecord(tenantOf(c), { action: 'connector_key.issued', entityType: 'connector_key', entityId: row.id, after: { prefix: row.key_prefix, label: row.label } }));
    return c.json({ key: toKey(row), plaintext: minted.plaintext }, 201);
  });

  app.delete('/settings/connector-keys/:keyId', async (c) => {
    const keyId = c.req.param('keyId');
    if (!z.uuid().safeParse(keyId).success) return refused(c, HTTP_STATUS.NOT_FOUND as 404, 'NOT_FOUND', 'No such connector key.');
    const tx = txOf(c);
    // this organisation's keys only: another's is no key here
    const known = (await tx.query<Row>('SELECT * FROM tenancy.list_connector_keys()')).find((k) => k.id === keyId);
    if (known === undefined) return refused(c, HTTP_STATUS.NOT_FOUND as 404, 'NOT_FOUND', 'No such connector key.');
    const [answer] = await tx.query<{ revoked: boolean }>('SELECT tenancy.revoke_connector_key($1) AS revoked', [keyId]);
    const revoked = answer?.revoked === true;
    if (revoked) {
      await insertAuditRecord(tx, auditRecord(tenantOf(c), { action: 'connector_key.revoked', entityType: 'connector_key', entityId: keyId, before: { prefix: known.key_prefix } }));
    }
    return c.json({ revoked });
  });

  return app;
}
