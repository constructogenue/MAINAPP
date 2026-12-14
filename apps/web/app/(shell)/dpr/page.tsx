'use client';

import { useEffect, useState } from 'react';

interface ProjectOption {
  id: string;
  code: string;
  name: string;
}

interface EmployeeOption {
  id: string;
  employeeCode: string;
  fullName: string;
}

interface SheetActivity {
  id: string;
  activityCode: string;
  name: string;
  departmentName: string;
  plannedQtyMicros: string;
  completedQtyMicros: string;
  provisionalQtyMicros: string;
  uom: string;
  actualProgressBp: number;
}

interface Submission {
  id: string;
  projectCode: string;
  projectName: string;
  reportingDate: string;
  employeeName: string;
  status: string;
  rejectionReason: string;
  entries: Array<{
    id: string;
    activityName: string;
    actualDailyMicros: string;
    manpowerCount: number;
    workPerformed: string;
    delayReason: string;
  }>;
}

export default function ScheduleDprPage() {
  const [projects, setProjects] = useState<ProjectOption[]>([]);
  const [employees, setEmployees] = useState<EmployeeOption[]>([]);
  const [projectId, setProjectId] = useState('');
  const [employeeId, setEmployeeId] = useState('');
  const [reportingDate, setReportingDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [activities, setActivities] = useState<SheetActivity[]>([]);
  const [submissions, setSubmissions] = useState<Submission[]>([]);
  const [qtyMap, setQtyMap] = useState<Record<string, string>>({});
  const [mpMap, setMpMap] = useState<Record<string, number>>({});
  const [workMap, setWorkMap] = useState<Record<string, string>>({});
  const [nextDayPlan, setNextDayPlan] = useState('');
  const [msg, setMsg] = useState('');

  useEffect(() => {
    Promise.all([
      fetch('/api/erp/projects').then((r) => r.json()),
      fetch('/api/erp/hrms/employees').then((r) => r.json()),
      fetch('/api/erp/siteops/dpr-submissions').then((r) => r.json()),
    ]).then(([p, e, s]) => {
      const pItems = p.items ?? [];
      const eItems = e.items ?? [];
      setProjects(pItems);
      setEmployees(eItems);
      if (pItems[0]?.id) setProjectId(pItems[0].id);
      if (eItems[0]?.id) setEmployeeId(eItems[0].id);
      setSubmissions(s.items ?? []);
    });
  }, []);

  useEffect(() => {
    if (!projectId) return;
    fetch(`/api/erp/siteops/dpr-sheet?projectId=${projectId}&reportingDate=${reportingDate}`)
      .then((r) => r.json())
      .then((d) => setActivities(d.activities ?? []));
  }, [projectId, reportingDate]);

  async function refreshSubmissions() {
    const s = await fetch('/api/erp/siteops/dpr-submissions').then((r) => r.json());
    setSubmissions(s.items ?? []);
  }

  async function handleSubmitDpr(e: React.FormEvent) {
    e.preventDefault();
    if (!projectId || !employeeId) return;
    const entries = activities
      .filter((a) => Number(qtyMap[a.id] || '0') > 0 || (mpMap[a.id] ?? 0) > 0 || (workMap[a.id] || '').trim())
      .map((a) => ({
        activityId: a.id,
        actualDailyMicros: String(Math.round(Number(qtyMap[a.id] || '0') * 1_000_000)),
        manpowerCount: mpMap[a.id] ?? 0,
        workPerformed: workMap[a.id] ?? '',
      }));

    if (entries.length === 0) {
      setMsg('Enter quantity, manpower, or work performed for at least one activity.');
      return;
    }

    const res = await fetch('/api/erp/siteops/dpr-submissions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectId,
        reportingDate,
        employeeId,
        submit: true,
        nextDayPlan,
        entries,
      }),
    });
    const out = await res.json();
    if (res.ok) {
      setMsg('DPR submitted (provisional progress recorded; awaiting approval to sync schedule).');
      await refreshSubmissions();
    } else {
      setMsg(out.error || 'Failed to submit DPR');
    }
  }

  async function handleReview(id: string, action: 'approve' | 'reject' | 'reverse') {
    const reason = action === 'approve' ? '' : window.prompt(`Reason for ${action}:`) || 'Correction required';
    const res = await fetch(`/api/erp/siteops/dpr-submissions/${id}/review`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action, reason }),
    });
    if (res.ok) {
      setMsg(`DPR ${action}d and project schedule recalculated automatically.`);
      await refreshSubmissions();
    }
  }

  return (
    <div className="space-y-6 p-6">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-stone-200 pb-4">
        <div>
          <h1 className="text-2xl font-semibold text-stone-900">Schedule-Driven DPR</h1>
          <p className="text-sm text-stone-600">
            Select project &amp; date to log progress directly against scheduled activities. Approved DPRs auto-sync CPM schedules.
          </p>
        </div>
        {msg && <span className="rounded bg-amber-50 px-3 py-1 text-xs font-medium text-amber-900">{msg}</span>}
      </div>

      <form onSubmit={handleSubmitDpr} className="space-y-4 rounded-lg border border-stone-200 bg-white p-4">
        <div className="grid gap-3 sm:grid-cols-3">
          <select value={projectId} onChange={(e) => setProjectId(e.target.value)} className="rounded border border-stone-300 px-3 py-1.5 text-sm">
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.code} — {p.name}
              </option>
            ))}
          </select>
          <select value={employeeId} onChange={(e) => setEmployeeId(e.target.value)} className="rounded border border-stone-300 px-3 py-1.5 text-sm">
            {employees.map((e) => (
              <option key={e.id} value={e.id}>
                {e.employeeCode} — {e.fullName}
              </option>
            ))}
          </select>
          <input type="date" value={reportingDate} onChange={(e) => setReportingDate(e.target.value)} className="rounded border border-stone-300 px-3 py-1.5 text-sm" />
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="bg-stone-50 text-xs uppercase text-stone-500">
              <tr>
                <th className="px-3 py-2">Activity</th>
                <th className="px-3 py-2">Approved / Planned</th>
                <th className="px-3 py-2">Today Qty</th>
                <th className="px-3 py-2">Manpower</th>
                <th className="px-3 py-2">Work Performed</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-stone-100">
              {activities.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-3 py-6 text-center text-stone-500">
                    No open scheduled activities found for this project. Apply a schedule template first.
                  </td>
                </tr>
              ) : (
                activities.map((a) => (
                  <tr key={a.id}>
                    <td className="px-3 py-2">
                      <div className="font-medium">
                        [{a.activityCode}] {a.name}
                      </div>
                      <div className="text-xs text-stone-500">{a.departmentName}</div>
                    </td>
                    <td className="px-3 py-2 text-xs">
                      {Math.round(a.actualProgressBp / 100)}% ({Number(a.completedQtyMicros) / 1_000_000} /{' '}
                      {Number(a.plannedQtyMicros) / 1_000_000} {a.uom})
                    </td>
                    <td className="px-3 py-2">
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        placeholder="0"
                        value={qtyMap[a.id] ?? ''}
                        onChange={(e) => setQtyMap({ ...qtyMap, [a.id]: e.target.value })}
                        className="w-24 rounded border border-stone-300 px-2 py-1 text-sm"
                      />
                    </td>
                    <td className="px-3 py-2">
                      <input
                        type="number"
                        min="0"
                        placeholder="0"
                        value={mpMap[a.id] ?? ''}
                        onChange={(e) => setMpMap({ ...mpMap, [a.id]: Number(e.target.value) })}
                        className="w-20 rounded border border-stone-300 px-2 py-1 text-sm"
                      />
                    </td>
                    <td className="px-3 py-2">
                      <input
                        placeholder="Work summary..."
                        value={workMap[a.id] ?? ''}
                        onChange={(e) => setWorkMap({ ...workMap, [a.id]: e.target.value })}
                        className="w-full rounded border border-stone-300 px-2 py-1 text-sm"
                      />
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <input
            placeholder="Next-day work plan..."
            value={nextDayPlan}
            onChange={(e) => setNextDayPlan(e.target.value)}
            className="flex-1 rounded border border-stone-300 px-3 py-1.5 text-sm"
          />
          <button type="submit" className="rounded bg-stone-900 px-4 py-2 text-sm font-medium text-white">
            Submit DPR
          </button>
        </div>
      </form>

      <div className="overflow-x-auto rounded-lg border border-stone-200 bg-white">
        <div className="border-b border-stone-200 px-4 py-3 text-sm font-semibold">Recent Schedule DPR Submissions</div>
        <table className="w-full text-left text-sm">
          <thead className="bg-stone-50 text-xs uppercase text-stone-500">
            <tr>
              <th className="px-4 py-2">Date</th>
              <th className="px-4 py-2">Project</th>
              <th className="px-4 py-2">Submitted By</th>
              <th className="px-4 py-2">Entries</th>
              <th className="px-4 py-2">Status</th>
              <th className="px-4 py-2">Approval</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-stone-100">
            {submissions.map((s) => (
              <tr key={s.id}>
                <td className="px-4 py-2 font-mono text-xs">{s.reportingDate}</td>
                <td className="px-4 py-2">{s.projectCode} — {s.projectName}</td>
                <td className="px-4 py-2">{s.employeeName || 'Staff'}</td>
                <td className="px-4 py-2 text-xs">{s.entries.map((en) => en.activityName).join(', ')}</td>
                <td className="px-4 py-2 capitalize">{s.status}</td>
                <td className="px-4 py-2 space-x-2">
                  {s.status === 'submitted' && (
                    <>
                      <button onClick={() => handleReview(s.id, 'approve')} className="rounded bg-emerald-700 px-2 py-1 text-xs text-white">
                        Approve &amp; Sync
                      </button>
                      <button onClick={() => handleReview(s.id, 'reject')} className="rounded bg-rose-700 px-2 py-1 text-xs text-white">
                        Reject
                      </button>
                    </>
                  )}
                  {s.status === 'approved' && (
                    <button onClick={() => handleReview(s.id, 'reverse')} className="rounded border border-stone-300 px-2 py-1 text-xs">
                      Reverse
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
