'use client';

import { useEffect, useState } from 'react';
import { formatBasisPoints, formatQuantity, parseQuantityToParts, parseWholeNumber } from '@cog/money';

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
  entries: Array<{ id: string; activityName: string }>;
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
  const [reviewModal, setReviewModal] = useState<{ id: string; action: 'reject' | 'reverse' } | null>(null);
  const [reviewReason, setReviewReason] = useState('');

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
    let entries: Array<{ activityId: string; actualDailyMicros: string; manpowerCount: number; workPerformed: string }>;
    try {
      entries = activities
        .filter((a) => (qtyMap[a.id] ?? '').trim() !== '' || (mpMap[a.id] ?? 0) > 0 || (workMap[a.id] || '').trim())
        .map((a) => {
          const rawQty = (qtyMap[a.id] ?? '').trim();
          const micros =
            rawQty !== ''
              ? (() => {
                  const parts = parseQuantityToParts(rawQty, 'Today Qty');
                  return (BigInt(parts.quantityWhole) * 1_000_000n + BigInt(parts.quantityMillionths)).toString();
                })()
              : '0';
          return {
            activityId: a.id,
            actualDailyMicros: micros,
            manpowerCount: mpMap[a.id] ?? 0,
            workPerformed: workMap[a.id] ?? '',
          };
        });
    } catch (err) {
      setMsg(err instanceof Error ? err.message : 'Enter a valid quantity.');
      return;
    }

    if (entries.length === 0) {
      setMsg('Enter quantity, manpower, or work performed for at least one activity.');
      return;
    }

    try {
      const res = await fetch('/api/erp/siteops/dpr-submissions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ projectId, reportingDate, employeeId, submit: true, nextDayPlan, entries }),
      });
      const out = await res.json();
      if (res.ok) {
        setMsg('DPR submitted (provisional progress recorded; awaiting approval to sync schedule).');
        await refreshSubmissions();
      } else {
        setMsg(out.error || 'Failed to submit DPR');
      }
    } catch {
      setMsg('Could not reach the server to submit DPR.');
    }
  }

  async function handleReview(id: string, action: 'approve' | 'reject' | 'reverse', reason = '') {
    if (action !== 'approve' && !reason.trim()) {
      setReviewReason('');
      setReviewModal({ id, action });
      return;
    }
    const res = await fetch(`/api/erp/siteops/dpr-submissions/${id}/review`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action, reason }),
    });
    if (res.ok) {
      setReviewModal(null);
      setMsg(`DPR ${action}d and project schedule recalculated automatically.`);
      await refreshSubmissions();
    }
  }

  return (
    <div className="erp-page">
      <div className="erp-head">
        <div>
          <h1 className="erp-title">Schedule-Driven DPR</h1>
          <p className="erp-sub">
            Log progress directly against scheduled activities. Approved DPRs auto-sync CPM schedules.
          </p>
        </div>
        {msg && <div className="erp-notice">{msg}</div>}
      </div>

      <form onSubmit={handleSubmitDpr} className="erp-card">
        <div className="erp-card-head">Daily Progress Entry</div>
        <div className="erp-card-body erp-form">
          <div className="erp-form-row">
            <label className="erp-field" style={{ flex: 1 }}>
              <span>Project</span>
              <select value={projectId} onChange={(e) => setProjectId(e.target.value)} className="erp-select">
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.code} — {p.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="erp-field" style={{ flex: 1 }}>
              <span>Reported By</span>
              <select value={employeeId} onChange={(e) => setEmployeeId(e.target.value)} className="erp-select">
                {employees.map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.employeeCode} — {e.fullName}
                  </option>
                ))}
              </select>
            </label>
            <label className="erp-field" style={{ width: '170px' }}>
              <span>Reporting Date</span>
              <input type="date" value={reportingDate} onChange={(e) => setReportingDate(e.target.value)} className="erp-input" />
            </label>
          </div>

          <div className="erp-table-wrap">
            <table className="erp-table">
              <thead>
                <tr>
                  <th>Activity</th>
                  <th>Approved / Planned</th>
                  <th>Today Qty</th>
                  <th>Manpower</th>
                  <th>Work Performed</th>
                </tr>
              </thead>
              <tbody>
                {activities.length === 0 ? (
                  <tr>
                    <td colSpan={5} style={{ textAlign: 'center', color: 'var(--neutral-700)', padding: '24px' }}>
                      No open scheduled activities found for this project. Apply a schedule template first.
                    </td>
                  </tr>
                ) : (
                  activities.map((a) => (
                    <tr key={a.id}>
                      <td>
                        <strong>[{a.activityCode}] {a.name}</strong>
                        <div className="erp-sub">{a.departmentName}</div>
                      </td>
                      <td>
                        {formatBasisPoints(a.actualProgressBp)} ({formatQuantity(a.completedQtyMicros)} /{' '}
                        {formatQuantity(a.plannedQtyMicros)} {a.uom})
                      </td>
                      <td>
                        <input
                          type="number"
                          step="0.01"
                          min="0"
                          placeholder="0"
                          value={qtyMap[a.id] ?? ''}
                          onChange={(e) => setQtyMap({ ...qtyMap, [a.id]: e.target.value })}
                          className="erp-input erp-input-sm"
                        />
                      </td>
                      <td>
                        <input
                          type="number"
                          min="0"
                          placeholder="0"
                          value={mpMap[a.id] ?? ''}
                          onChange={(e) => {
                            const raw = e.target.value.trim();
                            if (!raw) {
                              setMpMap({ ...mpMap, [a.id]: 0 });
                              return;
                            }
                            try {
                              setMpMap({ ...mpMap, [a.id]: parseWholeNumber(raw, 'Manpower') });
                            } catch {
                              // Ignore intermediate non-integer input while typing
                            }
                          }}
                          className="erp-input erp-input-sm"
                        />
                      </td>
                      <td>
                        <input
                          placeholder="Work summary..."
                          value={workMap[a.id] ?? ''}
                          onChange={(e) => setWorkMap({ ...workMap, [a.id]: e.target.value })}
                          className="erp-input"
                        />
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          <div className="erp-form-row">
            <input placeholder="Next-day work plan..." value={nextDayPlan} onChange={(e) => setNextDayPlan(e.target.value)} className="erp-input" style={{ flex: 1 }} />
            <button type="submit" className="erp-btn erp-btn-primary">
              Submit DPR
            </button>
          </div>
        </div>
      </form>

      <div className="erp-card">
        <div className="erp-card-head">Recent Schedule DPR Submissions</div>
        <div className="erp-table-wrap">
          <table className="erp-table">
            <thead>
              <tr>
                <th>Date</th>
                <th>Project</th>
                <th>Submitted By</th>
                <th>Entries</th>
                <th>Status</th>
                <th>Approval</th>
              </tr>
            </thead>
            <tbody>
              {submissions.map((s) => (
                <tr key={s.id}>
                  <td className="erp-mono">{s.reportingDate}</td>
                  <td>{s.projectCode} — {s.projectName}</td>
                  <td>{s.employeeName || 'Staff'}</td>
                  <td>{s.entries.map((en) => en.activityName).join(', ')}</td>
                  <td><span className="erp-badge erp-badge-gray">{s.status}</span></td>
                  <td>
                    <div className="erp-actions">
                      {s.status === 'submitted' && (
                        <>
                          <button onClick={() => handleReview(s.id, 'approve')} className="erp-btn erp-btn-sm erp-btn-success">
                            Approve &amp; Sync
                          </button>
                          <button onClick={() => handleReview(s.id, 'reject')} className="erp-btn erp-btn-sm erp-btn-danger">
                            Reject
                          </button>
                        </>
                      )}
                      {s.status === 'approved' && (
                        <button onClick={() => handleReview(s.id, 'reverse')} className="erp-btn erp-btn-sm">
                          Reverse
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {reviewModal ? (
        <div className="drawer-layer" role="dialog" aria-modal="true" aria-label="DPR review reason">
          <div className="blanket" onClick={() => setReviewModal(null)} />
          <div className="modal">
            <div className="modal-h">
              <div className="modal-t" style={{ textTransform: 'capitalize' }}>
                {reviewModal.action} DPR
              </div>
            </div>
            <div className="modal-b">
              <label className="erp-kpi-label" htmlFor="dpr-review-reason">
                Reason for {reviewModal.action}
              </label>
              <textarea
                id="dpr-review-reason"
                rows={3}
                className="erp-input"
                value={reviewReason}
                onChange={(e) => setReviewReason(e.target.value)}
                placeholder="Enter reason..."
              />
            </div>
            <div className="modal-f">
              <button type="button" className="erp-btn" onClick={() => setReviewModal(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="erp-btn erp-btn-danger"
                onClick={() => handleReview(reviewModal.id, reviewModal.action, reviewReason || 'Correction required')}
              >
                Confirm {reviewModal.action}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
