import { type ApiResponse, type Method } from '../support/api';
import { db } from '../support/db';
import { bug, isOpen } from '../support/known-bugs';
import { OK, dbNow, expect, principalId, type Dsec, type Obj } from './_helpers-d';

/**
 * The audit-trail engine of T-SEC (d), plan lines 112-113: one row of `workflow.audit_events` per mutating
 * business action, naming who did what to which record, with the before and after of the row.
 *
 * Only an approval and a decline write that trail today (`approve-in-transaction.ts`, action
 * `<entityType>.approved|declined`). So every other row of the table is `bug:RPT-E-3`: the action succeeds, and no
 * row exists. The symptom is asserted exactly: the action answered with the status it answers today, its effect
 * landed (so "no audit row" is not the absence of an action), and the tenant's trail did not grow at all.
 *
 * Plan deviation (the fixed branch of every `bug:RPT-E-3` row, and the rule for what a row's `before` and `after` assert):
 * the plan says the row carries `before` and `after` JSON without naming their shape, and the product writes none for
 * these actions yet. So a row asserts that the strings the action changes (a name, a number, a money amount in paise,
 * which are strings in the trail) appear in them as whole JSON string values, `null` where nothing existed or remains,
 * and only the two known writers (approve and decline) are compared whole, with `exact`.
 *
 * Plan deviation (the fixed branch of every `bug:RPT-E-3` row): the plan says "a row naming actor, action, entity
 * and request id" without naming the action string. The fixed branch asserts the convention the two existing
 * writers use: `action` is `<entity_type>.<verb>`, with the verb the case names. The convention is the test's
 * statement of what a fix should write, not something the product defines yet.
 */

export interface AuditRow {
  readonly id: string;
  readonly actor_id: string;
  readonly actor_kind: string;
  readonly impersonated_by: string | null;
  readonly action: string;
  readonly entity_type: string;
  readonly entity_id: string;
  readonly before: unknown;
  readonly after: unknown;
  readonly occurred_at: string;
  readonly source_ip: string | null;
  readonly request_id: string | null;
}

/**
 * Every audit row of the tenant (RLS is bypassed: the db helper is the superuser). The address is `host()`: the column is
 * `inet`, whose text form carries the netmask (`203.0.113.7/32`), and a row names the address alone.
 */
export async function auditRows(tenantId: string): Promise<AuditRow[]> {
  const rows = await db.many(
    `SELECT id::text AS id, actor_id, actor_kind, impersonated_by, action, entity_type, entity_id, before, after,
            to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS occurred_at,
            host(source_ip) AS source_ip, request_id
       FROM workflow.audit_events WHERE tenant_id = $1 ORDER BY occurred_at, id`,
    [tenantId],
  );
  return rows as unknown as AuditRow[];
}

export async function auditIds(tenantId: string): Promise<Set<string>> {
  return new Set((await auditRows(tenantId)).map((r) => r.id));
}

/** The rows the tenant's trail gained since `known`. */
export async function auditSince(tenantId: string, known: ReadonlySet<string>): Promise<AuditRow[]> {
  return (await auditRows(tenantId)).filter((r) => !known.has(r.id));
}

export interface AuditCase {
  /** The credential that makes the call. */
  readonly as: string;
  readonly kind: 'staff' | 'vendor' | 'client' | 'system';
  /** The tenant whose trail is read (default: the test's own); an operator's action is read in the tenant it changed. */
  readonly tenantId?: string;
  /** The actor the row names, read after the call, when the caller has no principal in the tenant before it (a redeemed invitation) or none at all (the operator). */
  readonly actor?: () => Promise<string>;
  /** The operator who acted on a customer's behalf, named in `impersonated_by`. */
  readonly impersonatedBy?: string;
  readonly method: Method;
  readonly path: string;
  readonly body?: unknown;
  /** The status the action answers (default: any 2xx). */
  readonly status?: readonly number[];
  readonly headers?: Record<string, string>;
  /** `<entityType>.<verb>` is the action string the fixed branch expects. */
  readonly entityType: string;
  readonly verb: string;
  /** The record the row names. */
  readonly entityId: string | ((res: ApiResponse<Obj>) => string | Promise<string>);
  /** What the action changes, read before and again after: the two must differ, so the action demonstrably took effect. */
  readonly effect: () => Promise<string>;
  /** The exact value of `effect` after the action, when it is known. */
  readonly effectAfter?: string;
  /** A check on the action's own answer (its body), after the status. */
  readonly check?: (res: ApiResponse<Obj>) => void;
  /** Compare `before` and `after` whole (`toEqual`), for a shape the product already writes (approve, decline). */
  readonly exact?: boolean;
  /**
   * What the fixed row's `before` shows: `null` for a create, otherwise strings that must appear in it as whole JSON
   * string values (a name, a number, a money amount in paise: money in the trail is a string, never a number), or a
   * partial object for an existing writer whose shape is known. Left out when the action has none to show.
   */
  readonly before?: null | readonly string[] | Obj;
  /** The same for `after`: `null` for a delete. */
  readonly after?: null | readonly string[] | Obj;
  /** The defect ID(s) that keep the row open; empty when the trail is written today (approve, decline). */
  readonly bugs?: readonly string[];
  /**
   * Defects that make the action itself fail today (an answer 500, nothing committed). While any is open the action
   * must fail exactly so; once all are closed the action must succeed and write its row.
   */
  readonly brokenBy?: readonly string[];
}

