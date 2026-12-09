/**
 * What a project's contract is worth, in one place.
 *
 * `projects.projects.original_value` was read as the contract value everywhere, and nothing but creating a project ever wrote
 * it, so a signed agreement and an approved variation changed nothing a reader could see: the header and the agreement
 * disagreed on one page, and a client approving a variation was told it "goes straight into the contract value" and saw the
 * same figure (RPT-F-9, CF-PRJ-07, CF-PTL-08).
 *
 * The agreed value is a signed agreement's, and the project's own until there is one. A draft is not agreed: it is what staff
 * are working on, and it reached a client's Progress the moment it was saved until this said so. The contract value is that plus
 * every approved variation. `original_value` stays what the project was created with, as CO-02 asks of it, and is filled by
 * signing only where the project was created without one.
 *
 * Which variations count is written here for the readers that list projects, and in `contractValue()` in the domain for the
 * screen that shows them. The test 'reads one contract value everywhere' in `tenant-routes.test.ts` is what holds the two together.
 *
 * SQL fragments for a statement on `projects.projects`, unaliased, whose rows the policies have already scoped.
 */
export const AGREED_VALUE_SQL = `COALESCE(
    (SELECT a.contract_value_paise FROM projects.commercial_agreements a
      WHERE a.tenant_id = projects.tenant_id AND a.project_id = projects.id AND a.status = 'signed'),
    projects.original_value)`;

export const CONTRACT_VALUE_SQL = `(${AGREED_VALUE_SQL} + COALESCE(
    (SELECT SUM(co.cost_impact) FROM projects.change_orders co
      WHERE co.tenant_id = projects.tenant_id AND co.project_id = projects.id AND co.state = 'client_approved'), 0))`;
