import { randomUUID } from 'node:crypto';
import type { TenantContext } from '@cog/contracts';

export interface TxLike {
  query<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]>;
}

const DEFAULT_RULES = [
  { eventKey: 'activity_assigned', thresholdDays: 0, recipientRole: 'responsible_employee' },
  { eventKey: 'deadline_approaching', thresholdDays: 2, recipientRole: 'responsible_employee' },
  { eventKey: 'activity_overdue', thresholdDays: 1, recipientRole: 'reporting_manager' },
  { eventKey: 'delay_gt_2d', thresholdDays: 2, recipientRole: 'department_head' },
  { eventKey: 'delay_gt_5d', thresholdDays: 5, recipientRole: 'project_head' },
  { eventKey: 'critical_milestone_at_risk', thresholdDays: 0, recipientRole: 'management' },
  { eventKey: 'missing_dpr', thresholdDays: 1, recipientRole: 'responsible_employee' },
] as const;

export async function listEscalationRules(tx: TxLike, ctx?: TenantContext) {
  let rows = await tx.query<{
    id: string;
    eventKey: string;
    thresholdDays: number;
    recipientRole: string;
    notifyInApp: boolean;
    notifyEmail: boolean;
    enabled: boolean;
  }>(
    `SELECT id, event_key AS "eventKey", threshold_days AS "thresholdDays",
            recipient_role AS "recipientRole", notify_in_app AS "notifyInApp",
            notify_email AS "notifyEmail", enabled
       FROM workflow.escalation_rules
      ORDER BY threshold_days ASC, event_key ASC`,
  );
  if (rows.length === 0 && ctx) {
    for (const r of DEFAULT_RULES) {
      await tx.query(
        `INSERT INTO workflow.escalation_rules (tenant_id, id, event_key, threshold_days, recipient_role)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (tenant_id, event_key, recipient_role) DO NOTHING`,
        [ctx.tenantId, randomUUID(), r.eventKey, r.thresholdDays, r.recipientRole],
      );
    }
    rows = await tx.query(
      `SELECT id, event_key AS "eventKey", threshold_days AS "thresholdDays",
              recipient_role AS "recipientRole", notify_in_app AS "notifyInApp",
              notify_email AS "notifyEmail", enabled
         FROM workflow.escalation_rules
        ORDER BY threshold_days ASC, event_key ASC`,
    );
  }
  return rows;
}

export async function upsertEscalationRule(
  tx: TxLike,
  ctx: TenantContext,
  input: {
    eventKey: string;
    thresholdDays: number;
    recipientRole: string;
    notifyInApp: boolean;
    notifyEmail: boolean;
    enabled: boolean;
  },
) {
  const rows = await tx.query(
    `INSERT INTO workflow.escalation_rules
       (tenant_id, id, event_key, threshold_days, recipient_role, notify_in_app, notify_email, enabled)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (tenant_id, event_key, recipient_role)
     DO UPDATE SET threshold_days = EXCLUDED.threshold_days,
                   notify_in_app = EXCLUDED.notify_in_app,
                   notify_email = EXCLUDED.notify_email,
                   enabled = EXCLUDED.enabled,
                   updated_at = now()
     RETURNING id, event_key AS "eventKey", threshold_days AS "thresholdDays", recipient_role AS "recipientRole", enabled`,
    [ctx.tenantId, randomUUID(), input.eventKey, input.thresholdDays, input.recipientRole, input.notifyInApp, input.notifyEmail, input.enabled],
  );
  return rows[0];
}

export async function dispatchNotification(
  tx: TxLike,
  ctx: TenantContext,
  input: {
    dedupKey: string;
    channel: 'in_app' | 'email';
    recipient: string;
    recipientPrincipalId?: string | null;
    subject: string;
    entityType?: string;
    entityId?: string;
    linkPath?: string;
  },
) {
  // Never mark an unconfigured email transport as 'sent'
  const deliveryStatus = input.channel === 'in_app' && input.recipientPrincipalId ? 'sent' : 'queued';
  const rows = await tx.query<{ id: string }>(
    `INSERT INTO workflow.notification_deliveries
       (tenant_id, id, dedup_key, channel, recipient, subject, link_path, status, attempts, sent_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1, CASE WHEN $8 = 'sent' THEN now() ELSE NULL END)
     ON CONFLICT (tenant_id, dedup_key, channel, recipient) DO NOTHING
     RETURNING id`,
    [ctx.tenantId, randomUUID(), input.dedupKey, input.channel, input.recipient, input.subject, input.linkPath ?? '', deliveryStatus],
  );
  if (rows.length > 0 && input.channel === 'in_app' && input.recipientPrincipalId) {
    await tx.query(
      `INSERT INTO workflow.notifications
         (tenant_id, id, recipient_id, kind, summary, entity_type, entity_id, actor_id)
       VALUES ($1, gen_random_uuid(), $2, 'approval_requested', $3, $4, $5, $6)`,
      [
        ctx.tenantId,
        input.recipientPrincipalId,
        input.subject.slice(0, 500),
        input.entityType ?? 'project',
        input.entityId ?? ctx.tenantId,
        ctx.principal.id,
      ],
    );
  }
  return { delivered: rows.length > 0, status: deliveryStatus };
}

