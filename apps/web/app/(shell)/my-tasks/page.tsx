'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { formatBasisPoints } from '@cog/money';

interface TaskRow {
  id: string;
  projectId: string;
  projectCode: string;
  projectName: string;
  activityCode: string;
  name: string;
  departmentName: string;
  plannedStart: string;
  plannedFinish: string;
  forecastFinish: string;
  actualProgressBp: number;
  plannedProgressBp: number;
  isCritical: boolean;
  delayDays: number;
  blockerDepartment: string;
  dprSubmittedToday: boolean;
}

interface MyTasksResponse {
  today: TaskRow[];
  upcoming: TaskRow[];
  overdue: TaskRow[];
  needsDpr: TaskRow[];
  blocked: TaskRow[];
  all: TaskRow[];
}

export default function MyTasksPage() {
  const [data, setData] = useState<MyTasksResponse | null>(null);
  const [bucket, setBucket] = useState<'today' | 'overdue' | 'needsDpr' | 'upcoming' | 'blocked'>('today');
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetch('/api/erp/siteops/my-tasks')
      .then((r) => r.json())
      .then((d) => setData(d))
      .finally(() => setLoading(false));
  }, []);

  const rawItems = data ? data[bucket] ?? [] : [];
  const items = search.trim()
    ? rawItems.filter((t) => {
        const q = search.toLowerCase();
        return (
          t.name.toLowerCase().includes(q) ||
          t.activityCode.toLowerCase().includes(q) ||
          t.projectName.toLowerCase().includes(q) ||
          t.projectCode.toLowerCase().includes(q)
        );
      })
    : rawItems;

  return (
    <div className="erp-page">
      <div className="erp-head">
        <div>
          <h1 className="erp-title">My Tasks</h1>
          <p className="erp-sub">
            Schedule-driven daily workload, overdue items, DPR pending updates &amp; cross-department blockers.
          </p>
        </div>
        <div className="erp-actions">
          <Link href="/dpr" className="erp-btn erp-btn-primary">
            Open Schedule DPR
          </Link>
        </div>
      </div>

      {data && (
        <div className="erp-kpis">
          {(
            [
              ['today', 'Today', data.today?.length ?? 0],
              ['overdue', 'Overdue', data.overdue?.length ?? 0],
              ['needsDpr', 'DPR Due', data.needsDpr?.length ?? 0],
              ['blocked', 'Blocked', data.blocked?.length ?? 0],
              ['upcoming', 'Upcoming', data.upcoming?.length ?? 0],
            ] as const
          ).map(([key, label, count]) => (
            <button
              key={key}
              onClick={() => setBucket(key)}
              className={`erp-kpi ${bucket === key ? 'active' : ''}`}
            >
              <div className="erp-kpi-label">{label}</div>
              <div className="erp-kpi-val">{count}</div>
            </button>
          ))}
        </div>
      )}

      <div className="erp-card">
        <div className="erp-card-head erp-toolbar">
          <span>Assigned Activities ({items.length})</span>
          <input
            type="search"
            placeholder="Search project or activity..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="erp-input"
            style={{ width: '220px' }}
          />
        </div>
        <div className="erp-table-wrap">
          {loading ? (
            <div className="erp-card-body erp-sub">Loading assigned schedule activities...</div>
          ) : (
            <table className="erp-table">
              <thead>
                <tr>
                  <th>Project</th>
                  <th>Activity</th>
                  <th>Window</th>
                  <th>Plan / Actual</th>
                  <th>Delay / Blocker</th>
                  <th>DPR</th>
                </tr>
              </thead>
              <tbody>
                {items.length === 0 ? (
                  <tr>
                    <td colSpan={6} style={{ textAlign: 'center', color: 'var(--neutral-700)', padding: '24px' }}>
                      No activities in this bucket.
                    </td>
                  </tr>
                ) : (
                  items.map((t) => {
                    const actualLabel = formatBasisPoints(t.actualProgressBp);
                    const planLabel = formatBasisPoints(t.plannedProgressBp);
                    const barWidth = formatBasisPoints(t.actualProgressBp > 10000 ? 10000 : t.actualProgressBp).replace(/\s/g, '');
                    return (
                      <tr key={t.id}>
                        <td>
                          <div className="erp-mono">{t.projectCode}</div>
                          <strong>{t.projectName}</strong>
                        </td>
                        <td>
                          <strong>[{t.activityCode}] {t.name}</strong>
                          <div className="erp-sub">
                            {t.departmentName} {t.isCritical ? '· Critical Path' : ''}
                          </div>
                        </td>
                        <td className="erp-mono">
                          {t.plannedStart} → {t.plannedFinish}
                        </td>
                        <td>
                          <div className="erp-progress-row">
                            <div className="erp-progress-track">
                              <div className={`erp-progress-fill ${t.delayDays > 0 ? 'is-bad' : 'is-ok'}`} style={{ width: barWidth }} />
                            </div>
                            <span className="erp-mono">{actualLabel} / {planLabel}</span>
                          </div>
                        </td>
                        <td>
                          {t.delayDays > 0 ? (
                            <span className="erp-badge erp-badge-red">{t.delayDays}d delay</span>
                          ) : (
                            <span className="erp-badge erp-badge-green">On track</span>
                          )}
                        </td>
                        <td>
                          <Link href={`/dpr?projectId=${t.projectId}`} className="erp-btn erp-btn-sm">
                            {t.dprSubmittedToday ? 'Updated' : 'File DPR'}
                          </Link>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
}
