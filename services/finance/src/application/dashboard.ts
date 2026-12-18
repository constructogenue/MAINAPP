import type { Paise } from '@cog/contracts';
import { add, fromWire } from '@cog/money';
import type { FinancialWindow } from '@cog/service-kit';
import type { TxLike } from './tax-rates.js';
import { ageing, monthSeries, type Ageing, type MonthSeries } from '../domain/ageing.js';

/**
 * The reads behind Today's money panels: receivables in ageing buckets, and
 * money in and out by month. Both are whole-tenant aggregates — over every
 * issued invoice, every receipt and every payment, never over a page — and
 * both narrow to one project with `projectIds`, the way `receivablesSummary`
 * and `listClientInvoices` narrow for a client login. RLS scopes the tenant;
 * no `WHERE tenant_id`.
 */

/** Every project's tax invoices issued, gross, summed — what has been billed to each client so far. Cancelled invoices owe nothing and count nothing. */
/** `scope` is the caller's project scope (ADR-0018): `null` reaches every project. */
export async function invoicedByProject(
  tx: TxLike,
  scope: readonly string[] | null,
): Promise<ReadonlyMap<string, ReturnType<typeof fromWire>>> {
  const rows = await tx.query<{ project_id: string; total: string }>(
    `SELECT project_id, SUM(total)::text AS total
       FROM finance.client_invoices
      WHERE state = 'issued'
        AND doc_type = 'tax_invoice'
        AND ($1::uuid[] IS NULL OR project_id = ANY($1::uuid[]))
      GROUP BY project_id`,
    [scope === null ? null : [...scope]],
  );
  return new Map(rows.map((r) => [r.project_id, fromWire(r.total)]));
}

/** Every project's receipts from its client, summed: what came in (RPT-A-9). `scope` as `invoicedByProject`'s. */
export async function receiptsByProject(
  tx: TxLike,
  scope: readonly string[] | null,
): Promise<ReadonlyMap<string, ReturnType<typeof fromWire>>> {
  const rows = await tx.query<{ project_id: string; total: string }>(
    `SELECT project_id, SUM(amt)::text AS total
       FROM (
         SELECT i.project_id, r.amount AS amt
           FROM finance.client_receipts r
           JOIN finance.client_invoices i ON i.tenant_id = r.tenant_id AND i.id = r.invoice_id
          WHERE ($1::uuid[] IS NULL OR i.project_id = ANY($1::uuid[]))
         UNION ALL
         SELECT p.project_id, p.amount AS amt
           FROM finance.project_inflows p
          WHERE ($1::uuid[] IS NULL OR p.project_id = ANY($1::uuid[]))
       ) combined
      GROUP BY project_id`,
    [scope === null ? null : [...scope]],
  );
  return new Map(rows.map((r) => [r.project_id, fromWire(r.total)]));
}

/**
 * Every payment out, summed by the order it pays: what went out on it, net, and the tax deducted (RPT-A-9). By order, not
 * by bill: a retention release pays an order and names no bill (0096's `vendor_payments_bill_check`), and it is money that
 * went out on the order's project all the same. An order's project is procurement's to say, so the composition root places
 * these on projects; summing by order keeps that a short list, not every payment the tenant has made.
 */
export async function paymentsByOrder(
  tx: TxLike,
): Promise<ReadonlyArray<{ readonly orderId: string; readonly netPaid: ReturnType<typeof fromWire>; readonly tds: ReturnType<typeof fromWire> }>> {
  const rows = await tx.query<{ order_id: string; net_paid: string; tds: string }>(
    `SELECT order_id, SUM(net_paid)::text AS net_paid, SUM(tds)::text AS tds
       FROM (
         SELECT purchase_order_id::text AS order_id, net_paid, tds_amount AS tds
           FROM finance.vendor_payments
         UNION ALL
         SELECT purchase_order_id::text AS order_id, net_amount AS net_paid, tds_amount AS tds
           FROM finance.payment_requests
          WHERE stage = 'remitted' AND purchase_order_id IS NOT NULL
       ) combined
      GROUP BY order_id`,
  );
  return rows.map((r) => ({ orderId: r.order_id, netPaid: fromWire(r.net_paid), tds: fromWire(r.tds) }));
}

export interface ReceivablesAgeing extends Ageing {
  readonly today: string;
  readonly oldest: {
    readonly number: string;
    readonly clientName: string;
    readonly projectCode: string;
    readonly balance: string;
    readonly expectedOn: string;
    readonly daysPast: number;
  } | null;
}

/**
 * What clients still owe — each open balance bucketed by how long past its
 * expected date — and the invoice longest past it. The balance is the
 * invoice's total less its receipts, as `receivablesSummary` computes it; the
 * day count is Postgres's, against `today` on India's calendar.
 */
