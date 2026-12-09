import type { ReactNode } from 'react';
import Link from 'next/link';
import { API_ROUTES } from '@cog/contracts';
import {
  DayDate,
  Empty,
  Icon,
  ListTable,
  PageHeader,
  Pill,
  Progress,
  Refusal,
  Section,
  Stat,
  StatRow,
  UnreachableState,
  load,
  type Column,
  type Row,
} from '@cog/design-system';
import { apiAsCaller } from '../../../../../lib/api';
import { ProjectHead } from '../header';
import { NotFoundOrSwitchedOff } from '../module-off';

export const metadata = { title: 'Schedule · Construct-O-Genie' };
export const dynamic = 'force-dynamic';

const TONE: Record<string, 'ok' | 'warn' | 'bad' | 'active' | 'idle'> = {
  not_started: 'idle',
  in_progress: 'active',
  delayed: 'bad',
  complete: 'ok',
};

const LABEL: Record<string, string> = {
  not_started: 'Not started',
  in_progress: 'In progress',
  delayed: 'Delayed',
  complete: 'Complete',
};

const SCHEDULE_COLS: readonly Column[] = [
  { key: 'task', label: 'Task / Milestone', p: 1 },
  { key: 'trade', label: 'Trade', p: 3 },
  { key: 'planned', label: 'Planned window', p: 2 },
  { key: 'actual', label: 'Actual', p: 3 },
  { key: 'timeline', label: 'Timeline', p: 2 },
  { key: 'status', label: 'Status', p: 2 },
];

function statusProgressPct(status: string): number {
  if (status === 'complete') return 100;
  if (status === 'in_progress') return 60;
  if (status === 'delayed') return 40;
  return 0;
}

