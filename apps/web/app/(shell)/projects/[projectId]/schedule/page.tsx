'use client';

import { use, useCallback, useEffect, useState } from 'react';
import { formatBasisPoints } from '@cog/money';

interface Activity {
  id: string;
  activityCode: string;
  name: string;
  isMilestone: boolean;
  primaryEmployeeId: string | null;
  primaryEmployeeName: string;
  plannedStart: string;
  plannedFinish: string;
  forecastFinish: string;
  actualProgressBp: number;
  isCritical: boolean;
  totalFloatDays: number;
  status: string;
}

export default function ProjectSchedulePage({ params }: { params: Promise<{ projectId: string }> }) {
  const { projectId } = use(params);
  const [view, setView] = useState<'gantt' | 'table' | 'kanban' | 'milestones' | 'critical' | 'allocation'>('gantt');
  const [activities, setActivities] = useState<Activity[]>([]);
  const [baselines, setBaselines] = useState<Array<{ id: string; baselineNo: number; name: string }>>([]);
  const [employees, setEmployees] = useState<Array<{ id: string; fullName: string }>>([]);
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState('');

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

  let minTs = Date.now();
  let maxTs = minTs + 86400000;
  if (activities.length > 0) {
    minTs = new Date(activities[0]!.plannedStart).getTime();
    maxTs = new Date(activities[0]!.forecastFinish || activities[0]!.plannedFinish).getTime();
    for (const a of activities) {
      const s = new Date(a.plannedStart).getTime();
      const f = new Date(a.forecastFinish || a.plannedFinish).getTime();
      if (s < minTs) minTs = s;
      if (f > maxTs) maxTs = f;
    }
  }
  const spanMs = maxTs - minTs > 86400000 ? maxTs - minTs : 86400000;

  return (
    <div className="erp-page">
      <div className="erp-head">
        <div>
          <h1 className="erp-title">Project Schedule &amp; CPM</h1>
          <p className="erp-sub">
            WBS, Critical Path Method, immutable baselines ({baselines.length}), employee accountability &amp; WPR exports.
          </p>
        </div>
        <div className="erp-actions">
          {activities.length === 0 && (
            <button onClick={applyTemplate} className="erp-btn erp-btn-primary">
              Apply 21-Activity Commercial Template
            </button>
          )}
          <button onClick={recalculate} className="erp-btn">Recalculate CPM</button>
          <button onClick={freezeBaseline} className="erp-btn">Freeze Baseline</button>
          <a href={`/api/erp/projects/${projectId}/reports/progress?type=wpr&audience=internal&format=csv`} className="erp-btn">
            Internal WPR CSV
          </a>
          <a href={`/api/erp/projects/${projectId}/reports/progress?type=wpr&audience=client&format=csv`} className="erp-btn">
            Client WPR CSV
          </a>
        </div>
      </div>

      {msg && <div className="erp-notice">{msg}</div>}

      <div className="erp-kpis">
        <div className="erp-kpi">
          <div className="erp-kpi-label">Total Activities</div>
          <div className="erp-kpi-val">{activities.length}</div>
        </div>
        <div className="erp-kpi">
          <div className="erp-kpi-label">Critical Path</div>
          <div className="erp-kpi-val" style={{ color: '#b91c1c' }}>{activities.filter((a) => a.isCritical).length}</div>
        </div>
        <div className="erp-kpi">
          <div className="erp-kpi-label">Completed</div>
          <div className="erp-kpi-val" style={{ color: '#166534' }}>{activities.filter((a) => a.status === 'completed').length}</div>
        </div>
        <div className="erp-kpi">
          <div className="erp-kpi-label">Delayed</div>
          <div className="erp-kpi-val" style={{ color: '#92400e' }}>{activities.filter((a) => a.status === 'delayed').length}</div>
        </div>
      </div>

      <div className="erp-tabs">
        {(['gantt', 'table', 'kanban', 'milestones', 'critical', 'allocation'] as const).map((v) => (
          <button key={v} onClick={() => setView(v)} className={`erp-tab ${view === v ? 'active' : ''}`}>
            {v === 'critical' ? 'Critical Path' : v}
          </button>
        ))}
      </div>

      {loading ? (
        <div className="erp-sub">Loading schedule...</div>
      ) : view === 'kanban' ? (
        <div className="erp-kanban">
          {(['not_started', 'in_progress', 'delayed', 'completed'] as const).map((st) => (
            <div key={st} className="erp-kanban-col">
              <strong style={{ fontSize: '12px', textTransform: 'uppercase' }}>{st.replace('_', ' ')}</strong>
              {activities
                .filter((a) => a.status === st)
                .map((a) => (
                  <div key={a.id} className="erp-kanban-card">
                    <strong>[{a.activityCode}] {a.name}</strong>
                    <div className="erp-sub">
                      {a.primaryEmployeeName || 'Unassigned'} · {formatBasisPoints(a.actualProgressBp)}
                    </div>
                  </div>
                ))}
            </div>
          ))}
        </div>
      ) : view === 'gantt' ? (
        <div className="erp-card">
          <div className="erp-card-body">
            {activities.length === 0 ? (
              <div className="erp-sub">No scheduled activities yet. Click &ldquo;Apply 21-Activity Commercial Template&rdquo; above to start.</div>
            ) : (
              activities.map((a) => {
                const rawLeft = ((new Date(a.plannedStart).getTime() - minTs) / spanMs) * 100;
                const leftPct = rawLeft < 0 ? 0 : rawLeft > 97 ? 97 : rawLeft;
                const rawWidth = ((new Date(a.plannedFinish).getTime() - new Date(a.plannedStart).getTime() + 86400000) / spanMs) * 100;
                const widthPct = rawWidth < 3 ? 3 : rawWidth > 100 - leftPct ? 100 - leftPct : rawWidth;
                const fillCss = formatBasisPoints(a.actualProgressBp > 10000 ? 10000 : a.actualProgressBp).replace(/\s/g, '');
                return (
                  <div key={a.id} className="erp-gantt-row">
                    <div>
                      <span className="erp-mono">{a.activityCode}</span> <strong>{a.name}</strong>
                      {a.isCritical && <span className="erp-badge erp-badge-red" style={{ marginLeft: '6px' }}>CP</span>}
                    </div>
                    <div className="erp-sub">{a.primaryEmployeeName || 'Unassigned'}</div>
                    <div className="erp-gantt-track">
                      <div style={{ left: `${leftPct}%`, width: `${widthPct}%` }} className={`erp-gantt-bar ${a.isCritical ? 'critical' : ''}`}>
                        <div style={{ width: fillCss }} className="erp-gantt-fill" />
                      </div>
                    </div>
                    <div className="erp-mono" style={{ textAlign: 'right' }}>{formatBasisPoints(a.actualProgressBp)}</div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      ) : (
        <div className="erp-card">
          <div className="erp-table-wrap">
            <table className="erp-table">
              <thead>
                <tr>
                  <th>Code</th>
                  <th>Activity</th>
                  <th>Owner</th>
                  <th>Planned</th>
                  <th>Forecast</th>
                  <th>Float</th>
                  <th>Progress</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((a) => (
                  <tr key={a.id}>
                    <td className="erp-mono">{a.activityCode}</td>
                    <td>
                      <strong>{a.name}</strong> {a.isCritical && <span className="erp-badge erp-badge-red">Critical</span>}
                    </td>
                    <td>
                      <select value={a.primaryEmployeeId ?? ''} onChange={(e) => assignEmployee(a.id, e.target.value)} className="erp-select" style={{ width: '160px' }}>
                        <option value="">Unassigned</option>
                        {employees.map((emp) => (
                          <option key={emp.id} value={emp.id}>
                            {emp.fullName}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td className="erp-mono">{a.plannedStart} → {a.plannedFinish}</td>
                    <td className="erp-mono">{a.forecastFinish}</td>
                    <td>{a.totalFloatDays}d</td>
                    <td>{formatBasisPoints(a.actualProgressBp)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <form onSubmit={handleAddActivity} className="erp-card">
        <div className="erp-card-head">Add Custom Schedule Activity</div>
        <div className="erp-card-body erp-form-row" style={{ alignItems: 'flex-end' }}>
          <label className="erp-field" style={{ width: '140px' }}>
            <span>Code</span>
            <input required placeholder="e.g. INT-22" value={code} onChange={(e) => setCode(e.target.value)} className="erp-input" />
          </label>
          <label className="erp-field" style={{ flex: 1 }}>
            <span>Activity Name</span>
            <input required placeholder="Activity Name" value={name} onChange={(e) => setName(e.target.value)} className="erp-input" />
          </label>
          <label className="erp-field" style={{ width: '155px' }}>
            <span>Planned Start</span>
            <input type="date" value={start} onChange={(e) => setStart(e.target.value)} className="erp-input" />
          </label>
          <label className="erp-field" style={{ width: '155px' }}>
            <span>Planned Finish</span>
            <input type="date" value={finish} onChange={(e) => setFinish(e.target.value)} className="erp-input" />
          </label>
          <button type="submit" className="erp-btn erp-btn-primary">Add Activity</button>
        </div>
      </form>
    </div>
  );
}
