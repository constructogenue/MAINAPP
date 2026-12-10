import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type { TenantContext } from '@cog/contracts';
import {
  clientStatus,
  createClientInput,
  updateClientInput,
} from '@cog/contracts';
import { tenantOf, txOf, requestIdFor } from '@cog/service-kit';
import { createClient, deleteClient, getClient, listClients, updateClient, ClientInUse } from '../application/clients.js';
import type { TxLike } from '../application/boq-writes.js';

const uuidParam = z.uuid();

function validationFailed(c: Context, error: z.ZodError) {
  return c.json(
    {
      code: 'VALIDATION_FAILED',
      message: error.issues[0]?.message ?? 'Invalid input',
      details: error.issues.map((i) => ({ path: i.path.join('.'), reason: i.message })),
      requestId: requestIdFor(c),
    },
    400,
  );
}

export interface ClientRoutesOptions {
  readonly allocateCustomerNumber?: (tx: TxLike, ctx: TenantContext) => Promise<string>;
}

export function clientRoutes(options: ClientRoutesOptions = {}): Hono {
  const app = new Hono();

  app.get('/', async (c) => {
    const tx = txOf(c);
    const statusRaw = c.req.query('status');
    const status = statusRaw && clientStatus.safeParse(statusRaw).success ? statusRaw : undefined;
    const q = c.req.query('q');
    const limit = Number(c.req.query('limit') ?? '50') || 50;
    const offset = Number(c.req.query('offset') ?? '0') || 0;
    return c.json(await listClients(tx, { status, q, limit, offset }));
  });

  app.post('/', async (c) => {
    const parsed = createClientInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return validationFailed(c, parsed.error);
    const tx = txOf(c);
    const ctx = tenantOf(c);
    const created = await createClient(
      tx,
      ctx.tenantId,
      parsed.data,
      options.allocateCustomerNumber ? () => options.allocateCustomerNumber!(tx, ctx) : undefined,
    );
    return c.json(created, 201);
  });

  app.get('/:clientId', async (c) => {
    const idCheck = uuidParam.safeParse(c.req.param('clientId'));
    if (!idCheck.success) return validationFailed(c, idCheck.error);
    const detail = await getClient(txOf(c), idCheck.data);
    if (!detail) {
      return c.json({ code: 'NOT_FOUND', message: 'Client not found.', requestId: requestIdFor(c) }, 404);
    }
    return c.json(detail);
  });

  app.patch('/:clientId', async (c) => {
    const idCheck = uuidParam.safeParse(c.req.param('clientId'));
    if (!idCheck.success) return validationFailed(c, idCheck.error);
    const parsed = updateClientInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return validationFailed(c, parsed.error);
    const updated = await updateClient(txOf(c), idCheck.data, parsed.data);
    if (!updated) {
      return c.json({ code: 'NOT_FOUND', message: 'Client not found.', requestId: requestIdFor(c) }, 404);
    }
    return c.json(updated);
  });

  app.delete('/:clientId', async (c) => {
    const idCheck = uuidParam.safeParse(c.req.param('clientId'));
    if (!idCheck.success) return validationFailed(c, idCheck.error);
    try {
      const removed = await deleteClient(txOf(c), idCheck.data);
      if (!removed) {
        return c.json({ code: 'NOT_FOUND', message: 'Client not found.', requestId: requestIdFor(c) }, 404);
      }
      return c.body(null, 204);
    } catch (err) {
      if (err instanceof ClientInUse) {
        return c.json({ code: 'CONFLICT', message: err.message, requestId: requestIdFor(c) }, 409);
      }
      throw err;
    }
  });

  return app;
}
