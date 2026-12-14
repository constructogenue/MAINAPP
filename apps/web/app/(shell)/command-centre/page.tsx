'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';

interface CommandCentreData {
  summary: {
    totalActiveProjects: number;
    onSchedule: number;
    delayed: number;
    atRisk: number;
    ahead: number;
    notStarted: number;
    criticalOverdueCount: number;
    pendingDprApprovals: number;
    procurementBlockerCount: number;
  };
  projectHealth: Array<{
    projectId: string;
    code: string;
    name: string;
    health: 'on_track' | 'at_risk' | 'delayed' | 'ahead' | 'not_started';
    weightedPlannedPct: number;
    weightedActualPct: number;
    spi: number | null;
    forecastHandover: string | null;
    delayedCount: number;
    criticalDelayedCount: number;
  }>;
  delayedAccountability: Array<{
    activityId: string;
    projectId: string;
    projectCode: string;
    activityCode: string;
    activityName: string;
    plannedFinish: string;
    forecastFinish: string;
    delayDays: number;
    variancePp: number;
    responsibleEmployee: string;
    department: string;
    blockerOwner: string;
    delayReason: string;
    recoveryCommitment: string | null;
    escalationStatus: string;
  }>;
  departmentPerformance: Array<{
    department: string;
    totalActivities: number;
    delayedActivities: number;
    avgProgressPct: number;
  }>;
  employeeWorkload: Array<{
    employeeId: string;
    employeeName: string;
    assignedActivities: number;
    delayedActivities: number;
    avgProgressPct: number;
  }>;
}

const HEALTH_BADGE: Record<string, string> = {
  on_track: 'bg-emerald-100 text-emerald-900',
  at_risk: 'bg-amber-100 text-amber-900',
  delayed: 'bg-rose-100 text-rose-900',
  ahead: 'bg-sky-100 text-sky-900',
  not_started: 'bg-stone-100 text-stone-700',
};

