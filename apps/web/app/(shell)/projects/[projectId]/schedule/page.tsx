'use client';

import { use, useCallback, useEffect, useState } from 'react';
import { formatBasisPoints, parseWholeNumber } from '@cog/money';

interface Activity {
  id: string;
  activityCode: string;
  name: string;
  floorLocation?: string;
  tradeName?: string;
  departmentName?: string;
  isMilestone: boolean;
  primaryEmployeeId: string | null;
  primaryEmployeeName: string;
  baselineStart?: string | null;
  baselineFinish?: string | null;
  plannedStart: string;
  plannedFinish: string;
  forecastStart?: string;
  forecastFinish: string;
  latestOrderDate?: string | null;
  actualProgressBp: number;
  plannedProgressBp?: number;
  isCritical: boolean;
  isReady?: boolean;
  totalFloatDays: number;
  freeFloatDays?: number;
  delayDays?: number;
  status: string;
}

interface ResourceConflicts {
  leaveConflicts: Array<{ activityCode: string; activityName: string; employeeName: string; leaveFrom: string; leaveTo: string }>;
  unassignedCritical: Array<{ activityCode: string; activityName: string }>;
  overloaded: Array<{ employeeName: string; activeActivities: number; projectCodes: string[] }>;
}

export default function ProjectSchedulePage({ params }: { params: Promise<{ projectId: string }> }) {
  const { projectId } = use(params);
  const [view, setView] = useState<'gantt' | 'table' | 'kanban' | 'lookahead' | 'baseline' | 'milestones' | 'critical' | 'allocation'>('gantt');
  const [activities, setActivities] = useState<Activity[]>([]);
  const [baselines, setBaselines] = useState<Array<{ id: string; baselineNo: number; name: string }>>([]);
  const [employees, setEmployees] = useState<Array<{ id: string; fullName: string }>>([]);
  const [conflicts, setConflicts] = useState<ResourceConflicts>({ leaveConflicts: [], unassignedCritical: [], overloaded: [] });
  const [selectedAct, setSelectedAct] = useState<Activity | null>(null);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [wizType, setWizType] = useState('corporate_office');
  const [wizArea, setWizArea] = useState('20000');
  const [wizFloors, setWizFloors] = useState('2');
  const [wizMob, setWizMob] = useState(() => new Date().toISOString().slice(0, 10));
  const [wizHandover, setWizHandover] = useState(() => new Date(Date.now() + 60 * 86400 * 1000).toISOString().slice(0, 10));
  const [predId, setPredId] = useState('');
  const [depType, setDepType] = useState<'FS' | 'SS' | 'FF' | 'SF'>('FS');
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState('');

  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [start, setStart] = useState(() => new Date().toISOString().slice(0, 10));
  const [finish, setFinish] = useState(() => new Date(Date.now() + 5 * 86400 * 1000).toISOString().slice(0, 10));

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [sched, emps, resConflicts] = await Promise.all([
        fetch(`/api/erp/projects/${projectId}/schedule`).then((r) => r.json()),
        fetch('/api/erp/hrms/employees').then((r) => r.json()),
        fetch(`/api/erp/projects/${projectId}/schedule/resources`).then((r) => r.json()).catch(() => ({ leaveConflicts: [], unassignedCritical: [], overloaded: [] })),
      ]);
      setActivities(sched.activities ?? []);
      setBaselines(sched.baselines ?? []);
      setEmployees(emps.items ?? []);
      setConflicts({
        leaveConflicts: resConflicts.leaveConflicts ?? [],
        unassignedCritical: resConflicts.unassignedCritical ?? [],
        overloaded: resConflicts.overloaded ?? [],
      });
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

  async function runWizard(e: React.FormEvent) {
    e.preventDefault();
    const res = await fetch(`/api/erp/projects/${projectId}/schedule/wizard`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectType: wizType,
        areaSqft: parseWholeNumber(wizArea || '5000', 'Area'),
        floorsCount: parseWholeNumber(wizFloors || '1', 'Floors'),
        mobilizationDate: wizMob,
        contractualHandoverDate: wizHandover || null,
        replaceExistingDraft: activities.length === 0,
      }),
    });
    const out = await res.json();
    if (res.ok) {
      setMsg(`Wizard generated ${out.activityCount} activities (${out.dependencyCount} dependencies). Forecast handover: ${out.forecastHandoverDate ?? '—'}. ${out.disclaimer ?? ''}`);
      setWizardOpen(false);
      await load();
    } else {
      setMsg(out.error || 'Wizard failed');
    }
  }

  async function addDependency(successorId: string) {
    if (!predId) return;
    const res = await fetch(`/api/erp/projects/${projectId}/schedule/dependencies`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ predecessorId: predId, successorId, depType, lagDays: 0 }),
    });
    const out = await res.json();
    if (!res.ok) {
      setMsg(`Dependency rejected: ${out.error || 'Invalid dependency'}`);
      return;
    }
    setMsg('Dependency linked and CPM recalculated.');
    setPredId('');
    await load();
  }

  const todayIso = new Date().toISOString().slice(0, 10);
  const threeWeeksIso = new Date(Date.now() + 21 * 86400 * 1000).toISOString().slice(0, 10);
  const filtered =
    view === 'milestones'
      ? activities.filter((a) => a.isMilestone)
      : view === 'critical'
        ? activities.filter((a) => a.isCritical)
        : view === 'lookahead'
          ? activities.filter((a) => a.status !== 'completed' && a.plannedStart <= threeWeeksIso && (a.forecastFinish || a.plannedFinish) >= todayIso)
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
          <button onClick={() => setWizardOpen((v) => !v)} className="erp-btn erp-btn-primary">
            Schedule Wizard
          </button>
          {activities.length === 0 && (
            <button onClick={applyTemplate} className="erp-btn">
              Apply 21-Activity Template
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

      {wizardOpen && (
        <form onSubmit={runWizard} className="erp-card" style={{ marginBottom: 16 }}>
          <div className="erp-card-body">
            <strong>Intelligent Commercial Interior Schedule Wizard</strong>
            <div className="erp-sub" style={{ marginBottom: 10 }}>
              Generates BOQ-linked WBS, floor/zone sequencing, MEP clearances &amp; resource-based durations (indicative estimates until baseline freeze).
            </div>
            <div className="erp-inline-form">
              <select className="erp-input" value={wizType} onChange={(e) => setWizType(e.target.value)}>
                <option value="corporate_office">Corporate Office</option>
                <option value="coworking">Coworking Space</option>
                <option value="retail">Retail Store</option>
                <option value="restaurant">Restaurant / F&amp;B</option>
                <option value="hospitality">Hospitality Interior</option>
                <option value="institutional">Institutional</option>
              </select>
              <input className="erp-input" type="number" min="100" value={wizArea} onChange={(e) => setWizArea(e.target.value)} placeholder="Area (sqft)" />
              <input className="erp-input" type="number" min="1" max="20" value={wizFloors} onChange={(e) => setWizFloors(e.target.value)} placeholder="Floors" />
              <input className="erp-input" type="date" value={wizMob} onChange={(e) => setWizMob(e.target.value)} title="Mobilization Date" />
              <input className="erp-input" type="date" value={wizHandover} onChange={(e) => setWizHandover(e.target.value)} title="Contractual Handover" />
              <button type="submit" className="erp-btn erp-btn-primary">Generate Schedule</button>
            </div>
          </div>
        </form>
      )}

      {(conflicts.leaveConflicts.length > 0 || conflicts.unassignedCritical.length > 0) && (
        <div className="erp-notice" style={{ borderColor: '#b91c1c', color: '#991b1b' }}>
          Resource alerts: {conflicts.leaveConflicts.length} HRMS leave conflict(s), {conflicts.unassignedCritical.length} unassigned critical activit(ies), {conflicts.overloaded.length} overloaded assignee(s).
        </div>
      )}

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
        {(['gantt', 'table', 'lookahead', 'baseline', 'kanban', 'milestones', 'critical', 'allocation'] as const).map((v) => (
          <button key={v} onClick={() => setView(v)} className={`erp-tab ${view === v ? 'active' : ''}`}>
            {v === 'critical' ? 'Critical Path' : v === 'lookahead' ? '3-Week Look-Ahead' : v === 'baseline' ? 'Baseline Comparison' : v}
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
      ) : view === 'baseline' ? (
        <div className="erp-card">
          <div className="erp-table-wrap">
            <table className="erp-table">
              <thead>
                <tr>
                  <th>Code</th>
                  <th>Activity</th>
                  <th>Baseline Dates</th>
                  <th>Current Planned</th>
                  <th>Forecast Finish</th>
                  <th>Delay</th>
                </tr>
              </thead>
              <tbody>
                {activities.map((a) => (
                  <tr key={a.id}>
                    <td className="erp-mono">{a.activityCode}</td>
                    <td><strong>{a.name}</strong></td>
                    <td className="erp-mono">{a.baselineStart ? `${a.baselineStart} → ${a.baselineFinish}` : 'Not frozen'}</td>
                    <td className="erp-mono">{a.plannedStart} → {a.plannedFinish}</td>
                    <td className="erp-mono">{a.forecastFinish}</td>
                    <td>{a.delayDays ?? 0}d</td>
                  </tr>
                ))}
              </tbody>
            </table>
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
                  <th>Float (TF / FF)</th>
                  <th>Order By</th>
                  <th>Progress</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((a) => (
                  <tr key={a.id}>
                    <td className="erp-mono">{a.activityCode}</td>
                    <td>
                      <button type="button" onClick={() => setSelectedAct(a)} style={{ background: 'none', border: 0, padding: 0, textAlign: 'left', cursor: 'pointer', color: 'inherit' }}>
                        <strong>{a.name}</strong>
                      </button>{' '}
                      {a.isCritical && <span className="erp-badge erp-badge-red">Critical</span>}
                      {a.isReady && <span className="erp-badge erp-badge-green" style={{ marginLeft: 4 }}>Ready</span>}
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
                    <td className="erp-mono">{a.totalFloatDays}d / {a.freeFloatDays ?? 0}d</td>
                    <td className="erp-mono">{a.latestOrderDate ?? '—'}</td>
                    <td>{formatBasisPoints(a.actualProgressBp)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {selectedAct && (
        <div className="erp-card" style={{ marginBottom: 16 }}>
          <div className="erp-card-head" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span>Activity Detail: [{selectedAct.activityCode}] {selectedAct.name}</span>
            <button type="button" onClick={() => setSelectedAct(null)} className="erp-btn">Close</button>
          </div>
          <div className="erp-card-body">
            <div className="erp-sub" style={{ marginBottom: 10 }}>
              Floor: {selectedAct.floorLocation || 'General'} · Trade: {selectedAct.tradeName || 'General'} · Status: {selectedAct.status} · Latest Order Date: {selectedAct.latestOrderDate || 'N/A'}
            </div>
            <div className="erp-inline-form">
              <select className="erp-input" value={predId} onChange={(e) => setPredId(e.target.value)}>
                <option value="">Link Predecessor Activity...</option>
                {activities.filter((x) => x.id !== selectedAct.id).map((x) => (
                  <option key={x.id} value={x.id}>[{x.activityCode}] {x.name}</option>
                ))}
              </select>
              <select className="erp-input" value={depType} onChange={(e) => setDepType(e.target.value as 'FS' | 'SS' | 'FF' | 'SF')}>
                <option value="FS">FS (Finish-to-Start)</option>
                <option value="SS">SS (Start-to-Start)</option>
                <option value="FF">FF (Finish-to-Finish)</option>
                <option value="SF">SF (Start-to-Finish)</option>
              </select>
              <button type="button" onClick={() => addDependency(selectedAct.id)} className="erp-btn erp-btn-primary">
                Add Dependency
              </button>
            </div>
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
