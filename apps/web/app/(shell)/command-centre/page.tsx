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
}

const HEALTH_CLASS: Record<string, string> = {
  on_track: 'erp-badge erp-badge-green',
  at_risk: 'erp-badge erp-badge-amber',
  delayed: 'erp-badge erp-badge-red',
  ahead: 'erp-badge erp-badge-blue',
  not_started: 'erp-badge erp-badge-gray',
};

export default function CommandCentrePage() {
  const [data, setData] = useState<CommandCentreData | null>(null);
  const [error, setError] = useState('');
  const [sweepMsg, setSweepMsg] = useState('');
  const [healthFilter, setHealthFilter] = useState<string>('all');
  const [query, setQuery] = useState('');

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
    try {
      const res = await fetch('/api/erp/workflow/escalations/sweep', { method: 'POST' });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) {
        setSweepMsg(out.message || out.error || 'Escalation sweep failed.');
        return;
      }
      setSweepMsg(`Escalation sweep complete: scanned ${out.scanned ?? 0} delayed activities, dispatched ${out.sent ?? 0} alerts.`);
    } catch {
      setSweepMsg('Network error running escalation sweep.');
    }
  }

  if (error) {
    return (
      <div className="erp-page">
        <div className="erp-notice erp-notice-error">{error}</div>
      </div>
    );
  }

  if (!data) {
    return <div className="erp-page erp-sub">Loading Management Command Centre...</div>;
  }

  const s = data.summary;
  const filteredProjects = data.projectHealth.filter((p) => {
    if (healthFilter !== 'all' && p.health !== healthFilter) return false;
    if (query.trim()) {
      const q = query.toLowerCase();
      return p.name.toLowerCase().includes(q) || p.code.toLowerCase().includes(q);
    }
    return true;
  });

  return (
    <div className="erp-page">
      <div className="erp-head">
        <div>
          <h1 className="erp-title">Management Command Centre</h1>
          <p className="erp-sub">
            Weighted schedule progress, SPI, project health, delayed activity accountability &amp; automated escalations.
          </p>
        </div>
        <div className="erp-actions">
          <button onClick={runSweep} className="erp-btn erp-btn-primary">
            Run Escalation Sweep
          </button>
        </div>
      </div>

      {sweepMsg && <div className="erp-notice">{sweepMsg}</div>}

      <div className="erp-kpis">
        <button type="button" onClick={() => setHealthFilter('all')} className={`erp-kpi ${healthFilter === 'all' ? 'active' : ''}`}>
          <div className="erp-kpi-label">Active Projects</div>
          <div className="erp-kpi-val">{s.totalActiveProjects}</div>
        </button>
        <button type="button" onClick={() => setHealthFilter('on_track')} className={`erp-kpi ${healthFilter === 'on_track' ? 'active' : ''}`}>
          <div className="erp-kpi-label">On Track / Ahead</div>
          <div className="erp-kpi-val" style={{ color: '#166534' }}>{s.onSchedule + s.ahead}</div>
        </button>
        <button type="button" onClick={() => setHealthFilter('at_risk')} className={`erp-kpi ${healthFilter === 'at_risk' ? 'active' : ''}`}>
          <div className="erp-kpi-label">At Risk</div>
          <div className="erp-kpi-val" style={{ color: '#92400e' }}>{s.atRisk}</div>
        </button>
        <button type="button" onClick={() => setHealthFilter('delayed')} className={`erp-kpi ${healthFilter === 'delayed' ? 'active' : ''}`}>
          <div className="erp-kpi-label">Delayed</div>
          <div className="erp-kpi-val" style={{ color: '#b91c1c' }}>{s.delayed}</div>
        </button>
        <div className="erp-kpi">
          <div className="erp-kpi-label">Pending DPRs</div>
          <div className="erp-kpi-val">{s.pendingDprApprovals}</div>
        </div>
        <div className="erp-kpi">
          <div className="erp-kpi-label">Material Blockers</div>
          <div className="erp-kpi-val">{s.procurementBlockerCount}</div>
        </div>
      </div>

      <div className="erp-card">
        <div className="erp-card-head erp-toolbar">
          <span>Project Health &amp; SPI ({filteredProjects.length})</span>
          <div className="erp-actions">
            <input
              type="search"
              placeholder="Search project..."
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              className="erp-input"
              style={{ width: '190px' }}
            />
            <select value={healthFilter} onChange={(e) => setHealthFilter(e.target.value)} className="erp-select" style={{ width: '150px' }}>
              <option value="all">All Health</option>
              <option value="on_track">On Track</option>
              <option value="ahead">Ahead</option>
              <option value="at_risk">At Risk</option>
              <option value="delayed">Delayed</option>
              <option value="not_started">Not Started</option>
            </select>
          </div>
        </div>
        <div className="erp-table-wrap">
          <table className="erp-table">
            <thead>
              <tr>
                <th>Project</th>
                <th>Health</th>
                <th>Weighted Plan</th>
                <th>Weighted Actual</th>
                <th>SPI</th>
                <th>Forecast Handover</th>
                <th>Delayed</th>
              </tr>
            </thead>
            <tbody>
              {filteredProjects.length === 0 ? (
                <tr>
                  <td colSpan={7} style={{ textAlign: 'center', color: 'var(--neutral-700)', padding: '24px' }}>
                    No projects match the selected health filter.
                  </td>
                </tr>
              ) : (
                filteredProjects.map((p) => (
                  <tr key={p.projectId}>
                    <td>
                      <Link href={`/projects/${p.projectId}/schedule`} className="erp-link">
                        {p.code} — {p.name}
                      </Link>
                    </td>
                    <td>
                      <span className={HEALTH_CLASS[p.health] ?? 'erp-badge erp-badge-gray'}>
                        {p.health.replace('_', ' ')}
                      </span>
                    </td>
                    <td>
                      <div className="erp-progress-row">
                        <div className="erp-progress-track">
                          <div className="erp-progress-fill" style={{ width: `${p.weightedPlannedPct > 100 ? 100 : p.weightedPlannedPct}%` }} />
                        </div>
                        <span className="erp-mono">{p.weightedPlannedPct}%</span>
                      </div>
                    </td>
                    <td>
                      <div className="erp-progress-row">
                        <div className="erp-progress-track">
                          <div className={`erp-progress-fill ${p.health === 'delayed' ? 'is-bad' : 'is-ok'}`} style={{ width: `${p.weightedActualPct > 100 ? 100 : p.weightedActualPct}%` }} />
                        </div>
                        <span className="erp-mono">{p.weightedActualPct}%</span>
                      </div>
                    </td>
                    <td className="erp-mono">{p.spi ?? '—'}</td>
                    <td className="erp-mono">{p.forecastHandover ?? '—'}</td>
                    <td style={{ color: p.delayedCount > 0 ? '#b91c1c' : undefined, fontWeight: p.delayedCount > 0 ? 700 : 400 }}>{p.delayedCount}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      <div className="erp-card">
        <div className="erp-card-head">Delayed Activity Accountability</div>
        <div className="erp-table-wrap">
          <table className="erp-table">
            <thead>
              <tr>
                <th>Project</th>
                <th>Activity</th>
                <th>Delay</th>
                <th>Responsible Employee</th>
                <th>Blocker Owner</th>
                <th>Recovery Date</th>
                <th>Escalation</th>
              </tr>
            </thead>
            <tbody>
              {data.delayedAccountability.length === 0 ? (
                <tr>
                  <td colSpan={7} style={{ textAlign: 'center', color: 'var(--neutral-700)', padding: '24px' }}>
                    No delayed activities across active projects.
                  </td>
                </tr>
              ) : (
                data.delayedAccountability.map((d) => (
                  <tr key={d.activityId}>
                    <td className="erp-mono">{d.projectCode}</td>
                    <td>
                      <strong>[{d.activityCode}]</strong> {d.activityName}
                    </td>
                    <td style={{ color: '#b91c1c', fontWeight: 600 }}>{d.delayDays}d</td>
                    <td style={{ fontWeight: 600 }}>{d.responsibleEmployee}</td>
                    <td>{d.blockerOwner}</td>
                    <td className="erp-mono">{d.recoveryCommitment ?? 'Pending'}</td>
                    <td>{d.escalationStatus}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
