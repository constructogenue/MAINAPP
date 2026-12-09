import type { ReactNode } from 'react';
import { API_ROUTES } from '@cog/contracts';
import { apiAsCaller } from '../../../../lib/api';
import { AbsentNotice, Empty, Notice, PageHeader, Pager, Pill, Refusal, Section, UnreachableState, indiaDay, load } from '@cog/design-system';
import { lookupNames } from '../../../../lib/names';
import { pageLinks, pageState } from '../../../../lib/paging';

/**
 * The same handful of entity types the approval chains name, for the events
 * this list shares with them. Audit covers every entity in the system, so
 * this map is necessarily partial — anything outside it falls back to the
 * raw type with underscores spaced out, which is readable without claiming
 * to be a word this screen invented.
 */
const ENTITY_TYPE_LABELS: Record<string, string> = {
  purchase_order: 'Purchase order',
  payment_request: 'Payment request',
  change_order: 'Change order',
  boq_schedule: 'BOQ schedule',
  site_imprest: 'Site imprest',
  tenant_export: 'Data export',
};

function entityTypeLabel(entityType: string): string {
  return ENTITY_TYPE_LABELS[entityType] ?? entityType.replace(/_/g, ' ');
}

/** Who was given what, and who was let in or kept out: these read as sentences, since they say what happened to a person. */
const PEOPLE_ACTION_LABELS: Record<string, string> = {
  'invite.withdrawn': 'An invitation was withdrawn',
  'person.disabled_by_operator': 'The platform operator disabled a person, at the firm\u2019s request',
  'person.role_given': 'A role was given to a person',
  'person.role_removed': 'A role was taken from a person',
  'person.role_refused': 'A role above the giver was refused',
  'person.first_holder': 'A person was given a power over payments, with nobody above the giver to ask',
  'person.change_refused': 'A change to someone above the changer was refused',
  'person.disabled': 'A person was disabled',
  'person.enabled': 'A person was enabled again',
  'invite.role_refused': 'An invitation with a role above the inviter was refused',
  'invite.first_holder': 'An invitation gave a power over payments, with nobody above the inviter to ask',
};

/** `action` is a free-text verb the writing service chose, not a closed set this screen owns. */
function actionLabel(action: string): string {
  // done by someone outside the firm, so it says who rather than the verb the service chose (RPT-C-18)
  if (action === 'tenant_export.requested') return 'Data exported by the platform operator';
  // the same operator taking the export's download link (RPT-E-3)
  if (action === 'tenant_export.fetched') return 'The platform operator took the data export’s download link';
  return PEOPLE_ACTION_LABELS[action] ?? action.replace(/[._]/g, ' ');
}

/** The clock time an event happened, in India (N-19): the stored instant is UTC to the microsecond, which is nobody's clock. */
const TIME_IN_INDIA = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

/**
 * Bucket by the day in India of `occurredAt` (`YYYY-MM-DD`; the UTC day is yesterday from 00:00 to 05:30 IST, CF-RG-17), preserving the
 * order the server returned — newest day first, since `auditSearch` orders
 * newest event first. Collates by key rather than only on adjacency change,
 * so this list stays correct even if the feed is ever interleaved.
 */
function groupByDay<T extends { occurredAt: string }>(items: readonly T[]): Array<[string, T[]]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const day = indiaDay(item.occurredAt);
    const bucket = groups.get(day);
    if (bucket === undefined) groups.set(day, [item]);
    else bucket.push(item);
  }
  return [...groups.entries()];
}

export const metadata = { title: 'Audit · Settings' };
export const dynamic = 'force-dynamic';

/** Settings › Activity log — the hub's card, opened. */
const HEADER = <PageHeader crumbs={[{ href: '/settings', label: 'Settings' }]} title="Activity log" sub="Every change, by whom, when." />;

/**
 * What the system did, and who asked it to.
 *
 * **Read-only, and there is no way to make it anything else.** `audit_events`
 * is append-only by privilege — the runtime role holds INSERT and SELECT on it
 * and nothing else — so there is no edit control here because there is no
 * statement behind one. The legacy version of this tab offers a CSV export and
 * a delete; the export is fine and the delete is the reason an audit log is
 * worth nothing.
 *
 * `impersonatedBy` is shown in its own pill beside the actor rather than folded
 * into it: "by <engineer>, signed in as this user". A support engineer acting
 * as a customer's user is the single most important thing on this screen and
 * it is the thing a "who did it" column hides. The actor is the user the
 * engineer signed in as; the pill names who actually did it.
 */
