import { API_ROUTES, type ApiClient } from '@cog/contracts';
import { formatBasisPoints } from '@cog/money';
import { indiaDay, load } from '@cog/design-system';
import { everyRow, quantity, rupees, text, type ExportResult } from '../../../lib/export';
import { termsFor } from '@cog/design-system';
import { REPORTS, exportListOf } from '../reports/catalogue';
import { BOQ_DOCUMENT_HEADERS, boqDocument } from './boq-document';
import { FORM_26Q_HEADERS, form26qDocument } from './form-26q-document';
import {
  billStateWord,
  healthWord,
  marginWord,
  nextStepWord,
  orderStateWord,
  placeOfSupplyWord,
  projectStateWord,
  rateWord,
  sentence,
  siteConditionWord,
  stageWord,
  statusWord,
  variationStateWord,
} from '../../../lib/export-words';

/**
 * Every list the design draws an Export button on, and the columns it shows.
 *
 * The keys a list accepts are the SCREEN's URL parameters, translated here to
 * the API's names, so a file exported from a filtered screen holds what the
 * screen holds. A column set is the list's own — adding a column to a screen
 * without adding it here is a file that disagrees with the screen. One list
 * leaves a column out on purpose: the BOQ, a document sent to a client, never
 * carries the cost rate (CF-TST-03).
 */

type Params = URLSearchParams;
const LIMIT = '200';

function opt(params: Params, from: string, to: string = from): Record<string, string> {
  const value = params.get(from);
  return value === null || value === '' ? {} : { [to]: value };
}

function pageQuery(cursor: string | undefined): Record<string, string> {
  return { limit: LIMIT, ...(cursor === undefined ? {} : { cursor }) };
}

/**
 * The project a screen is narrowed to, by the screen's own name for it (`project`, a filter or the project page the list sits
 * on) or the API's (`projectId`, read when the screen's is absent): a uuid, none, or `null` for one that is no uuid. A list
 * exported from inside a project holds only that project (CF-MNY-05), so a project it cannot read is refused, never widened
 * to the firm.
 */
function projectOf(params: Params): Record<string, string> | null {
  const id = projectParam(params);
  if (id === null || id === '') return {};
  return UUID.test(id) ? { projectId: id } : null;
}

/**
 * The project a request names, in the one order every read of it takes — the screen's name (`project`), else the API's
 * (`projectId`) — so the rows of a file and the code in its name are never two projects' when a request carries both.
 */
function projectParam(params: Params): string | null {
  return params.get('project') ?? params.get('projectId');
}

const NOT_A_PROJECT = {
  kind: 'refused',
  error: { code: 'VALIDATION_FAILED', message: 'That is not a project this export can be narrowed to.' },
} as const;

function projectIdOf(params: Params): string | null {
  const id = projectParam(params);
  return id !== null && /^[0-9a-f-]{36}$/i.test(id) ? id : null;
}

/** `projectOf`'s project as an id: what the bills, invoices, documents and daily reports are narrowed to, or `null`. */
function projectOfId(params: Params): string | null {
  return projectOf(params)?.['projectId'] ?? null;
}

/**
 * The project the orders screen narrows by: its own filter, `project`, and nothing else. `projectId` is not one of its
 * parameters, so a request carrying only that exports every project's orders, and its file is named for none.
 */
function orderProject(params: Params): string | null {
  const value = params.get('project');
  return value === null || value === '' ? null : value;
}

const MISSING_PROJECT = {
  kind: 'refused',
  error: { code: 'VALIDATION_FAILED', message: 'This export needs the project it is for.' },
} as const;

/**
 * Every project's code, by id, for the exports that print one: page after page, as the rows are read, so a firm with more
 * than one window of projects has every code (it read the first 200 and printed the rest blank); a read that fails is the
 * export's refusal, never a file of blank codes reported as complete.
 */
async function projectCodes(client: ApiClient): Promise<Map<string, string> | Exclude<ExportResult, { kind: 'ok' }>> {
  const projects = await everyRow((cursor) => load(client, API_ROUTES.listProjects, { query: pageQuery(cursor) }));
  if (projects.kind !== 'ok') return projects;
  // a code is typed by whoever made the project: guarded as every typed cell is, once, for every export that prints one
  return new Map(projects.data.map((p) => [p.id, text(p.code)] as const));
}

