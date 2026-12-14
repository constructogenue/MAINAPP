import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { tenantOf, txOf } from '@cog/service-kit';
import {
  listEscalationRules,
  listNotifications,
  listReportDistributions,
  runEscalationSweep,
  upsertEscalationRule,
  upsertReportDistribution,
  type TxLike,
} from '../application/escalations.js';

const db = (c: Context): TxLike => txOf(c) as unknown as TxLike;

export function escalationRoutes(): Hono {
  const app = new Hono();

  app.get('/escalations/rules', async (c) => {
    return c.json({ items: await listEscalationRules(db(c), tenantOf(c)) });
  });

  app.put('/escalations/rules', async (c) => {
    const body = z
      .object({
        eventKey: z.string().min(1),
        thresholdDays: z.number().int().min(0),
        recipientRole: z.string().min(1),
        notifyInApp: z.boolean().default(true),
        notifyEmail: z.boolean().default(true),
        enabled: z.boolean().default(true),
      })
      .parse(await c.req.json());
    return c.json(await upsertEscalationRule(db(c), tenantOf(c), body));
  });

  app.post('/escalations/sweep', async (c) => {
    return c.json(await runEscalationSweep(db(c), tenantOf(c)));
  });

  app.get('/notifications/deliveries', async (c) => {
    return c.json({ items: await listNotifications(db(c), c.req.query('recipient') || undefined) });
  });

  app.get('/report-distributions', async (c) => {
    return c.json({ items: await listReportDistributions(db(c), c.req.query('projectId') || undefined) });
  });

  app.post('/report-distributions', async (c) => {
    const body = z
      .object({
        projectId: z.string().uuid(),
        reportType: z.enum(['dpr', 'wpr', 'mpr', 'executive_summary']),
        audience: z.enum(['internal', 'client']),
        recipientEmails: z.array(z.string().email()),
        cadence: z.string().min(1),
        enabled: z.boolean().default(true),
      })
      .parse(await c.req.json());
    return c.json(await upsertReportDistribution(db(c), tenantOf(c), body), 201);
  });

  return app;
}