export default async function AuditPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}): Promise<ReactNode> {
  const params = await searchParams;
  const paging = pageState(params);
  const events = await load(await apiAsCaller(), API_ROUTES.auditSearch, { query: paging.query });

  if (events.kind === 'unreachable') return <UnreachableState />;
  if (events.kind === 'refused') {
    return (
      <>
        {HEADER}
        <Section title="Activity log">
          <Refusal error={events.error} />
        </Section>
      </>
    );
  }

  const { summary } = events.data;
  // who did it, by name; a person the lookup cannot name (a portal login, a platform operator) is shown by what they are
  const looked = await lookupNames(await apiAsCaller(), events.data.items.flatMap((e) => [e.actorId, e.impersonatedBy]));
  const who = (id: string): string | null => looked.names.get(id)?.name ?? null;
  // a lookup that failed named nobody; say that, rather than that every login is a person we cannot name. Either way the
  // short id stays beside the words, so two unnamed logins are still two, and one can be traced
  const unnamed = (kind: string, id: string): string => `${looked.failed ? 'A name that could not be read' : `A ${kind} login`} · ${id.slice(0, 8)}`;

  function hrefFor(overrides: Record<string, string | undefined>): string {
    const next = new URLSearchParams();
    const merged: Record<string, string | undefined> = { ...params, ...overrides };
    for (const [key, value] of Object.entries(merged)) {
      if (value !== undefined && value !== '') next.set(key, value);
    }
    const qs = next.toString();
    return qs === '' ? '/settings/audit' : `/settings/audit?${qs}`;
  }
  const links = pageLinks(paging, events.data, hrefFor);

  return (
    <>
      {HEADER}
      <Section bare title={`Audit — ${events.data.count} events`}>
        <div className="card-b">
          {summary.impersonated > 0 ? (
            <Notice tone="warn" title={`${summary.impersonated} of these were performed while impersonating`}>
              That is legitimate and it is recorded; it is never hidden and cannot be suppressed
              from this list.
            </Notice>
          ) : null}

          {events.data.count === 0 ? (
            <Empty illustration="documents" title="Nothing has been recorded yet">
              An audit row is written by the system as a side effect of an action, in the same
              transaction, so an empty list means nothing auditable has happened here — not that
              recording is off.
            </Empty>
          ) : (
            <>
              {groupByDay(events.data.items).map(([day, dayEvents]) => (
                <div key={day}>
                  {/* The day heading — the one place capitals are allowed
                      (00-foundations.html), same rule the notifications
                      popover's `.day` heading follows. That class is scoped
                      to `.popover .notifs .day` in styles.css (position:
                      absolute, sized for a dropdown), so it is not reusable
                      here without dragging in popover positioning; this
                      renders the same exception in plain text instead. */}
                  <p className="muted u-mb0">
                    <strong>{day.toUpperCase()}</strong>
                  </p>
                  <ul className="list day">
                    {dayEvents.map((event) => (
                      <li key={event.id}>
                        <span className="kind" aria-hidden="true" />
                        <div>
                          {actionLabel(event.action)} — {entityTypeLabel(event.entityType)}{' '}
                          <code>{event.about ?? event.entityId}</code>
                          <small>
                            {who(event.actorId) ?? unnamed(event.actorKind, event.actorId)} <Pill tone="idle">{event.actorKind}</Pill>
                            {event.impersonatedBy === null ? null : (
                              <>
                                {' '}
                                {/* the actor is the user the engineer signed in as: the pill says who did it, and as whom */}
                                <Pill tone="warn">
                                  by{' '}
                                  {who(event.impersonatedBy) ??
                                    `${looked.failed ? 'a support engineer whose name could not be read' : 'a support engineer'} · ${event.impersonatedBy.slice(0, 8)}`}
                                  , signed in as this user
                                </Pill>
                              </>
                            )}
                          </small>
                        </div>
                        <span className="when">{TIME_IN_INDIA.format(new Date(event.occurredAt))}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
              <Pager shown={links.shown} of={events.data.count} unit="events" next={links.next} prev={links.prev} />
            </>
          )}
        </div>
      </Section>

      <AbsentNotice title="No delete, and no filter that can hide a row">
        The previous system&rsquo;s audit tab filters by action type and department from a
        hardcoded list of eighteen actions and six departments, written into the component. A
        filter whose options are a literal list silently omits every action added since somebody
        last edited that list, which on an audit screen means a row that exists and is never
        looked at. This shows what happened, in order.
      </AbsentNotice>
    </>
  );
}
