import type { ReactNode } from 'react';
import { API_ROUTES } from '@cog/contracts';
import { apiAsCaller } from '../../../../lib/api';
import { Empty, PageHeader, Pill, Refusal, Section, Stat, StatRow, UnreachableState, displayDate, load } from '@cog/design-system';
import { IssueConnectorKeyForm, RevokeConnectorKeyButton } from './forms';

export const metadata = { title: 'Tally · Settings' };
export const dynamic = 'force-dynamic';

const HEADER = (
  <PageHeader
    crumbs={[{ href: '/settings', label: 'Settings' }]}
    title="Tally"
    sub="The connector that posts payment vouchers to Tally, and what it has done."
  />
);

/**
 * Settings › Tally: where "Connect Tally › Start" leads (N-17). It used to open Company, which says nothing about Tally.
 *
 * Every figure is the server's (`todaySetup`'s `tally`): how many connectors are enabled, when one last called in, when a
 * voucher was last posted, and how many wait. "Never connected", "connected, never posted" and "posted on …" are three
 * different answers, and the page says which. The connector's keys are issued and revoked here (RPT-A-3): a key is shown
 * once, when it is issued, and listed after by its prefix and label only.
 */
export default async function TallyPage(): Promise<ReactNode> {
  const client = await apiAsCaller();
  const [setup, keys] = await Promise.all([load(client, API_ROUTES.todaySetup, {}), load(client, API_ROUTES.listConnectorKeys, {})]);
  if (setup.kind === 'unreachable') {
    return (
      <>
        {HEADER}
        <UnreachableState />
      </>
    );
  }
  if (setup.kind === 'refused') {
    return (
      <>
        {HEADER}
        <Refusal error={setup.error} />
      </>
    );
  }
  const tally = setup.data.tally;
  const state =
    tally.instances === 0
      ? 'No connector is enabled for this organisation yet.'
      : tally.lastSeenAt === null
        ? 'A connector is enabled and has not called in yet.'
        : tally.lastPostedAt === null
          ? `A connector last called in on ${displayDate(tally.lastSeenAt)} and has posted no voucher yet.`
          : `Tally last took a voucher on ${displayDate(tally.lastPostedAt)}.`;

  return (
    <>
      {HEADER}
      <StatRow n={3}>
        <Stat label="Connectors enabled" value={tally.instances} />
        <Stat label="Vouchers posted" value={tally.postedCount} />
        <Stat label="Waiting to post" value={tally.pendingCount} />
      </StatRow>
      <Section bare title="The connector">
        <div className="card-b">
          <p>{state}</p>
          <p>
            The connector is its own installer, for the machine that runs Tally. It takes the payment vouchers staged here and
            posts them to Tally, and reads nothing back. Issue it a key below, then install the connector with that key.
          </p>
        </div>
      </Section>
      <Section bare title="Connector keys">
        <div className="card-b">
          {keys.kind === 'unreachable' ? (
            <UnreachableState />
          ) : keys.kind === 'refused' ? (
            <Refusal error={keys.error} />
          ) : keys.data.items.length === 0 ? (
            <Empty illustration="projects" title="No key issued yet">
              Issue one for the machine that runs Tally. It is shown once, when it is issued.
            </Empty>
          ) : (
            <div className="tbl-wrap">
              <table className="tbl">
                <thead>
                  <tr>
                    <th>Key</th>
                    <th>Label</th>
                    <th>Issued</th>
                    <th>State</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {keys.data.items.map((k) => {
                    const live = k.revokedAt === null && (k.expiresAt === null || k.expiresAt > new Date().toISOString());
                    return (
                      <tr key={k.id}>
                        <td>
                          <code>cog_ck_{k.prefix}_…</code>
                        </td>
                        <td>{k.label === '' ? '—' : k.label}</td>
                        <td>{displayDate(k.createdAt)}</td>
                        <td>
                          {live ? (
                            <Pill tone="ok">Live</Pill>
                          ) : k.revokedAt !== null ? (
                            <Pill tone="idle">Revoked {displayDate(k.revokedAt)}</Pill>
                          ) : (
                            <Pill tone="idle">Expired</Pill>
                          )}
                        </td>
                        <td>{live ? <RevokeConnectorKeyButton keyId={k.id} prefix={k.prefix} /> : null}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          {keys.kind === 'ok' ? <IssueConnectorKeyForm /> : null}
        </div>
      </Section>
    </>
  );
}
