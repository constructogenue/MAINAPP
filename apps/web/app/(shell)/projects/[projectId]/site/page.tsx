import { projectForRender } from '../../../../../lib/project-for-render';
import type { ReactNode } from "react";
import Link from "next/link";
import { API_ROUTES } from "@cog/contracts";
import { apiAsCaller } from "../../../../../lib/api";
import { Absent, labelOf, load, type Options } from "@cog/design-system";
import { Empty, Notice, Pager, Section, Pill, Refusal, Stat, StatRow, UnreachableState } from "@cog/design-system";
import { pageLinks, pageState } from "../../../../../lib/paging";
import type { PillTone } from "@cog/design-system";
import { FileReportButton, NewProjectDailyReportForm, RaiseSiteIssueForm, ResolveSiteIssueForm } from "./forms";
import { RegisterDocumentForm } from "../../../documents/forms";
import { ProjectHead, isReadOnly } from '../header';
import { mondayOf } from '../../../../../lib/week';

export const dynamic = "force-dynamic";

const FILED_LABEL: Options = [
  ["true", "Filed"],
  ["false", "Draft"],
];

function filedTone(submitted: boolean): PillTone {
  return submitted ? "ok" : "idle";
}

/**
 * Site · Daily log, for one project.
 *
 * This is the design's "day card" (`.daysum`/`.photos` in
 * `docs/design/08-site.html`) — re-scoped to what `dailyReport` and
 * `weeklyAggregate` actually return.
 *
 * `weeklyAggregate` genuinely does carry a manpower figure — `personDays` and
 * `personDaysByTrade`, server-computed — so "This week" below is real, not
 * absent. It is a **week's** total, though, not the single day's headcount
 * the design draws (14 electricians · 9 carpenters · … for one date); nothing
 * returns that. The most recent report itself carries only
 * `reportDate`, `submitted` and `notes` — no manpower, no issues, no photos —
 * so the "day card" proper shows exactly those three and says what is missing
 * rather than drawing four mostly-dashed boxes.
 */