export default async function ProjectSchedulePage({
  params,
}: {
  params: Promise<{ projectId: string }>;
}): Promise<ReactNode> {
  const { projectId } = await params;
  const api = await apiAsCaller();
  const milestones = await load(api, API_ROUTES.milestonesForProject, {
    params: { projectId },
  });

  if (milestones.kind === 'unreachable') return <UnreachableState />;
  if (milestones.kind === 'refused') {
    return milestones.error.code === 'NOT_FOUND' ? (
      <NotFoundOrSwitchedOff projectId={projectId} moduleKey="delivery_milestones" section="Build" title="Schedule" />
    ) : (
      <Refusal error={milestones.error} />
    );
  }

  const items = [...milestones.data.items].sort((a, b) => a.plannedStart.localeCompare(b.plannedStart));
  const total = items.length;
  const completed = items.filter((m) => m.status === 'complete').length;
  const inProgress = items.filter((m) => m.status === 'in_progress').length;
  const delayed = items.filter((m) => m.status === 'delayed' || (m.daysLate ?? 0) > 0).length;

  const dayMs = 86_400_000;
  let minStartMs = 0;
  let maxFinishMs = 0;
  if (items.length > 0) {
    minStartMs = Date.parse(items[0]?.plannedStart ?? '');
    maxFinishMs = Date.parse(items[0]?.plannedFinish ?? '');
    for (const m of items) {
      const s = Date.parse(m.plannedStart);
      const f = Date.parse(m.plannedFinish);
      if (s < minStartMs) minStartMs = s;
      if (f > maxFinishMs) maxFinishMs = f;
    }
  }
  const rawSpanDays = (maxFinishMs - minStartMs) / dayMs + 1;
  const spanDays = rawSpanDays > 1 ? rawSpanDays : 1;
  const todayMs = Date.now();
  const todayX =
    items.length > 0 && todayMs >= minStartMs && todayMs <= maxFinishMs
      ? 220 + ((todayMs - minStartMs) / (spanDays * dayMs)) * 560
      : null;
  const rawHeight = items.length * 32 + 36;
  const ganttHeight = rawHeight > 80 ? rawHeight : 80;

  const rows: Row[] = items.map((m) => {
    const pct = statusProgressPct(m.status);
    return {
      key: m.id,
      cells: [
        <span key="t">
          <strong>{m.name}</strong>
          <span className="sub">
            {m.responsibleParty || 'Unassigned'}
            {m.delayReason ? ` · ${m.delayReason}` : ''}
          </span>
        </span>,
        m.trade || 'General',
        <span key="pw" className="nowrap">
          <DayDate iso={m.plannedStart} /> – <DayDate iso={m.plannedFinish} />
        </span>,
        m.actualStart ? (
          <span key="aw" className="nowrap">
            <DayDate iso={m.actualStart} />
            {m.actualFinish ? (
              <>
                {' – '}
                <DayDate iso={m.actualFinish} />
              </>
            ) : (
              ' – ongoing'
            )}
          </span>
        ) : (
          <span key="aw" className="muted">
            Not started
          </span>
        ),
        <span key="tl" className="prog-cell">
          <Progress pct={pct} low={m.status === 'delayed' || (m.daysLate ?? 0) > 0} />
          <small>{pct}%</small>
        </span>,
        <Pill key="st" tone={TONE[m.status] ?? 'idle'}>
          {LABEL[m.status] ?? m.status}
          {(m.daysLate ?? 0) > 0 ? ` (${m.daysLate}d late)` : ''}
        </Pill>,
      ],
    };
  });

  return (
    <>
      <ProjectHead
        projectId={projectId}
        section="Build"
        title="Project schedule"
        help="Planned vs actual project timeline, trade schedule, and delay tracking."
        primary={
          <Link className="btn primary" href={`/projects/${projectId}/milestones`}>
            <Icon name="plus" />
            Manage milestones
          </Link>
        }
      />

      <StatRow>
        <Stat label="Scheduled items" value={String(total)} />
        <Stat label="Completed" value={`${completed} / ${total}`} />
        <Stat label="In progress" value={String(inProgress)} />
        <Stat label="Delayed" value={String(delayed)} />
      </StatRow>

      {items.length > 0 ? (
        <Section title="Gantt timeline" sub={`${String(items.length)} milestones across schedule span`}>
          <div className="tbl-wrap">
            <svg
              role="img"
              aria-label="Project schedule Gantt chart"
              viewBox={`0 0 800 ${String(ganttHeight)}`}
              width="100%"
              height={ganttHeight}
            >
              <line x1="220" y1="20" x2="780" y2="20" stroke="var(--line)" strokeWidth="1" />
              <text x="220" y="14" fontSize="11" fill="var(--muted)">
                {items[0]?.plannedStart ?? ''}
              </text>
              <text x="780" y="14" fontSize="11" textAnchor="end" fill="var(--muted)">
                {items.reduce((acc, m) => (m.plannedFinish > acc ? m.plannedFinish : acc), items[0]?.plannedFinish ?? '')}
              </text>
              {todayX === null ? null : (
                <line
                  x1={todayX}
                  y1="20"
                  x2={todayX}
                  y2={ganttHeight - 8}
                  stroke="var(--warn)"
                  strokeWidth="1.5"
                  strokeDasharray="4 3"
                />
              )}
              {items.map((m, idx) => {
                const y = 32 + idx * 32;
                const rawStart = (Date.parse(m.plannedStart) - minStartMs) / dayMs;
                const startDays = rawStart > 0 ? rawStart : 0;
                const rawDur = (Date.parse(m.plannedFinish) - Date.parse(m.plannedStart)) / dayMs + 1;
                const durDays = rawDur > 1 ? rawDur : 1;
                const x = 220 + (startDays / spanDays) * 560;
                const rawW = (durDays / spanDays) * 560;
                const w = rawW > 8 ? rawW : 8;
                const fill =
                  m.status === 'complete'
                    ? 'var(--ok)'
                    : m.status === 'delayed' || (m.daysLate ?? 0) > 0
                      ? 'var(--bad)'
                      : m.status === 'in_progress'
                        ? 'var(--accent)'
                        : 'var(--muted)';
                return (
                  <g key={m.id}>
                    <text x="8" y={y + 13} fontSize="12" fill="var(--ink)">
                      {m.name.length > 26 ? `${m.name.slice(0, 25)}…` : m.name}
                    </text>
                    <rect x="220" y={y + 3} width="560" height="12" rx="3" fill="var(--surface-2, var(--bg))" />
                    <rect x={x} y={y + 3} width={w} height="12" rx="3" fill={fill} />
                  </g>
                );
              })}
            </svg>
          </div>
        </Section>
      ) : null}

      <Section
        title="Master Project Timeline"
        sub={`${total} scheduled tasks · ordered by planned start`}
        bare
        action={
          <Link className="btn" href={`/projects/${projectId}/milestones`}>
            Update progress
          </Link>
        }
      >
        {items.length === 0 ? (
          <Empty
            illustration="projects"
            title="No schedule items yet"
            action={
              <Link className="btn primary" href={`/projects/${projectId}/milestones`}>
                Add first milestone
              </Link>
            }
          >
            Add milestones with planned start and finish dates to build the project schedule.
          </Empty>
        ) : (
          <ListTable columns={SCHEDULE_COLS} rows={rows} label="Project schedule" />
        )}
      </Section>
    </>
  );
}
