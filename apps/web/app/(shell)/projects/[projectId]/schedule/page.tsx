'use client';

import { use, useCallback, useEffect, useState } from 'react';

interface Activity {
  id: string;
  activityCode: string;
  name: string;
  isMilestone: boolean;
  departmentName: string;
  primaryEmployeeId: string | null;
  primaryEmployeeName: string;
  baselineStart: string | null;
  baselineFinish: string | null;
  plannedStart: string;
  plannedFinish: string;
  plannedDurationDays: number;
  forecastStart: string;
  forecastFinish: string;
  plannedProgressBp: number;
  actualProgressBp: number;
  weightageBp: number;
  isCritical: boolean;
  totalFloatDays: number;
  delayDays: number;
  status: string;
}

export default function ProjectSchedulePage({ params }: { params: Promise<{ projectId: string }> }) {
  const { projectId } = use(params);
  const [view, setView] = useState<'gantt' | 'table' | 'kanban' | 'milestones' | 'critical' | 'allocation'>('gantt');
  const [activities, setActivities] = useState<Activity[]>([]);
  const [baselines, setBaselines] = useState<Array<{ id: string; baselineNo: number; name: string; approvedAt: string }>>([]);
  const [employees, setEmployees] = useState<Array<{ id: string; fullName: string }>>([]);
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState('');

  // Quick add activity
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [start, setStart] = useState(() => new Date().toISOString().slice(0, 10));
  const [finish, setFinish] = useState(() => new Date(Date.now() + 5 * 86400 * 1000).toISOString().slice(0, 10));

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [sched, emps] = await Promise.all([
        fetch(`/api/erp/projects/${projectId}/schedule`).then((r) => r.json()),
        fetch('/api/erp/hrms/employees').then((r) => r.json()),
      ]);
      setActivities(sched.activities ?? []);
      setBaselines(sched.baselines ?? []);
      setEmployees(emps.items ?? []);
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function applyTemplate() {
    const res = await fetch(`/api/erp/projects/${projectId}/schedule/apply-template`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ startDate: new Date().toISOString().slice(0, 10) }),
    });
    const out = await res.json();
    setMsg(`Template applied (${out.created ?? 0} activities created)`);
    await load();
  }

  async function freezeBaseline() {
    const res = await fetch(`/api/erp/projects/${projectId}/schedule/baselines`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: `Baseline ${baselines.length + 1}` }),
    });
    if (res.ok) {
      setMsg('Immutable baseline frozen');
      await load();
    }
  }

  async function recalculate() {
    await fetch(`/api/erp/projects/${projectId}/schedule/recalculate`, { method: 'POST' });
    setMsg('CPM & critical path recalculated');
    await load();
  }

  async function assignEmployee(activityId: string, employeeId: string) {
    await fetch(`/api/erp/projects/${projectId}/schedule/activities/${activityId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ primaryEmployeeId: employeeId || null }),
    });
    await load();
  }

  async function handleAddActivity(e: React.FormEvent) {
    e.preventDefault();
    const res = await fetch(`/api/erp/projects/${projectId}/schedule/activities`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ activityCode: code, name, plannedStart: start, plannedFinish: finish }),
    });
    if (res.ok) {
      setCode('');
      setName('');
      await load();
    }
  }

  const filtered =
    view === 'milestones'
      ? activities.filter((a) => a.isMilestone)
      : view === 'critical'
        ? activities.filter((a) => a.isCritical)
        : activities;

  const minTs = activities.length > 0 ? Math.min(...activities.map((a) => new Date(a.plannedStart).getTime())) : Date.now();
  const maxTs =
    activities.length > 0 ? Math.max(...activities.map((a) => new Date(a.forecastFinish || a.plannedFinish).getTime())) : Date.now() + 86400000;
  const spanMs = Math.max(86400000, maxTs - minTs);

  return (
    <div className="space-y-6 p-6">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-stone-200 pb-4">
        <div>
          <h1 className="text-2xl font-semibold text-stone-900">Project Schedule &amp; CPM</h1>
          <p className="text-sm text-stone-600">
            WBS, Critical Path Method, immutable baselines ({baselines.length}), employee accountability &amp; WPR exports.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {activities.length === 0 && (
            <button onClick={applyTemplate} className="rounded bg-stone-900 px-3 py-1.5 text-xs font-medium text-white">
              Apply 21-Activity Commercial Template
            </button>
          )}
          <button onClick={recalculate} className="rounded border border-stone-300 px-3 py-1.5 text-xs font-medium">
            Recalculate CPM
          </button>
          <button onClick={freezeBaseline} className="rounded border border-stone-300 px-3 py-1.5 text-xs font-medium">
            Freeze Baseline
          </button>
          <a
            href={`/api/erp/projects/${projectId}/reports/progress?type=wpr&audience=internal&format=csv`}
            className="rounded border border-stone-300 px-3 py-1.5 text-xs font-medium"
          >
            Internal WPR CSV
          </a>
          <a
            href={`/api/erp/projects/${projectId}/reports/progress?type=wpr&audience=client&format=csv`}
            className="rounded border border-stone-300 px-3 py-1.5 text-xs font-medium"
          >
            Client WPR CSV
          </a>
        </div>
      </div>

      {msg && <div className="rounded bg-emerald-50 px-3 py-2 text-xs font-medium text-emerald-800">{msg}</div>}

      <div className="flex flex-wrap gap-2">
        {(['gantt', 'table', 'kanban', 'milestones', 'critical', 'allocation'] as const).map((v) => (
          <button
            key={v}
            onClick={() => setView(v)}
            className={`rounded-md px-3 py-1.5 text-xs font-medium capitalize ${
              view === v ? 'bg-stone-900 text-white' : 'bg-stone-100 text-stone-700'
            }`}
          >
            {v === 'critical' ? 'Critical Path' : v}
          </button>
        ))}
      </div>

      {loading ? (
        <div className="text-sm text-stone-500">Loading schedule...</div>
      ) : view === 'kanban' ? (
        <div className="grid gap-4 md:grid-cols-4">
          {(['not_started', 'in_progress', 'delayed', 'completed'] as const).map((st) => (
            <div key={st} className="rounded-lg border border-stone-200 bg-stone-50 p-3">
              <div className="mb-2 text-xs font-semibold uppercase text-stone-600">{st.replace('_', ' ')}</div>
              <div className="space-y-2">
                {activities
                  .filter((a) => a.status === st)
                  .map((a) => (
                    <div key={a.id} className="rounded border border-stone-200 bg-white p-2.5 text-xs">
                      <div className="font-semibold">
                        [{a.activityCode}] {a.name}
                      </div>
                      <div className="mt-1 text-stone-500">
                        {a.primaryEmployeeName || 'Unassigned'} · {Math.round(a.actualProgressBp / 100)}%
                      </div>
                    </div>
                  ))}
              </div>
            </div>
          ))}
        </div>
      ) : view === 'gantt' ? (
        <div className="space-y-2 rounded-lg border border-stone-200 bg-white p-4">
          {activities.map((a) => {
            const leftPct = Math.max(0, ((new Date(a.plannedStart).getTime() - minTs) / spanMs) * 100);
            const widthPct = Math.max(3, ((new Date(a.plannedFinish).getTime() - new Date(a.plannedStart).getTime() + 86400000) / spanMs) * 100);
            return (
              <div key={a.id} className="grid grid-cols-12 items-center gap-2 border-b border-stone-100 py-1.5 text-xs">
                <div className="col-span-4 truncate font-medium">
                  <span className="font-mono text-stone-400">{a.activityCode}</span> {a.name}
                  {a.isCritical && <span className="ml-1.5 rounded bg-rose-100 px-1 text-[10px] text-rose-800">CP</span>}
                </div>
                <div className="col-span-2 truncate text-stone-500">{a.primaryEmployeeName || 'Unassigned'}</div>
                <div className="col-span-5 relative h-5 rounded bg-stone-100">
                  <div
                    style={{ left: `${leftPct}%`, width: `${Math.min(100 - leftPct, widthPct)}%` }}
                    className={`absolute top-0.5 h-4 rounded ${a.isCritical ? 'bg-rose-600' : 'bg-stone-800'}`}
                  >
                    <div
                      style={{ width: `${Math.round(a.actualProgressBp / 100)}%` }}
                      className="h-full rounded bg-emerald-500/80"
                    />
                  </div>
                </div>
                <div className="col-span-1 text-right font-mono">{Math.round(a.actualProgressBp / 100)}%</div>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-stone-200 bg-white">
          <table className="w-full text-left text-xs">
            <thead className="bg-stone-50 uppercase text-stone-500">
              <tr>
                <th className="px-3 py-2">Code</th>
                <th className="px-3 py-2">Activity</th>
                <th className="px-3 py-2">Owner</th>
                <th className="px-3 py-2">Planned</th>
                <th className="px-3 py-2">Forecast</th>
                <th className="px-3 py-2">Float</th>
                <th className="px-3 py-2">Progress</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-stone-100">
              {filtered.map((a) => (
                <tr key={a.id}>
                  <td className="px-3 py-2 font-mono">{a.activityCode}</td>
                  <td className="px-3 py-2 font-medium">
                    {a.name} {a.isCritical && <span className="text-rose-700">(Critical)</span>}
                  </td>
                  <td className="px-3 py-2">
                    <select
                      value={a.primaryEmployeeId ?? ''}
                      onChange={(e) => assignEmployee(a.id, e.target.value)}
                      className="rounded border border-stone-300 px-1.5 py-0.5 text-xs"
                    >
                      <option value="">Unassigned</option>
                      {employees.map((emp) => (
                        <option key={emp.id} value={emp.id}>
                          {emp.fullName}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td className="px-3 py-2">
                    {a.plannedStart} → {a.plannedFinish}
                  </td>
                  <td className="px-3 py-2">{a.forecastFinish}</td>
                  <td className="px-3 py-2">{a.totalFloatDays}d</td>
                  <td className="px-3 py-2">{Math.round(a.actualProgressBp / 100)}%</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <form onSubmit={handleAddActivity} className="flex flex-wrap gap-2 rounded-lg border border-stone-200 bg-white p-3">
        <input required placeholder="Code (e.g. INT-22)" value={code} onChange={(e) => setCode(e.target.value)} className="rounded border border-stone-300 px-2.5 py-1 text-xs" />
        <input required placeholder="Activity Name" value={name} onChange={(e) => setName(e.target.value)} className="flex-1 rounded border border-stone-300 px-2.5 py-1 text-xs" />
        <input type="date" value={start} onChange={(e) => setStart(e.target.value)} className="rounded border border-stone-300 px-2.5 py-1 text-xs" />
        <input type="date" value={finish} onChange={(e) => setFinish(e.target.value)} className="rounded border border-stone-300 px-2.5 py-1 text-xs" />
        <button type="submit" className="rounded bg-stone-900 px-3 py-1 text-xs font-medium text-white">
          Add Activity
        </button>
      </form>
    </div>
  );
}
