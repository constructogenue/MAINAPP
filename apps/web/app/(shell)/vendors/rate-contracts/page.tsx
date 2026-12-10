import type { ReactNode } from 'react';
import Link from 'next/link';
import { API_ROUTES } from '@cog/contracts';
import { formatBasisPoints } from '@cog/money';
import {
  type ActionState,
  AppliedFilters,
  type Column,
  ColumnControl,
  Empty,
  Icon,
  KebabMenu,
  ListCard,
  ListPager,
  ListTable,
  ListToolbar,
  load,
  MoneyExact,
  Notice,
  PageHeader,
  Pill,
  Refusal,
  type Row,
  Section,
  Stat,
  StatRow,
  UnreachableState,
} from '@cog/design-system';
import { apiAsCaller } from '../../../../lib/api';
import { columnsIn, terms } from '../../../../lib/terms';
import { exportHref } from '../../../../lib/export';
import { myEntitlements, mayExportLists } from '../../../../lib/may-export';
import { applied, listAddress, pageSizeOf, withView } from '../../../../lib/lists';
import { pageLinks, pageState } from '../../../../lib/paging';
import { rememberColumns } from '../../../actions/preferences';
import { ViewsMenu } from '../../../_components/views-menu';
import { ContractControls, EditRateContractForm, NewRateContractForm } from './forms';

export const metadata = { title: 'Agreed rates · Construct-O-Genie' };
export const dynamic = 'force-dynamic';

/**
 * Procurement › Agreed rates — `docs/design/07-buying.html`, "Procurement › Rates —
 * rate analysis: agreed, last ordered, BOQ".
 *
 * *See when a vendor is quoting above the rate you already agreed, before
 * you approve the order.*
 *
 * Three figures per item and a check in words: what the BOQ carries, what
 * was agreed with a vendor, what was last ordered. The rows are the rate
 * library (`rateLibrary`): every agreed rate on file, the newest live order
 * line naming the same vendor and trade, and — from projects, by the id of
 * the BOQ line that order came from — the cost rate it was budgeted at. Both
 * comparisons are the server's, signed, and null where nothing compares:
 * the share under the agreed rate is its part of the BOQ cost rate, the
 * estimator's margin item by item. Nothing here matches on text.
 *
 * One paged read, filtered on the server (later-list item 7): the Trade and
 * Vendor filters narrow the page in the query, and the stats and the filter
 * menus — each option with its count — are the server's, over every row on
 * file. The screen never reads the whole library to filter or count it.
 *
 * The library holds what is in force. The contracts themselves are a second
 * paged read, under it: what can be activated, edited, withdrawn or deleted.
 */
const LIST = 'rates';
const BASE = '/vendors/rate-contracts';
const FILTER_KEYS = ['trade', 'vendor'] as const;
const VALUE = 'See when a vendor is quoting above the rate you already agreed, before you approve the order.';

const COLUMNS: readonly Column[] = [
  { key: 'item', label: 'Item', p: 1 },
  { key: 'boq', label: 'BOQ rate', p: 3, num: true },
  { key: 'agreed', label: 'Agreed rate', p: 1, num: true },
  { key: 'last', label: 'Last ordered', p: 2, num: true },
  { key: 'check', label: 'Check', p: 2 },
];

const CONTRACT_WORD: Readonly<Record<string, string>> = { draft: 'Draft', active: 'In force', withdrawn: 'Withdrawn' };