const SERVER_VERBS = /^[a-z_]+$/;

function expectJson(label: string, actual: unknown, wanted: AuditCase['before'], exact: boolean): void {
  if (wanted === undefined) return;
  if (wanted === null) {
    expect(actual, `${label} is empty`).toBeNull();
    return;
  }
  expect(actual, `${label} is recorded`).not.toBeNull();
  if (Array.isArray(wanted)) {
    const text = JSON.stringify(actual);
    for (const fragment of wanted as readonly string[]) expect(text, `${label} holds ${JSON.stringify(fragment)} as a string`).toContain(JSON.stringify(fragment));
  } else {
    if (exact) expect(actual, label).toEqual(wanted);
    else expect(actual, label).toMatchObject(wanted as Obj);
  }
}

/** Run one audited action and judge the trail: the whole engine of rows 352-477. */
export async function expectAudited(d: Dsec, c: AuditCase): Promise<void> {
  if (!SERVER_VERBS.test(c.verb)) throw new Error(`verb "${c.verb}" is not snake_case`);
  const tenantId = c.tenantId ?? d.tenant.id;
  const known = await auditIds(tenantId);
  const effectBefore = await c.effect();
  const mark = await dbNow();
  const res = await d.call<Obj>(c.as, c.method, c.path, c.body, c.headers === undefined ? {} : { headers: c.headers });
  const done = await dbNow();
  const broken = (c.brokenBy ?? []).filter((id) => isOpen(id));
  if (broken.length > 0) {
    expect(res.status, `${broken.join(', ')}: ${c.method} ${c.path} fails today: ${res.text.slice(0, 300)}`).toBe(500);
    expect(res.body).toMatchObject({ code: 'INTERNAL', message: 'Something went wrong on our side.' });
    expect(await c.effect(), 'the failed action committed nothing').toBe(effectBefore);
    expect(await auditSince(tenantId, known), 'and wrote no audit row').toEqual([]);
    return;
  }
  const accepted = c.status ?? OK;
  expect(accepted.includes(res.status), `${c.method} ${c.path} answered ${String(res.status)}: ${res.text.slice(0, 300)}`).toBe(true);
  c.check?.(res);
  const effectAfter = await c.effect();
  expect(effectAfter, 'the action took effect (what it changes differs before and after)').not.toBe(effectBefore);
  if (c.effectAfter !== undefined) expect(effectAfter, 'what the action changed').toBe(c.effectAfter);
  const entityId = typeof c.entityId === 'string' ? c.entityId : await c.entityId(res);
  const fresh = await auditSince(tenantId, known);

  const written = async (): Promise<void> => {
    expect(fresh.length, `exactly one audit row for ${c.method} ${c.path}: ${JSON.stringify(fresh.map((r) => [r.action, r.entity_type, r.entity_id]))}`).toBe(1);
    const row = fresh[0] as AuditRow;
    const actor = c.actor === undefined ? await principalId(d, c.as) : await c.actor();
    expect(row.actor_id, 'the actor is the caller').toBe(actor);
    expect(row.actor_kind).toBe(c.kind);
    if (c.impersonatedBy === undefined) expect(row.impersonated_by, 'nobody impersonated the caller').toBeNull();
    else expect(row.impersonated_by, 'the operator who acted on the customer behalf is named').toBe(c.impersonatedBy);
    expect(row.action).toBe(`${c.entityType}.${c.verb}`);
    expect(row.entity_type).toBe(c.entityType);
    expect(row.entity_id, 'the record the action changed').toBe(entityId);
    expect(row.request_id, "the row carries the request's id, the one the answer returned").toBe(res.headers.get('x-request-id'));
    expect(Date.parse(row.occurred_at), 'written while the action ran').toBeGreaterThanOrEqual(Date.parse(mark));
    expect(Date.parse(row.occurred_at)).toBeLessThanOrEqual(Date.parse(done));
    expectJson('before', row.before, c.before, c.exact === true);
    expectJson('after', row.after, c.after, c.exact === true);
  };

  const bugs = c.bugs ?? ['RPT-E-3'];
  if (bugs.length === 0) {
    await written();
    return;
  }
  await bug(bugs, {
    symptom: async () => {
      expect(fresh, `the tenant's trail did not grow: ${JSON.stringify(fresh.map((r) => [r.action, r.entity_id]))}`).toEqual([]);
    },
    fixed: written,
  });
}