export async function receivablesAgeing(
  tx: TxLike,
  today: string,
  filter: { readonly projectIds?: readonly string[] | undefined } = {},
): Promise<ReceivablesAgeing> {
  const projects = filter.projectIds === undefined ? null : [...filter.projectIds];
  const rows = await tx.query<{
    number: string;
    client_name: string;
    project_code: string;
    expected_on: string;
    balance: string;
    days_past: number;
  }>(
    `SELECT i.number, i.client_name, i.project_code, i.expected_on::text AS expected_on,
            (i.total - COALESCE(r.received, 0))::text AS balance,
            ($1::date - i.expected_on)::int AS days_past
       FROM finance.client_invoices i
       LEFT JOIN (
         -- what the client held back as TDS settles an invoice as cash does (J-11)
         SELECT tenant_id, invoice_id, SUM(amount + tds_deducted) AS received
           FROM finance.client_receipts
          GROUP BY tenant_id, invoice_id
       ) r ON r.tenant_id = i.tenant_id AND r.invoice_id = i.id
      WHERE i.state = 'issued'
        AND i.doc_type = 'tax_invoice'
        AND i.total - COALESCE(r.received, 0) > 0
        AND ($2::uuid[] IS NULL OR i.project_id = ANY($2::uuid[]))
      ORDER BY days_past DESC, i.number`,
    [today, projects],
  );
  const aged = ageing(rows.map((r) => ({ daysPast: r.days_past, amount: fromWire(r.balance) })));
  const first = rows[0];
  return {
    today,
    ...aged,
    oldest:
      first === undefined || first.days_past <= 0
        ? null
        : {
            number: first.number,
            clientName: first.client_name,
            projectCode: first.project_code,
            balance: first.balance,
            expectedOn: first.expected_on,
            daysPast: first.days_past,
          },
  };
}

/**
 * Money in and out by month over a window: receipts recorded against tax
 * invoices, by the day they were received, and payments recorded against
 * bills by the day they were paid — `net_paid`, what actually left, net of
 * TDS and retention, a retention release included because that left too.
 *
 * `projectIds` narrows the receipts (an invoice names its project);
 * `orderIds` narrows the payments (a payment names its order, and which
 * orders are a project's is procurement's to say — the host passes the
 * answer here). Both absent means the whole tenant.
 *
 * `siteCash` is the site cash reconciled from imprest by month, which site operations holds and the host passes in
 * (J-14-MONEY): it is money out, so it is in each month's `paidOut` and named apart as `siteCash`.
 */
export async function moneyByMonth(
  tx: TxLike,
  window: FinancialWindow,
  filter: { readonly projectIds?: readonly string[] | undefined; readonly orderIds?: readonly string[] | undefined } = {},
  siteCash: ReadonlyMap<string, Paise> = new Map(),
): Promise<MonthSeries> {
  const projects = filter.projectIds === undefined ? null : [...filter.projectIds];
  const orders = filter.orderIds === undefined ? null : [...filter.orderIds];
  const received = await tx.query<{ month: string; total: string }>(
    `SELECT month, SUM(amt)::text AS total
       FROM (
         SELECT to_char(r.received_on, 'YYYY-MM') AS month, r.amount AS amt
           FROM finance.client_receipts r
           JOIN finance.client_invoices i ON i.tenant_id = r.tenant_id AND i.id = r.invoice_id
          WHERE r.received_on >= $1::date AND r.received_on < $2::date
            AND ($3::uuid[] IS NULL OR i.project_id = ANY($3::uuid[]))
         UNION ALL
         SELECT to_char(p.received_on, 'YYYY-MM') AS month, p.amount AS amt
           FROM finance.project_inflows p
          WHERE p.received_on >= $1::date AND p.received_on < $2::date
            AND ($3::uuid[] IS NULL OR p.project_id = ANY($3::uuid[]))
       ) combined
      GROUP BY 1`,
    [window.start, window.end, projects],
  );
  const paid = await tx.query<{ month: string; total: string }>(
    `SELECT month, SUM(amt)::text AS total
       FROM (
         SELECT to_char(paid_on, 'YYYY-MM') AS month, net_paid AS amt
           FROM finance.vendor_payments
          WHERE paid_on >= $1::date AND paid_on < $2::date
            AND ($3::uuid[] IS NULL OR purchase_order_id = ANY($3::uuid[]))
         UNION ALL
         SELECT to_char(paid_on, 'YYYY-MM') AS month, net_amount AS amt
           FROM finance.payment_requests
          WHERE stage = 'remitted'
            AND paid_on IS NOT NULL
            AND paid_on >= $1::date AND paid_on < $2::date
            AND ($3::uuid[] IS NULL OR purchase_order_id = ANY($3::uuid[]))
       ) combined
      GROUP BY 1`,
    [window.start, window.end, orders],
  );
  const inBy = new Map(received.map((r) => [r.month, fromWire(r.total)]));
  const outBy = new Map(paid.map((r) => [r.month, fromWire(r.total)]));
  return monthSeries(
    window.months.map((m) => ({
      month: m.month,
      label: m.label,
      collected: inBy.get(m.month) ?? fromWire('0'),
      paidOut: add(outBy.get(m.month) ?? fromWire('0'), siteCash.get(m.month) ?? fromWire('0')),
      siteCash: siteCash.get(m.month) ?? fromWire('0'),
    })),
  );
}