export default async function RateContractsPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }): Promise<ReactNode> {
  const raw = await searchParams;
  const client = await apiAsCaller();

  const viewId = raw['view'] ?? null;
  const viewsRead = load(client, API_ROUTES.savedViews, { query: { list: LIST } });
  const view = viewId === null ? null : await viewsRead.then((views) => views.kind !== 'ok' ? null : (views.data.items.find((v) => v.id === viewId) ?? null));
  const params = withView(raw, view?.criteria ?? null);

  const tradeFilter = (params['trade'] ?? '').toUpperCase();
  const vendorFilter = params['vendor'] ?? '';
  const anyFilter = tradeFilter !== '' || vendorFilter !== '';
  const limit = pageSizeOf(params);
  const paging = pageState(params, '', limit);

  // one paged read, filtered on the server; the menus and the stats come with it (later-list item 7)
  const [t, views, library, vendors, prefs, me] = await Promise.all([
    terms(),
    viewsRead,
    load(client, API_ROUTES.rateLibrary, {
      query: {
        ...paging.query,
        ...(tradeFilter === '' ? {} : { tradeCode: tradeFilter }),
        ...(vendorFilter === '' ? {} : { vendorId: vendorFilter }),
      },
    }),
    // a lookup, for the picker and the filter: the widest window the endpoint allows
    load(client, API_ROUTES.listVendors, { query: { limit: '200' } }),
    load(client, API_ROUTES.preferences, {}),
    myEntitlements(),
  ]);
  // every contract, for the section below the analysis: only what is in force reaches the analysis
  const [contracts, editing] = await Promise.all([
    load(client, API_ROUTES.listRateContracts, {
      query: {
        limit: '200',
        ...(raw['contracts'] === undefined ? {} : { cursor: raw['contracts'] }),
        ...(tradeFilter === '' ? {} : { tradeCode: tradeFilter }),
        ...(vendorFilter === '' ? {} : { vendorId: vendorFilter }),
      },
    }),
    raw['edit'] === undefined ? null : load(client, API_ROUTES.getRateContract, { params: { contractId: raw['edit'] } }),
  ]);
  const { hrefFor, perPageHrefs, clearAll, criteria } = listAddress(BASE, params, FILTER_KEYS);

  if (library.kind === 'unreachable') return <UnreachableState />;

  const mayShare = me.kind === 'ok' && me.data.actions.includes('manage_settings');
  // the view's own columns when it chose some (CF-CRM-10), else the person's
  const chosen = view?.columns ?? (prefs.kind === 'ok' ? (prefs.data.columns[LIST] ?? null) : null);
  const columns = columnsIn(COLUMNS, t).filter((c) => c.p === 1 || chosen === null || chosen.includes(c.key));
  const vendorNameOf = new Map(vendors.kind === 'ok' ? vendors.data.items.map((v) => [v.id, v.name]) : []);
  const rows0 = library.kind === 'ok' ? library.data.items : [];
  // the filter menus offer the whole library, each option with its count, as the server counted them
  const tradeOptions = library.kind === 'ok' ? library.data.facets.trades : [];
  const vendorOptions = library.kind === 'ok' ? library.data.facets.vendors : [];

  const chips = applied(hrefFor, [
    { key: 'trade', label: 'Trade', value: tradeFilter },
    { key: 'vendor', label: t.vendor, value: vendorFilter, show: (v) => vendorNameOf.get(v) ?? v },
  ]);

  const summary = library.kind === 'ok' ? library.data.summary : null;
  const header = (
    <PageHeader
      crumbs={[{ href: '/purchase-orders', label: 'Procurement' }]}
      title={
        views.kind === 'ok' ? (
          <ViewsMenu listKey={LIST} base={BASE} views={views.data.items} currentViewId={view?.id ?? null} defaultName="All agreed rates" criteria={criteria} columns={chosen} mayShare={mayShare} />
        ) : (
          'All agreed rates'
        )
      }
      help={VALUE}
      sub={
        library.kind === 'ok' ? (
          <>
            agreed rate against what was last ordered and what the BOQ carries · {library.data.summary.items} {library.data.summary.items === 1 ? 'item' : 'items'}
          </>
        ) : undefined
      }
      // the rates a purchase order was paid above (`/export/rates`), for the trade chosen here (CF-RG-37)
      more={<KebabMenu sortHrefs={[]} exportHref={(await mayExportLists()) ? exportHref('rates', { trade: tradeFilter }, ['trade']) : undefined} refreshHref={hrefFor({})} />}
      primary={
        <Link className="btn primary" href={`${hrefFor({ new: '1' })}#agree-rate`}>
          <Icon name="plus" />
          Agree a rate
        </Link>
      }
    />
  );

  if (library.kind === 'refused') {
    return (
      <>
        {header}
        <ListCard label="Agreed rates">
          <div className="card-b">
            <Refusal error={library.error} />
          </div>
        </ListCard>
      </>
    );
  }

  const onFile = library.data.summary.items;
  const above = library.data.summary.aboveItems;
  const never = library.data.summary.neverOrderedItems;
  const links = pageLinks(paging, library.data, hrefFor, limit);
  const first = (s: string): string => s.split(',')[0] ?? s;

  const rows: Row[] = rows0.map((r) => ({
    key: r.itemId,
    selectLabel: r.description,
    cells: [
      <span key="i">
        {r.description}
        <span className="sub">
          {r.tradeCode} · per {r.uom} · {r.contractNumber} · to {r.validTo}
        </span>
      </span>,
      r.boqCostRate === null ? (
        <span key="b" className="muted" title={r.lastOrdered === null ? `Not ordered yet, so no ${t.boqLine} to compare` : `The last order was not raised from a ${t.boqLine}`}>
          —
        </span>
      ) : (
        <MoneyExact key="b" wire={r.boqCostRate} />
      ),
      <span key="a">
        <MoneyExact wire={r.agreedRate} />
        <span className="sub num">
          {r.agreedBpOfBoqCost === null ? '' : r.agreedBpOfBoqCost > 0 ? `${formatBasisPoints(r.agreedBpOfBoqCost)} above ${t.boq} · ` : r.agreedBpOfBoqCost < 0 ? `${formatBasisPoints(-r.agreedBpOfBoqCost)} under ${t.boq} · ` : 'at the BOQ rate · '}
          {r.vendorName}
        </span>
      </span>,
      r.lastOrdered === null ? (
        <span key="l" className="muted" title="Not bought yet">
          —
        </span>
      ) : (
        <span key="l">
          <MoneyExact wire={r.lastOrdered.unitRate} />
          <span className="sub num">
            <Link href={`/purchase-orders/${r.lastOrdered.orderId}`}>{r.lastOrdered.orderNumber}</Link> · {r.lastOrdered.on}
          </span>
        </span>
      ),
      r.excessBp === null ? (
        <span key="c" className="muted">
          Not ordered yet
        </span>
      ) : r.excessBp > 0 ? (
        <Pill key="c" tone="warn">
          {formatBasisPoints(r.excessBp)} above
        </Pill>
      ) : r.excessBp < 0 ? (
        <Pill key="c" tone="ok">
          {formatBasisPoints(-r.excessBp)} below
        </Pill>
      ) : (
        <Pill key="c" tone="ok">
          At agreed rate
        </Pill>
      ),
    ],
    detail: (
      <>
        {r.tradeCode} · {r.vendorName}
      </>
    ),
  }));
  // a draft is on file and measures nothing: listed as itself, at the head of the first page, and not counted in what is on file
  const drafts: Row[] =
    paging.from !== 1 || contracts.kind !== 'ok'
      ? []
      : contracts.data.items
          .filter((one) => one.status === 'draft')
          .map((one) => ({
            key: `draft-${one.id}`,
            selectLabel: one.title,
            cells: columns.map((column) =>
              column.key === 'item' ? (
                <span key="i">
                  {one.title}
                  <span className="sub">
                    {one.number} · {one.vendorName}
                  </span>
                </span>
              ) : column.key === 'check' ? (
                <span key="c" className="muted">
                  Draft: measures nothing until it is activated
                </span>
              ) : (
                <span key={column.key} className="muted">
                  —
                </span>
              ),
            ),
          }));
  const shown = [...drafts, ...rows];

  const toolbar = (
    <ListToolbar
      formAction={BASE}
      hidden={viewId === null ? {} : { view: viewId }}
      filters={[
        {
          key: 'trade',
          label: 'Trade',
          value: tradeFilter === '' ? null : tradeFilter,
          control: (
            <div className="field">
              <label htmlFor="f-rtrade">Trade</label>
              <select id="f-rtrade" name="trade" defaultValue={tradeFilter}>
                <option value="">All</option>
                {tradeOptions.map((o) => (
                  <option key={o.code} value={o.code}>
                    {o.code} ({o.count})
                  </option>
                ))}
              </select>
            </div>
          ),
        },
        {
          key: 'vendor',
          label: t.vendor,
          value: vendorFilter === '' ? null : (vendorNameOf.get(vendorFilter) ?? vendorFilter),
          control: (
            <div className="field">
              <label htmlFor="f-rvendor">{t.vendor}</label>
              <select id="f-rvendor" name="vendor" defaultValue={vendorFilter}>
                <option value="">All</option>
                {vendorOptions.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.name} ({o.count})
                  </option>
                ))}
              </select>
            </div>
          ),
        },
      ]}
      columns={<ColumnControl listKey={LIST} columns={columnsIn(COLUMNS, t).map((c) => ({ key: c.key, label: c.label, locked: c.p === 1 }))} chosen={chosen} action={chooseColumns} />}
    />
  );

  const body =
    onFile === 0 && drafts.length === 0 && contracts.kind === 'ok' ? (
      <Empty
        illustration="rates"
        title="No agreed rate on file"
        action={
          <Link className="btn primary" href={`${hrefFor({ new: '1' })}#agree-rate`}>
            <Icon name="plus" />
            Agree a rate
          </Link>
        }
      >
        Record what a vendor agreed to charge, and every order is checked against it.
      </Empty>
    ) : shown.length === 0 ? (
      <Empty
        illustration="search"
        variant="filtered"
        title={`No item matches ${chips.length === 1 ? 'this filter' : 'these filters'}`}
        action={
          <a className="btn primary" href={clearAll}>
            {chips.length === 1 ? 'Clear the filter' : 'Clear the filters'}
          </a>
        }
      >
        {chips.map((c) => `${c.label} ${c.value}`).join(' · ')}. Widen it, or drop one.
      </Empty>
    ) : (
      <ListTable label="Agreed rates" columns={columns} rows={shown} />
    );

  return (
    <>
      {header}

      <StatRow n={3}>
        <Stat
          label="Items ordered above the agreed rate"
          value={library.data.summary.above}
          note={above.length === 0 ? 'every order at or under its agreed rate' : above.map((r, i) => `${i === 0 ? '' : ' · '}${first(r.description)} ${formatBasisPoints(r.excessBp)}`).join('')}
        />
        <Stat
          label="Agreed rates on file"
          value={onFile}
          note={
            summary === null || summary.contracts === 0 ? (
              'none yet'
            ) : (
              <>
                <b>
                  {summary.contracts} {summary.contracts === 1 ? 'contract' : 'contracts'}
                </b>{' '}
                · {summary.vendors} {summary.vendors === 1 ? 'vendor' : 'vendors'}
              </>
            )
          }
        />
        <Stat label="Agreed rates never ordered against" value={library.data.summary.neverOrdered} note={never.length === 0 ? 'every agreed rate has been used' : never.map((r, i) => `${i === 0 ? '' : ' · '}${first(r.description)}`).join('')} />
      </StatRow>

      <ListCard
        label="Agreed rates"
        toolbar={onFile === 0 ? undefined : toolbar}
        applied={<AppliedFilters applied={chips} clearAllHref={clearAll} />}
        pager={
          onFile === 0 ? undefined : (
            <ListPager
              from={links.shown.from}
              to={links.shown.to}
              total={library.data.count}
              unit="items"
              perPage={limit}
              prevHref={links.prev}
              nextHref={links.next}
              perPageHrefs={perPageHrefs}
              {...(anyFilter ? { filteredFrom: onFile } : {})}
            />
          )
        }
      >
        {body}
      </ListCard>

      {contracts.kind === 'ok' && contracts.data.items.length > 0 ? (
        <Section bare title="Contracts" sub="in force or not; the analysis above is of those in force">
          <ul className="card-b stack contract-list">
            {contracts.data.items.map((one) => (
              <li key={one.id} className="row-action">
                <span>
                  <b>{one.number}</b> · {one.title} · {one.vendorName}
                </span>
                <Pill tone={one.status === 'active' ? 'ok' : 'idle'}>{CONTRACT_WORD[one.status] ?? one.status}</Pill>
                <ContractControls id={one.id} status={one.status} name={one.number} keep={Object.fromEntries(Object.entries(raw).filter(([key, value]) => key !== 'edit' && key !== 'new' && value !== undefined)) as Record<string, string>} />
              </li>
            ))}
          </ul>
          {contracts.data.nextCursor === null ? null : (
            <p className="card-b">
              <Link href={hrefFor({ contracts: contracts.data.nextCursor })}>The next contracts</Link>
            </p>
          )}
        </Section>
      ) : null}
      {contracts.kind === 'refused' ? <Refusal error={contracts.error} /> : null}
      {contracts.kind === 'unreachable' ? <Notice tone="warn" title="The contracts did not load">The API is not reachable. Try again in a moment.</Notice> : null}

      {editing?.kind === 'ok' ? (
        <Section bare title={`Edit ${editing.data.number}`}>
          <div className="card-b" id="agree-rate">
            <EditRateContractForm key={editing.data.id} contract={editing.data} />
            <p className="es-t">
              <Link href={hrefFor({})}>Close without saving</Link>
            </p>
          </div>
        </Section>
      ) : null}
      {/* not found is one this page has just deleted: nothing more to say about it */}
      {editing?.kind === 'refused' && editing.error.code !== 'NOT_FOUND' ? <Refusal error={editing.error} /> : null}
      {editing?.kind === 'unreachable' ? <Notice tone="warn" title="That contract did not load">The API is not reachable. Try again in a moment.</Notice> : null}

      {params['new'] === '1' ? (
        <Section bare title="Agree a rate">
          <div className="card-b" id="agree-rate">
            <NewRateContractForm
              vendors={
                // A refused or unreachable vendor list gives an EMPTY picker, not a
                // crash — and the picker says "Nothing to choose from yet" rather
                // than rendering a box that silently offers nothing.
                vendors.kind === 'ok' ? vendors.data.items.map((v) => ({ id: v.id, name: `${v.name} · ${v.code}` })) : []
              }
            />
          </div>
        </Section>
      ) : null}

      <Section title="How a rate is checked" sub="one rate per vendor, per trade, per day">
        <p>
          Two contracts covering the same vendor and trade over overlapping dates are refused when recorded, so every order line is measured against exactly one agreed rate or none. A field you did not fill stays
          empty — no default GST, minimum quantity, lead time, payment terms or expiry is guessed on your behalf.
        </p>
      </Section>
    </>
  );
}

async function chooseColumns(_previous: ActionState, form: FormData): Promise<ActionState> {
  'use server';
  const reset = form.get('reset') === '1';
  const columns = form.getAll('column').map(String);
  return rememberColumns(LIST, reset ? null : columns, BASE);
}
