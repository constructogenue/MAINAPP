'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';

interface TaskRow {
  id: string;
  projectId: string;
  projectCode: string;
  projectName: string;
  activityCode: string;
  name: string;
  floorLocation: string;
  departmentName: string;
  primaryEmployeeName: string;
  plannedStart: string;
  plannedFinish: string;
  forecastFinish: string;
  actualProgressBp: number;
  plannedProgressBp: number;
  isCritical: boolean;
  delayDays: number;
  blockerDepartment: string;
  status: string;
  dprSubmittedToday: boolean;
}

interface MyTasksResponse {
  date: string;
  today: TaskRow[];
  upcoming: TaskRow[];
  overdue: TaskRow[];
  needsDpr: TaskRow[];
  blocked: TaskRow[];
  all: TaskRow[];
}

export default function MyTasksPage() {
  const [data, setData] = useState<MyTasksResponse | null>(null);
  const [bucket, setBucket] = useState<'today' | 'overdue' | 'needsDpr' | 'upcoming' | 'blocked' | 'all'>('today');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetch('/api/erp/siteops/my-tasks')
      .then((r) => r.json())
      .then((d) => setData(d))
      .finally(() => setLoading(false));
  }, []);

  const items = data ? data[bucket] : [];

  return (
    <div className="space-y-6 p-6">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-stone-200 pb-4">
        <div>
          <h1 className="text-2xl font-semibold text-stone-900">My Tasks</h1>
          <p className="text-sm text-stone-600">
            Schedule-driven daily workload, overdue items, DPR pending updates &amp; cross-department blockers.
          </p>
        </div>
        <Link href="/dpr" className="rounded-md bg-stone-900 px-4 py-2 text-sm font-medium text-white">
          Open Schedule DPR
        </Link>
      </div>

      {data && (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
          {(
            [
              ['today', 'Today', data.today.length],
              ['overdue', 'Overdue', data.overdue.length],
              ['needsDpr', 'DPR Due', data.needsDpr.length],
              ['blocked', 'Blocked', data.blocked.length],
              ['upcoming', 'Upcoming', data.upcoming.length],
            ] as const
          ).map(([key, label, count]) => (
            <button
              key={key}
              onClick={() => setBucket(key)}
              className={`rounded-lg border p-3 text-left transition ${
                bucket === key ? 'border-stone-900 bg-stone-900 text-white' : 'border-stone-200 bg-white text-stone-800'
              }`}
            >
              <div className="text-xs opacity-75">{label}</div>
              <div className="mt-1 text-2xl font-semibold">{count}</div>
            </button>
          ))}
        </div>
      )}

      {loading ? (
        <div className="text-sm text-stone-500">Loading assigned schedule activities...</div>
      ) : items.length === 0 ? (
        <div className="rounded-lg border border-stone-200 bg-white p-8 text-center text-sm text-stone-500">
          No activities in this bucket.
        </div>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-stone-200 bg-white">
          <table className="w-full text-left text-sm">
            <thead className="bg-stone-50 text-xs uppercase text-stone-500">
              <tr>
                <th className="px-4 py-3">Project</th>
                <th className="px-4 py-3">Activity</th>
                <th className="px-4 py-3">Window</th>
                <th className="px-4 py-3">Progress (Plan / Actual)</th>
                <th className="px-4 py-3">Delay / Blocker</th>
                <th className="px-4 py-3">DPR</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-stone-100">
              {items.map((t) => (
                <tr key={t.id}>
                  <td className="px-4 py-3">
                    <div className="font-mono text-xs text-stone-500">{t.projectCode}</div>
                    <div className="font-medium text-stone-900">{t.projectName}</div>
                  </td>
                  <td className="px-4 py-3">
                    <div className="font-medium text-stone-900">
                      [{t.activityCode}] {t.name}
                    </div>
                    <div className="text-xs text-stone-500">
                      {t.departmentName} {t.isCritical ? '· Critical Path' : ''}
                    </div>
                  </td>
                  <td className="px-4 py-3 text-xs">
                    {t.plannedStart} → {t.plannedFinish}
                    {t.forecastFinish > t.plannedFinish && (
                      <div className="text-rose-700">Forecast: {t.forecastFinish}</div>
                    )}
                  </td>
                  <td className="px-4 py-3">
                    {Math.round(t.plannedProgressBp / 100)}% / {Math.round(t.actualProgressBp / 100)}%
                  </td>
                  <td className="px-4 py-3 text-xs">
                    {t.delayDays > 0 ? (
                      <span className="rounded bg-rose-50 px-2 py-0.5 text-rose-800">{t.delayDays}d delay</span>
                    ) : (
                      <span className="text-emerald-700">On track</span>
                    )}
                    {t.blockerDepartment && <div className="mt-1 text-stone-500">Blocker: {t.blockerDepartment}</div>}
                  </td>
                  <td className="px-4 py-3">
                    <Link
                      href={`/dpr?projectId=${t.projectId}`}
                      className="rounded border border-stone-300 px-2.5 py-1 text-xs font-medium text-stone-800 hover:bg-stone-50"
                    >
                      {t.dprSubmittedToday ? 'Updated' : 'File DPR'}
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