export default async function ProjectSitePage({
  params,
  searchParams,
}: {
  params: Promise<{ projectId: string }>;
  searchParams: Promise<Record<string, string | undefined>>;
}): Promise<ReactNode> {
  const { projectId } = await params;
  const sp = await searchParams;
  // This project's reports, latest first, one window at a time — the
  // endpoint filters by project and orders by day; nothing is sorted here.
  const paging = pageState(sp);
  const issuePaging = pageState(sp, "s");
  const client = await apiAsCaller();
  const [reports, weekly, issues, owner, documents] = await Promise.all([
    load(client, API_ROUTES.listDailyReports, {
      query: { ...paging.query, projectId },
    }),
    // the route answers a week it is asked for, and refuses a call that names none (CF-PO-17): this week, Monday in India's time
    load(client, API_ROUTES.weeklyAggregate, { params: { projectId }, query: { weekStart: mondayOf() } }),
    load(client, API_ROUTES.listSiteIssues, {
      query: { ...issuePaging.query, projectId, status: "open" },
    }),
    projectForRender(projectId),
    load(client, API_ROUTES.listDocuments, { query: { projectId, limit: "20" } }),
  ]);
  // a project handed over, closed or lost takes no report, filing or issue: the server refuses each, so nothing offers one
  // (CF-PO-18)
  const worked = owner.kind !== "ok" || !isReadOnly(owner.data);

  if (reports.kind === "unreachable") return <UnreachableState />;
  if (reports.kind === "refused") return <Refusal error={reports.error} />;

  const ownReports = reports.data.items;
  // the latest report is the list's first row: where this page sits is the server's to say, not the address's (D-14)
  const latest = reports.data.position === 0 ? ownReports[0] : undefined;
  const hrefFor = (overrides: Record<string, string | undefined>): string => {
    const qp = new URLSearchParams();
    const merged: Record<string, string | undefined> = { ...sp, ...overrides };
    for (const [key, value] of Object.entries(merged)) {
      if (value !== undefined && value !== "") qp.set(key, value);
    }
    const qs = qp.toString();
    return qs === ""
      ? `/projects/${projectId}/site`
      : `/projects/${projectId}/site?${qs}`;
  };
  const links = pageLinks(paging, reports.data, hrefFor);
  const issueLinks =
    issues.kind === "ok" ? pageLinks(issuePaging, issues.data, hrefFor) : null;

  return (
    <>
      <ProjectHead projectId={projectId} section="Build" title="Site" />
      {weekly.kind === "ok" ? (
        <Section bare
          title="This week"
          sub={`${weekly.data.weekStart} – ${weekly.data.weekEnd}`}
        >
          <StatRow n={3}>
            <Stat
              label="Reported days"
              value={`${weekly.data.reportedDays} of 7`}
              note={
                weekly.data.missingDates.length === 0
                  ? "Every day this week is reported."
                  : `Still to file: ${weekly.data.missingDates.join(", ")}`
              }
            />
            <Stat
              label="Person-days this week"
              value={weekly.data.personDays}
              note={
                Object.entries(weekly.data.personDaysByTrade).length === 0
                  ? undefined
                  : Object.entries(weekly.data.personDaysByTrade)
                      .map(([trade, days]) => `${days} ${trade}`)
                      .join(" · ")
              }
            />
            <Stat
              label="Issuable"
              value={weekly.data.issuable ? "Yes" : "Not yet"}
              text
              note={
                weekly.data.issuable
                  ? undefined
                  : "Blocked until every day in the week is filed."
              }
            />
          </StatRow>
        </Section>
      ) : weekly.kind === "refused" ? (
        <Section bare title="This week">
          <Refusal error={weekly.error} />
        </Section>
      ) : (
        <Section bare title="This week">
          <Empty illustration="unreachable" title="This week could not be read" size="narrow">
            The week’s figures did not come back. Reload the page to ask again.
          </Empty>
        </Section>
      )}

      <Section bare
        title={
          latest === undefined
            ? "Daily log"
            : `Latest report — ${latest.reportDate}`
        }
      >
        {latest === undefined ? (
          <Empty
            illustration="daily"
            title="No daily reports for this project yet"
          >
            Record the first one below.
          </Empty>
        ) : (
          <div className="card-b">
            <p>
              <Pill tone={filedTone(latest.submitted)}>
                {labelOf(FILED_LABEL, String(latest.submitted))}
              </Pill>
            </p>
            <p>
              {latest.headCount === null
                ? "No head count recorded."
                : `${latest.headCount} on site.`}
            </p>
            <p>
              {latest.notes === "" ? (
                <span className="muted">No notes filed.</span>
              ) : (
                latest.notes
              )}
            </p>
          </div>
        )}
        <Notice tone="info" title="Site photographs & vault">
          {documents.kind === "ok" && documents.data.items.length > 0 ? (
            <>
              {String(documents.data.items.length)} file{documents.data.items.length === 1 ? "" : "s"} in the project vault.{" "}
            </>
          ) : (
            <>No site photographs uploaded yet. </>
          )}
          <Link href={`/projects/${projectId}/documents`}>Upload or view site photos in Documents</Link>.
        </Notice>
      </Section>

      <Section bare
        title="Open site issues"
        {...(issues.kind === "ok" ? { sub: `${issues.data.count} open` } : {})}
      >
        {issues.kind !== "ok" ? (
          <div className="card-b">
            <Absent why="The issues for this project could not be read." />
          </div>
        ) : issues.data.count === 0 ? (
          <Empty illustration="daily" title="Nothing is open on this site">
            Raise one below when something stops or slows the work.
          </Empty>
        ) : (
          <div className="tbl-wrap">
            {/* Issue(1) · Severity(2, decision) · Raised(3) · action */}
            <table className="tbl" data-priority="">
              <thead>
                <tr>
                  <th data-p="1">Issue</th>
                  <th data-p="2">Severity</th>
                  <th data-p="3">Raised</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {issues.data.items.map((issue) => (
                  <tr key={issue.id}>
                    <td data-p="1">{issue.title}</td>
                    <td data-p="2" data-label="Severity">
                      <Pill tone={issue.severity === "blocking" ? "bad" : issue.severity === "major" ? "warn" : "idle"}>
                        {issue.severity === "blocking" ? "Stops work" : issue.severity === "major" ? "Major" : "Minor"}
                      </Pill>
                    </td>
                    <td data-p="3" data-label="Raised">
                      {issue.raisedOn}
                    </td>
                    <td>{worked ? <ResolveSiteIssueForm issueId={issue.id} /> : null}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {issueLinks === null ? null : (
              <Pager
                shown={issueLinks.shown}
                of={issues.data.count}
                unit="issues"
                next={issueLinks.next}
                prev={issueLinks.prev}
              />
            )}
          </div>
        )}
        {worked ? (
          <div className="card-b">
            <RaiseSiteIssueForm projectId={projectId} />
          </div>
        ) : null}
      </Section>

      {ownReports.length > 0 ? (
        <Section bare title="All reports for this project">
          <div className="tbl-wrap">
            {/* Day(1) · Status(2, decision) · Notes(3) */}
            <table className="tbl" data-priority="">
              <thead>
                <tr>
                  <th data-p="1">Day</th>
                  <th data-p="2">Status</th>
                  <th className="num" data-p="3">On site</th>
                  <th data-p="3">Notes</th>
                </tr>
              </thead>
              <tbody>
                {ownReports.map((r) => (
                  <tr key={r.id}>
                    <td data-p="1">{r.reportDate}</td>
                    <td data-p="2" data-label="Status">
                      <Pill tone={filedTone(r.submitted)}>
                        {labelOf(FILED_LABEL, String(r.submitted))}
                      </Pill>
                      {/* a draft is filed from here (CF-PO-18); a filed one is on record */}
                      {r.submitted || !worked ? null : <FileReportButton reportId={r.id} />}
                    </td>
                    <td className="num" data-p="3" data-label="On site">
                      {r.headCount === null ? <span className="muted">—</span> : r.headCount}
                    </td>
                    <td data-p="3" data-label="Notes">
                      {r.notes === "" ? (
                        <span className="muted">—</span>
                      ) : (
                        r.notes
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <Pager
              shown={links.shown}
              of={reports.data.count}
              unit="reports"
              next={links.next}
              prev={links.prev}
            />
          </div>
        </Section>
      ) : null}

      {worked ? (
        <Section bare title="Record a daily report">
          <div className="card-b">
            <NewProjectDailyReportForm projectId={projectId} />
          </div>
        </Section>
      ) : null}

      <Section
        bare
        title="Site photos & documents"
        {...(documents.kind === "ok" ? { sub: `${String(documents.data.items.length)} files in vault` } : {})}
      >
        {documents.kind === "ok" && documents.data.items.length > 0 ? (
          <ul className="list">
            {documents.data.items.map((doc) => (
              <li key={doc.id}>
                <div>
                  <strong>{doc.fileName}</strong>
                  <span className="muted"> · {doc.contentType}</span>
                </div>
                <Link className="btn sm" href={`/documents/${doc.id}/download?projectId=${projectId}`}>
                  Download
                </Link>
              </li>
            ))}
          </ul>
        ) : (
          <div className="card-b">
            <p className="muted">No site photos or files uploaded yet.</p>
          </div>
        )}
        {worked ? (
          <div className="card-b">
            <RegisterDocumentForm
              record={{
                entityType: "project",
                entityId: projectId,
                projectId,
                base: `/projects/${projectId}/site`,
                what: `Upload a site photo or progress document to ${owner.kind === "ok" ? owner.data.code : "this project"}.`,
              }}
            />
          </div>
        ) : null}
      </Section>

      <p className="showing">
        <Link href="/site-reports">Every site&rsquo;s daily reports</Link>
      </p>
    </>
  );
}