export async function listNotifications(tx: TxLike, recipient?: string) {
  return tx.query(
    `SELECT id, dedup_key AS "dedupKey", channel, recipient, subject,
            link_path AS "linkPath", status, created_at::text AS "createdAt"
       FROM workflow.notification_deliveries
      WHERE ($1::text IS NULL OR recipient = $1::text)
      ORDER BY created_at DESC
      LIMIT 50`,
    [recipient ?? null],
  );
}

export async function runEscalationSweep(tx: TxLike, ctx: TenantContext) {
  const rules = await listEscalationRules(tx, ctx);
  const delayed = await tx.query<{
    id: string;
    project_id: string;
    activity_code: string;
    name: string;
    delay_days: number;
    is_critical: boolean;
    is_milestone: boolean;
    emp_email: string | null;
    emp_principal_id: string | null;
    mgr_email: string | null;
    mgr_principal_id: string | null;
    department_name: string;
  }>(
    `SELECT a.id, a.project_id, a.activity_code, a.name, a.delay_days, a.is_critical, a.is_milestone,
            e.work_email AS emp_email, e.principal_id AS emp_principal_id,
            m.work_email AS mgr_email, m.principal_id AS mgr_principal_id, a.department_name
       FROM projects.schedule_activities a
       LEFT JOIN hrms.employees e ON e.tenant_id = a.tenant_id AND e.id = a.primary_employee_id
       LEFT JOIN hrms.employees m ON m.tenant_id = a.tenant_id AND m.id = a.reporting_manager_id
      WHERE a.delay_days > 0 AND a.status <> 'completed'`,
  );

  let sentCount = 0;
  const today = new Date().toISOString().slice(0, 10);

  for (const act of delayed) {
    for (const rule of rules) {
      if (!rule.enabled) continue;
      const matches =
        (rule.eventKey === 'critical_milestone_at_risk' && (act.is_critical || act.is_milestone) && act.delay_days > 0) ||
        (rule.eventKey !== 'critical_milestone_at_risk' && act.delay_days >= rule.thresholdDays);
      if (!matches) continue;

      const principalId =
        rule.recipientRole === 'responsible_employee'
          ? act.emp_principal_id
          : rule.recipientRole === 'reporting_manager'
            ? act.mgr_principal_id
            : null;
      const recipient =
        rule.recipientRole === 'responsible_employee'
          ? act.emp_email || act.emp_principal_id
          : rule.recipientRole === 'reporting_manager'
            ? act.mgr_email || act.mgr_principal_id
            : null;
      if (!recipient && !principalId) continue;

      const res = await dispatchNotification(tx, ctx, {
        dedupKey: `${rule.eventKey}:${act.id}:${today}`,
        channel: rule.notifyInApp ? 'in_app' : 'email',
        recipient: recipient ?? principalId!,
        recipientPrincipalId: principalId,
        subject: `[${act.activity_code}] ${act.name} delayed by ${act.delay_days} working days`,
        entityType: 'project',
        entityId: act.project_id,
        linkPath: `/projects/${act.project_id}/schedule`,
      });
      if (res.delivered) sentCount++;
    }
  }

  // Procurement ordering deadline alerts
  const procDue = await tx.query<{
    id: string;
    project_id: string;
    activity_code: string;
    name: string;
    latest_order_date: string;
  }>(
    `SELECT id, project_id, activity_code, name, latest_order_date::text
       FROM projects.schedule_activities
      WHERE latest_order_date IS NOT NULL
        AND latest_order_date <= ($1::date + interval '2 days')
        AND purchase_order_id IS NULL
        AND status <> 'completed'`,
    [today],
  );
  for (const p of procDue) {
    const res = await dispatchNotification(tx, ctx, {
      dedupKey: `procurement_order_due:${p.id}:${today}`,
      channel: 'in_app',
      recipient: 'procurement_head',
      recipientPrincipalId: ctx.principal.id,
      subject: `Procurement deadline approaching: [${p.activity_code}] ${p.name} (order by ${p.latest_order_date})`,
      entityType: 'project',
      entityId: p.project_id,
      linkPath: `/projects/${p.project_id}/schedule`,
    });
    if (res.delivered) sentCount++;
  }

  return { scanned: delayed.length + procDue.length, sent: sentCount };
}

export async function listReportDistributions(tx: TxLike, projectId?: string) {
  return tx.query(
    `SELECT id, project_id AS "projectId", report_type AS "reportType",
            audience, recipient_emails AS "recipientEmails", cadence, enabled, last_sent_at::text AS "lastSentAt"
       FROM workflow.report_distributions
      WHERE ($1::uuid IS NULL OR project_id = $1::uuid)
      ORDER BY report_type ASC`,
    [projectId ?? null],
  );
}

export async function upsertReportDistribution(
  tx: TxLike,
  ctx: TenantContext,
  input: {
    projectId: string;
    reportType: 'dpr' | 'wpr' | 'mpr' | 'executive_summary';
    audience: 'internal' | 'client';
    recipientEmails: string[];
    cadence: string;
    enabled: boolean;
  },
) {
  const id = randomUUID();
  const rows = await tx.query(
    `INSERT INTO workflow.report_distributions
       (tenant_id, id, project_id, report_type, audience, recipient_emails, cadence, enabled)
     VALUES ($1,$2,$3,$4,$5,$6::text[],$7,$8)
     RETURNING id, report_type AS "reportType", audience, cadence, enabled`,
    [ctx.tenantId, id, input.projectId, input.reportType, input.audience, input.recipientEmails, input.cadence, input.enabled],
  );
  return rows[0];
}