export default function CommandCentrePage() {
  const [data, setData] = useState<CommandCentreData | null>(null);
  const [error, setError] = useState('');
  const [sweepMsg, setSweepMsg] = useState('');

  async function load() {
    setError('');
    try {
      const r = await fetch('/api/erp/projects/command-centre');
      const res = await r.json();
      if (!r.ok || !res?.summary) {
        setError(res?.message || res?.error || `Failed to load Command Centre (${r.status})`);
        return;
      }
      setData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Network error loading Command Centre');
    }
  }

  useEffect(() => {
    void load();
  }, []);

  async function runSweep() {
    const res = await fetch('/api/erp/workflow/escalations/sweep', { method: 'POST' });
    const out = await res.json();
    setSweepMsg(`Escalation sweep complete: scanned ${out.scanned ?? 0} delayed activities, dispatched ${out.sent ?? 0} alerts.`);
  }

  if (error) {
    return (
      <div className="p-6">
        <div className="rounded-lg border border-rose-200 bg-rose-50 p-4 text-sm text-rose-900">
          {error}
        </div>
      </div>
    );
  }

  if (!data) {
    return <div className="p-6 text-sm text-stone-500">Loading Management Command Centre...</div>;
  }

  const s = data.summary;

  return (
    <div className="space-y-6 p-6">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-stone-200 pb-4">
        <div>
          <h1 className="text-2xl font-semibold text-stone-900">Management Command Centre</h1>
          <p className="text-sm text-stone-600">
            Weighted schedule progress, SPI, project health, delayed activity accountability &amp; automated escalations.
          </p>
        </div>
        <button onClick={runSweep} className="rounded bg-stone-900 px-4 py-2 text-xs font-medium text-white">
          Run Escalation Sweep
        </button>
      </div>

      {sweepMsg && <div className="rounded bg-amber-50 px-3 py-2 text-xs font-medium text-amber-900">{sweepMsg}</div>}

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-6">
        <div className="rounded-lg border border-stone-200 bg-white p-3">
          <div className="text-xs text-stone-500">Active Projects</div>
          <div className="mt-1 text-2xl font-semibold">{s.totalActiveProjects}</div>
        </div>
        <div className="rounded-lg border border-stone-200 bg-white p-3">
          <div className="text-xs text-stone-500">On Track / Ahead</div>
          <div className="mt-1 text-2xl font-semibold text-emerald-700">{s.onSchedule + s.ahead}</div>
        </div>
        <div className="rounded-lg border border-stone-200 bg-white p-3">
          <div className="text-xs text-stone-500">At Risk</div>
          <div className="mt-1 text-2xl font-semibold text-amber-700">{s.atRisk}</div>
        </div>
        <div className="rounded-lg border border-stone-200 bg-white p-3">
          <div className="text-xs text-stone-500">Delayed</div>
          <div className="mt-1 text-2xl font-semibold text-rose-700">{s.delayed}</div>
        </div>
        <div className="rounded-lg border border-stone-200 bg-white p-3">
          <div className="text-xs text-stone-500">Pending DPRs</div>
          <div className="mt-1 text-2xl font-semibold">{s.pendingDprApprovals}</div>
        </div>
        <div className="rounded-lg border border-stone-200 bg-white p-3">
          <div className="text-xs text-stone-500">Material Blockers</div>
          <div className="mt-1 text-2xl font-semibold">{s.procurementBlockerCount}</div>
        </div>
      </div>

      <div className="overflow-x-auto rounded-lg border border-stone-200 bg-white">
        <div className="border-b border-stone-200 px-4 py-3 text-sm font-semibold">Project Health &amp; SPI</div>
        <table className="w-full text-left text-sm">
          <thead className="bg-stone-50 text-xs uppercase text-stone-500">
            <tr>
              <th className="px-4 py-2">Project</th>
              <th className="px-4 py-2">Health</th>
              <th className="px-4 py-2">Weighted Plan</th>
              <th className="px-4 py-2">Weighted Actual</th>
              <th className="px-4 py-2">SPI</th>
              <th className="px-4 py-2">Forecast Handover</th>
              <th className="px-4 py-2">Delayed</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-stone-100">
            {data.projectHealth.map((p) => (
              <tr key={p.projectId}>
                <td className="px-4 py-2 font-medium">
                  <Link href={`/projects/${p.projectId}/schedule`} className="hover:underline">
                    {p.code} — {p.name}
                  </Link>
                </td>
                <td className="px-4 py-2">
                  <span className={`rounded px-2 py-0.5 text-xs font-medium capitalize ${HEALTH_BADGE[p.health]}`}>
                    {p.health.replace('_', ' ')}
                  </span>
                </td>
                <td className="px-4 py-2">{p.weightedPlannedPct}%</td>
                <td className="px-4 py-2">{p.weightedActualPct}%</td>
                <td className="px-4 py-2 font-mono">{p.spi ?? '—'}</td>
                <td className="px-4 py-2 font-mono text-xs">{p.forecastHandover ?? '—'}</td>
                <td className="px-4 py-2 text-rose-700">{p.delayedCount}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="overflow-x-auto rounded-lg border border-stone-200 bg-white">
        <div className="border-b border-stone-200 px-4 py-3 text-sm font-semibold">Delayed Activity Accountability</div>
        <table className="w-full text-left text-xs">
          <thead className="bg-stone-50 uppercase text-stone-500">
            <tr>
              <th className="px-3 py-2">Project</th>
              <th className="px-3 py-2">Activity</th>
              <th className="px-3 py-2">Delay</th>
              <th className="px-3 py-2">Responsible Employee</th>
              <th className="px-3 py-2">Blocker Owner</th>
              <th className="px-3 py-2">Recovery Date</th>
              <th className="px-3 py-2">Escalation</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-stone-100">
            {data.delayedAccountability.length === 0 ? (
              <tr>
                <td colSpan={7} className="px-4 py-6 text-center text-stone-500">
                  No delayed activities across active projects.
                </td>
              </tr>
            ) : (
              data.delayedAccountability.map((d) => (
                <tr key={d.activityId}>
                  <td className="px-3 py-2 font-mono">{d.projectCode}</td>
                  <td className="px-3 py-2 font-medium">
                    [{d.activityCode}] {d.activityName}
                  </td>
                  <td className="px-3 py-2 font-semibold text-rose-700">{d.delayDays}d</td>
                  <td className="px-3 py-2 font-semibold text-stone-900">{d.responsibleEmployee}</td>
                  <td className="px-3 py-2">{d.blockerOwner}</td>
                  <td className="px-3 py-2 font-mono">{d.recoveryCommitment ?? 'Pending'}</td>
                  <td className="px-3 py-2">{d.escalationStatus}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