export interface ExportList {
  readonly filename: string;
  /** A power the export needs beyond `export_data`, where its screen answers to one (the Reports Center's). */
  readonly action?: string;
  /** The file is of a period (a report that takes one): its name says which, `q` or `fy` (O-07). */
  readonly period?: true;
  /** The file is of a quarter (the 26Q, the one list that reads `quarter`): its name says which, as the request names it. */
  readonly quarter?: true;
  /**
   * The project the rows are narrowed to, read from the request by the same reader `rows` narrows with, or `null` when they
   * are not narrowed. Absent on a list that never narrows to a project. The file is named for this project and no other, so
   * a name cannot say one project while the rows hold every project's.
   */
  readonly narrowedTo?: (params: Params) => string | null;
  readonly headers: readonly string[];
  /** `today` is the IST day the file is named for, so a document dated inside it cannot name another day. */
  readonly rows: (client: ApiClient, params: Params, today: string) => Promise<ExportResult>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A value as it may sit in a file name and in the header that carries it: letters, digits and hyphens only. */
function nameToken(value: string): string {
  return value.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/**
 * The name a file downloads as (O-07): the list, then what it is of — the project's code, the quarter, the period — then
 * the day. Two projects' files, or two quarters', are two names, and a file dropped in a folder says what it is. Each part
 * is there only when the rows are of it: the project the list narrows its rows to (`narrowedTo`), and a quarter only on the
 * list that reads one, so a list that ignores a parameter is not named for it. A project the caller cannot read is left out
 * of the name, not named: the rows are refused for it all the same.
 */
export async function fileNameFor(client: ApiClient, spec: ExportList, params: Params, day: string): Promise<string> {
  const parts: string[] = [spec.filename];
  // the project the rows are narrowed to, read by the reader the rows narrow with: none when they are not narrowed
  const id = spec.narrowedTo?.(params) ?? null;
  if (id !== null && UUID.test(id)) {
    const project = await load(client, API_ROUTES.getProject, { params: { projectId: id } });
    const code = project.kind === 'ok' ? nameToken(project.data.code) : '';
    if (code !== '') parts.push(code);
  }
  const quarter = spec.quarter === true ? params.get('quarter') : null;
  if (quarter !== null && /^\d{4}-\d{2}-Q[1-4]$/.test(quarter)) parts.push(quarter.toLowerCase());
  if (spec.period === true) parts.push(params.get('period') === 'q' ? 'q' : 'fy');
  parts.push(day);
  return `${parts.join('-')}.csv`;
}

export const EXPORT_LISTS: Readonly<Record<string, ExportList>> = {
  leads: {
    filename: 'leads',
    headers: ['Client', 'Stage', 'Estimated value', 'Probability %', 'Next step on', 'Next step', 'Closed on'],
    async rows(client, params) {
      const all = await everyRow((cursor) =>
        load(client, API_ROUTES.listLeads, {
          query: { ...pageQuery(cursor), ...opt(params, 'stage'), ...opt(params, 'sort'), ...opt(params, 'q') },
        }),
      );
      if (all.kind !== 'ok') return all;
      return {
        kind: 'ok',
        rows: all.data.map((l) => [
          text(l.clientName),
          stageWord(l.stage),
          rupees(l.estimatedValue),
          String(l.probabilityPct),
          l.nextFollowupOn ?? '',
          nextStepWord(l.nextFollowupKind),
          l.closedOn ?? '',
        ]),
      };
    },
  },

  projects: {
    filename: 'projects',
    headers: ['Code', 'Project', 'Client', 'State', 'Health', 'Contract', 'Ordered so far', 'Margin at risk', 'Margin status'],
    async rows(client, params) {
      const all = await everyRow((cursor) =>
        // the tab and the search the screen holds (CF-RG-21)
        load(client, API_ROUTES.listProjects, { query: { ...pageQuery(cursor), ...opt(params, 'state'), ...opt(params, 'q') } }),
      );
      if (all.kind !== 'ok') return all;
      // The rollup answers for at most 200 ids at a time.
      const figures = new Map<string, { health: string; committed: string; atRisk: string | null; status: string }>();
      for (let start = 0; start < all.data.length; start += 200) {
        const ids = all.data.slice(start, start + 200).map((p) => p.id);
        const rollup = await load(client, API_ROUTES.projectRollup, { query: { ids: ids.join(',') } });
        if (rollup.kind !== 'ok') return rollup;
        for (const r of rollup.data.items) {
          figures.set(r.id, { health: r.health, committed: r.committed, atRisk: r.margin.atRisk, status: r.margin.status });
        }
      }
      return {
        kind: 'ok',
        rows: all.data.map((p) => {
          const f = figures.get(p.id);
          return [
            text(p.code),
            text(p.name),
            text(p.clientName),
            projectStateWord(p.state),
            f === undefined ? '' : healthWord(f.health),
            rupees(p.contractValue),
            rupees(f?.committed ?? null),
            rupees(f?.atRisk ?? null),
            f === undefined ? '' : marginWord(f.status),
          ];
        }),
      };
    },
  },

  orders: {
    filename: 'purchase-orders',
    headers: ['Number', 'Vendor', 'Project', 'State', 'Taxable', 'GST', 'Gross', 'Raised on'],
    narrowedTo: orderProject,
    async rows(client, params) {
      const project = orderProject(params);
      const all = await everyRow((cursor) =>
        load(client, API_ROUTES.listPurchaseOrders, {
          query: {
            ...pageQuery(cursor),
            ...opt(params, 'sort'),
            ...opt(params, 'state'),
            ...opt(params, 'vendor', 'vendorId'),
            ...(project === null ? {} : { projectId: project }),
            ...opt(params, 'q'),
          },
        }),
      );
      if (all.kind !== 'ok') return all;
      const codes = await projectCodes(client);
      if (!(codes instanceof Map)) return codes;
      return {
        kind: 'ok',
        rows: all.data.map((o) => [
          text(o.number),
          text(o.vendorName ?? ''),
          o.projectId === null ? '' : (codes.get(o.projectId) ?? ''),
          orderStateWord(o.state),
          rupees(o.taxable),
          rupees(o.gst),
          rupees(o.gross),
          indiaDay(o.createdAt),
        ]),
      };
    },
  },

  vendors: {
    filename: 'vendors',
    headers: ['Code', 'Vendor', 'GSTIN', 'PAN', 'Status', 'Open orders', 'Open orders total', 'Agreed rates', 'Last ordered'],
    async rows(client, params) {
      const all = await everyRow((cursor) =>
        // the status filter too: "Inactive" exports the inactive vendors, not every one (CF-RG-62)
        load(client, API_ROUTES.listVendors, { query: { ...pageQuery(cursor), ...opt(params, 'status'), ...opt(params, 'q'), ...opt(params, 'sort') } }),
      );
      if (all.kind !== 'ok') return all;
      return {
        kind: 'ok',
        rows: all.data.map((v) => [
          text(v.code),
          text(v.name),
          v.gstin ?? '',
          v.pan ?? '',
          statusWord(v.status),
          String(v.openOrders),
          rupees(v.openOrdersTotal),
          String(v.contractCount),
          v.lastOrderedAt === null ? '' : indiaDay(v.lastOrderedAt),
        ]),
      };
    },
  },

  bills: {
    filename: 'bills',
    headers: ['Bill', 'Vendor', 'Order', 'Claimed', 'Taxable value', 'GST', 'State', 'Submitted', 'Due on', 'Paid on'],
    narrowedTo: projectOfId,
    async rows(client, params, today) {
      const project = projectOf(params);
      if (project === null) return NOT_A_PROJECT;
      const all = await everyRow((cursor) =>
        load(client, API_ROUTES.listBills, {
          query: { ...pageQuery(cursor), ...opt(params, 'view'), ...project, ...opt(params, 'vendor', 'vendorId'), ...opt(params, 'q') },
        }),
      );
      if (all.kind !== 'ok') return all;
      return {
        kind: 'ok',
        rows: all.data.map((b) => [
          text(b.billNumber),
          text(b.vendorName),
          text(b.orderNumber),
          rupees(b.amountClaimed),
          b.taxableAmount === null ? '' : rupees(b.taxableAmount),
          b.gstAmount === null ? '' : rupees(b.gstAmount),
          billStateWord(b, today),
          indiaDay(b.submittedAt),
          b.dueOn ?? '',
          b.paidOn ?? '',
        ]),
      };
    },
  },

  payments: {
    filename: 'payments',
    headers: [
      'Voucher',
      'Paid on',
      'Paid to',
      'PAN',
      'Bill',
      'Gross',
      'Taxable value',
      'GST',
      'Section',
      'Rate',
      'Tax deducted',
      'Retention withheld',
      'Net paid',
      'Reference',
      'Rates',
    ],
    async rows(client, params) {
      const all = await everyRow((cursor) =>
        load(client, API_ROUTES.listPayments, { query: { ...pageQuery(cursor), ...opt(params, 'vendor', 'vendorId'), ...opt(params, 'q') } }),
      );
      if (all.kind !== 'ok') return all;
      return {
        kind: 'ok',
        rows: all.data.map((p) => [
          text(p.number),
          p.paidOn,
          text(p.payeeName),
          p.payeePan ?? '',
          text(p.billNumber ?? ''),
          rupees(p.grossAmount),
          rupees(p.taxableAmount),
          rupees(p.gstAmount),
          p.tdsSection ?? '',
          rateWord(p.tdsRateBp),
          rupees(p.tdsAmount),
          rupees(p.retentionWithheld),
          rupees(p.netPaid),
          text(p.reference),
          p.provisional ? 'provisional' : 'verified',
        ]),
      };
    },
  },

  retention: {
    filename: 'retention',
    headers: ['Order', 'Vendor', 'Rate', 'Withheld', 'Released', 'Held now', 'Stage'],
    async rows(client, params) {
      const all = await everyRow((cursor) =>
        load(client, API_ROUTES.listRetentionPositions, { query: { ...pageQuery(cursor), ...opt(params, 'stage') } }),
      );
      if (all.kind !== 'ok') return all;
      return {
        kind: 'ok',
        rows: all.data.map((p) => [
          text(p.orderNumber ?? ''),
          text(p.vendorName ?? ''),
          rateWord(p.retentionRateBp),
          rupees(p.withheld),
          rupees(p.released),
          rupees(p.held),
          statusWord(p.stage),
        ]),
      };
    },
  },

  'form-26q': {
    filename: 'form-26q',
    quarter: true,
    headers: [...FORM_26Q_HEADERS],
    /** The quarter's 26Q as a document (O-05): `form-26q-document.ts` lays it out from the statement. */
    async rows(client, params) {
      const statement = await load(client, API_ROUTES.form26Q, { query: opt(params, 'quarter') });
      if (statement.kind !== 'ok') return statement;
      const s = statement.data;
      if (s.status === 'absent') {
        return { kind: 'refused', error: { code: 'CONFLICT', message: s.why } };
      }
      return form26qDocument(s);
    },
  },

  'client-invoices': {
    filename: 'client-invoices',
    headers: [
      'Invoice',
      'Dated',
      'Client',
      'Client GSTIN',
      'Project',
      'Place of supply',
      'Taxable value',
      'CGST',
      'SGST',
      'IGST',
      'Round off',
      'Total',
      'Received',
      'Due',
      'Expected',
      'Certified',
      'State',
      'Rates',
    ],
    narrowedTo: projectOfId,
    async rows(client, params) {
      const project = projectOf(params);
      if (project === null) return NOT_A_PROJECT;
      const all = await everyRow((cursor) =>
        load(client, API_ROUTES.listClientInvoices, { query: { ...pageQuery(cursor), ...project, ...opt(params, 'state'), ...opt(params, 'q') } }),
      );
      if (all.kind !== 'ok') return all;
      return {
        kind: 'ok',
        rows: all.data.map((i) => [
          text(i.number),
          i.invoiceDate,
          text(i.clientName),
          i.clientGstin ?? '',
          text(i.projectCode),
          placeOfSupplyWord(i.placeOfSupply),
          rupees(i.taxable),
          rupees(i.cgst),
          rupees(i.sgst),
          rupees(i.igst),
          rupees(i.roundOff),
          rupees(i.total),
          rupees(i.received),
          rupees(i.balance),
          i.expectedOn,
          i.certifiedOn ?? '',
          statusWord(i.state),
          i.provisional ? 'provisional' : 'verified',
        ]),
      };
    },
  },

  rates: {
    filename: 'agreed-rates',
    headers: ['Order', 'Vendor', 'Line', 'Description', 'Trade', 'Agreed rate', 'Paid rate', 'Above agreed'],
    async rows(client, params) {
      const all = await everyRow((cursor) =>
        load(client, API_ROUTES.listRateDeviations, { query: { ...pageQuery(cursor), ...opt(params, 'trade', 'tradeCode') } }),
      );
      if (all.kind !== 'ok') return all;
      return {
        kind: 'ok',
        rows: all.data.map((d) => [
          text(d.purchaseOrderNumber),
          text(d.vendorName),
          String(d.lineNo),
          text(d.description),
          text(d.tradeCode),
          rupees(d.contractedUnitRatePaise),
          rupees(d.actualUnitRatePaise),
          formatBasisPoints(d.excessBp),
        ]),
      };
    },
  },

  stock: {
    filename: 'stock',
    headers: ['Item', 'Warehouse', 'On hand', 'Unit', 'Reorder at', 'Level %', 'At the gate', 'Value'],
    async rows(client, params) {
      const all = await everyRow((cursor) =>
        load(client, API_ROUTES.listStock, { query: { ...pageQuery(cursor), ...opt(params, 'site', 'warehouse'), ...opt(params, 'q') } }),
      );
      if (all.kind !== 'ok') return all;
      return {
        kind: 'ok',
        rows: all.data.map((s) => [
          text(s.name),
          text(s.warehouse),
          quantity(s.quantityMicros),
          text(s.uom),
          quantity(s.reorderLevel),
          s.levelPct === null ? '' : String(s.levelPct),
          quantity(s.awaitingCheckInMicros),
          rupees(s.valuePaise),
        ]),
      };
    },
  },

  documents: {
    filename: 'documents',
    // the project and the record each file is on: four projects' "Commercial proposal" were four identical rows (O-06)
    headers: ['File', 'Folder', 'Type', 'Size (bytes)', 'Registered on', 'Project', 'Record'],
    narrowedTo: projectOfId,
    async rows(client, params) {
      const project = projectOf(params);
      if (project === null) return NOT_A_PROJECT;
      const all = await everyRow((cursor) =>
        load(client, API_ROUTES.listDocuments, { query: { ...pageQuery(cursor), ...opt(params, 'q'), ...opt(params, 'folder'), ...project } }),
      );
      if (all.kind !== 'ok') return all;
      const codes = await projectCodes(client);
      if (!(codes instanceof Map)) return codes;
      return {
        kind: 'ok',
        rows: all.data.map((d) => [
          text(d.fileName),
          // a folder is typed by whoever registered the file: guarded as every typed cell is (RPT-C-32)
          text(d.entityType),
          d.contentType,
          String(d.sizeBytes),
          indiaDay(d.createdAt),
          d.projectId === null ? '' : (codes.get(d.projectId) ?? ''),
          text(d.entityId),
        ]),
      };
    },
  },

  'site-reports': {
    filename: 'daily-reports',
    headers: ['Day', 'Project', 'Filed', 'On site', 'Notes'],
    narrowedTo: projectOfId,
    async rows(client, params) {
      const project = projectOf(params);
      if (project === null) return NOT_A_PROJECT;
      const sort = params.get('sort') === 'date:asc' ? 'asc' : 'desc';
      const all = await everyRow((cursor) =>
        load(client, API_ROUTES.listDailyReports, {
          query: { ...pageQuery(cursor), sort, ...project },
        }),
      );
      if (all.kind !== 'ok') return all;
      const codes = await projectCodes(client);
      if (!(codes instanceof Map)) return codes;
      return {
        kind: 'ok',
        rows: all.data.map((r) => [
          r.reportDate,
          codes.get(r.projectId) ?? '',
          r.submitted ? 'Filed' : 'Draft',
          r.headCount === null ? '' : String(r.headCount),
          text(r.notes),
        ]),
      };
    },
  },

  imprest: {
    filename: 'imprest',
    headers: ['Purpose', 'Requested', 'Sanctioned', 'Reconciled', 'Status'],
    narrowedTo: projectIdOf,
    async rows(client, params) {
      const projectId = projectIdOf(params);
      if (projectId === null) return MISSING_PROJECT;
      const all = await everyRow((cursor) =>
        load(client, API_ROUTES.listImprest, { params: { projectId }, query: pageQuery(cursor) }),
      );
      if (all.kind !== 'ok') return all;
      return {
        kind: 'ok',
        rows: all.data.map((i) => [
          text(i.purpose),
          rupees(i.amountRequested),
          rupees(i.amountSanctioned),
          rupees(i.amountReconciled),
          statusWord(i.status),
        ]),
      };
    },
  },

  measurements: {
    filename: 'measurements',
    headers: ['Measured on', 'Description', 'Location', 'Quantity', 'Unit', 'Signed by client', 'Signed by site'],
    narrowedTo: projectIdOf,
    async rows(client, params) {
      const projectId = projectIdOf(params);
      if (projectId === null) return MISSING_PROJECT;
      const all = await everyRow((cursor) =>
        load(client, API_ROUTES.listMeasurements, { params: { projectId }, query: pageQuery(cursor) }),
      );
      if (all.kind !== 'ok') return all;
      return {
        kind: 'ok',
        rows: all.data.map((m) => [
          m.measuredOn,
          text(m.description),
          text(m.location),
          quantity(m.measuredMicros),
          text(m.uom),
          text(m.signedByClient),
          text(m.signedBySite),
        ]),
      };
    },
  },

  recces: {
    filename: 'site-surveys',
    headers: ['Surveyed on', 'Floor', 'Floors', 'Condition', 'Handover on', 'Status'],
    narrowedTo: projectIdOf,
    async rows(client, params) {
      const projectId = projectIdOf(params);
      if (projectId === null) return MISSING_PROJECT;
      const all = await everyRow((cursor) =>
        load(client, API_ROUTES.listRecces, { params: { projectId }, query: pageQuery(cursor) }),
      );
      if (all.kind !== 'ok') return all;
      return {
        kind: 'ok',
        rows: all.data.map((r) => [
          r.recceOn,
          text(r.floorNumber),
          String(r.numFloors),
          text(siteConditionWord(r.siteCondition)),
          r.handoverOn ?? '',
          sentence(r.status),
        ]),
      };
    },
  },

  boq: {
    filename: 'boq',
    headers: [...BOQ_DOCUMENT_HEADERS],
    narrowedTo: projectIdOf,
    /** The BOQ as the document a client is sent (CF-TST-03): `boq-document.ts` lays it out from the server's figures. */
    async rows(client, params, today) {
      const projectId = projectIdOf(params);
      if (projectId === null) return MISSING_PROJECT;
      const [boq, project, firm, company] = await Promise.all([
        load(client, API_ROUTES.projectBoq, { params: { projectId } }),
        load(client, API_ROUTES.getProject, { params: { projectId } }),
        load(client, API_ROUTES.tenantSettings, {}),
        load(client, API_ROUTES.companyProfile, {}),
      ]);
      if (boq.kind !== 'ok') return boq;
      if (project.kind !== 'ok') return project;
      if (firm.kind !== 'ok') return firm;
      if (company.kind !== 'ok') return company;
      // GST at the works-contract rate on the BOQ's own total, dated the document's day: finance's figure
      const gst = await load(client, API_ROUTES.gstEstimate, { query: { taxable: boq.data.totals.value, on: today } });
      if (gst.kind !== 'ok') return gst;
      return boqDocument({ boq: boq.data, project: project.data, firm: firm.data, company: company.data, gst: gst.data, day: today });
    },
  },

  variations: {
    filename: 'variations',
    headers: ['Number', 'Title', 'Cost impact', 'State', 'Decided on'],
    narrowedTo: projectIdOf,
    async rows(client, params) {
      const projectId = projectIdOf(params);
      if (projectId === null) return MISSING_PROJECT;
      const variations = await load(client, API_ROUTES.listChangeOrders, { params: { projectId } });
      if (variations.kind !== 'ok') return variations;
      return {
        kind: 'ok',
        rows: variations.data.items.map((v) => [
          text(v.number),
          text(v.title),
          rupees(v.costImpact),
          variationStateWord(v.state),
          v.decidedAt === null ? '' : indiaDay(v.decidedAt),
        ]),
      };
    },
  },
};

/**
 * The Reports Center's nine, on the same path as every list: `report-<key>`,
 * with the report's own parameters (`period`, `projectId`). The rows are the
 * run's, a money cell printed in rupees like every other export.
 */
for (const report of REPORTS) {
  (EXPORT_LISTS as Record<string, ExportList>)[exportListOf(report.key)] = {
    filename: exportListOf(report.key),
    // the Reports Center answers to "See analytics" (`lib/routes.ts`): its file is not easier to take than its screen
    action: 'view_analytics',
    ...(report.params.includes('period') ? { period: true as const } : {}),
    // a report that narrows reads its project as the rows below do; one that does not is named for no project
    ...(report.narrows ? { narrowedTo: projectIdOf } : {}),
    headers: [],
    async rows(client, params) {
      const words = await load(client, API_ROUTES.terminology, {});
      const t = termsFor(words.kind === 'ok' ? words.data : null);
      const period = params.get('period') === 'q' ? 'q' : 'fy';
      const projectId = report.narrows ? projectIdOf(params) : null;
      const result = await report.run(client, { period, projectId }, t);
      if (result.kind !== 'ok') return result.kind === 'unreachable' ? { kind: 'unreachable' } : { kind: 'refused', error: result.error };
      return {
        kind: 'ok',
        headers: result.run.columns.map((c) => c.label),
        rows: result.run.rows.map((row) => row.map((cell) => (cell.money === undefined ? text(cell.text) : rupees(cell.money)))),
      };
    },
  };
}
