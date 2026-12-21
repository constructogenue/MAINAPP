'use client';

import { useState } from 'react';
import { formatBasisPoints, paise, shareBasisPoints } from '@cog/money';
import {
  formatInrPaise,
  hrmsFetch,
  type AbsentRow,
  type DashboardKpis,
  type Department,
  type Employee,
  type EmployeeDoc,
  type HrLetter,
  type HrmsTab,
  type OnboardingTask,
  type ShiftItem,
} from '../types';

function initialsOf(name: string): string {
  return name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() ?? '')
    .join('') || 'E';
}

function empBadgeClass(status: string): string {
  if (status === 'active') return 'erp-badge erp-badge-green';
  if (status === 'separated' || status === 'inactive') return 'erp-badge erp-badge-red';
  return 'erp-badge erp-badge-amber';
}

interface OverviewProps {
  kpis: DashboardKpis | null;
  absentRows: AbsentRow[];
  absentDate: string;
  onAbsentDateChange: (d: string) => void;
  onNavigate: (tab: HrmsTab) => void;
  onRefresh: () => Promise<void>;
  onMessage: (m: string) => void;
}

export function HrmsDashboardSection({
  kpis,
  absentRows,
  absentDate,
  onAbsentDateChange,
  onNavigate,
  onRefresh,
  onMessage,
}: OverviewProps) {
  const totalActive = kpis?.employees.active ?? 0;
  const shareCss = (n: number) =>
    totalActive > 0
      ? formatBasisPoints(shareBasisPoints(paise(BigInt(n)), paise(BigInt(totalActive)))).replace(/\s/g, '')
      : '0%';
  const pWidth = shareCss(kpis?.attendanceToday.present ?? 0);
  const hWidth = shareCss(kpis?.attendanceToday.halfDay ?? 0);
  const lWidth = shareCss(kpis?.attendanceToday.onLeave ?? 0);
  const aWidth = shareCss(kpis?.attendanceToday.absent ?? 0);

  async function quickMark(employeeId: string, status: 'present' | 'absent') {
    try {
      await hrmsFetch('/attendance', {
        method: 'POST',
        body: JSON.stringify({ employeeId, workDate: absentDate, status, remarks: 'Marked from Dashboard' }),
      });
      onMessage(`Marked ${status} for ${absentDate}`);
      await onRefresh();
    } catch (err) {
      onMessage((err as Error).message);
    }
  }

  return (
    <div className="hrms-stack">
      <div className="hrms-quick-strip">
        <div>
          <strong style={{ fontSize: 14 }}>Quick HR Actions</strong>
          <div className="erp-sub" style={{ marginTop: 2 }}>Jump directly to daily workforce operations</div>
        </div>
        <div className="hrms-inline-actions">
          <button type="button" className="erp-btn erp-btn-primary erp-btn-sm" onClick={() => onNavigate('directory')}>+ Add Employee</button>
          <button type="button" className="erp-btn erp-btn-sm" onClick={() => onNavigate('attendance')}>Mark Attendance</button>
          <button type="button" className="erp-btn erp-btn-sm" onClick={() => onNavigate('payroll')}>Run Payroll</button>
          <button type="button" className="erp-btn erp-btn-sm" onClick={() => onNavigate('letters')}>Issue HR Letter</button>
        </div>
      </div>

      <div className="hrms-kpi-grid">
        <button type="button" className="hrms-kpi-card hrms-kpi-brand" onClick={() => onNavigate('directory')}>
          <span className="hrms-kpi-label">Total Workforce</span>
          <strong className="hrms-kpi-value">{kpis?.employees.total ?? 0}</strong>
          <span className="hrms-kpi-sub">
            {kpis?.employees.active ?? 0} active · {kpis?.employees.onNotice ?? 0} on notice
          </span>
        </button>

        <button type="button" className="hrms-kpi-card hrms-kpi-ok" onClick={() => onNavigate('attendance')}>
          <span className="hrms-kpi-label">Present Today</span>
          <strong className="hrms-kpi-value">{kpis?.attendanceToday.present ?? 0}</strong>
          <span className="hrms-kpi-sub">
            {kpis?.attendanceToday.halfDay ?? 0} half day · {kpis?.attendanceToday.onLeave ?? 0} on leave
          </span>
        </button>

        <button type="button" className="hrms-kpi-card hrms-kpi-warn" onClick={() => onNavigate('attendance')}>
          <span className="hrms-kpi-label">Absent / Unmarked</span>
          <strong className="hrms-kpi-value">
            {(kpis?.attendanceToday.absent ?? 0) + (kpis?.attendanceToday.unmarked ?? 0)}
          </strong>
          <span className="hrms-kpi-sub">
            {kpis?.attendanceToday.absent ?? 0} absent · {kpis?.attendanceToday.unmarked ?? 0} unmarked
          </span>
        </button>

        <button type="button" className="hrms-kpi-card hrms-kpi-info" onClick={() => onNavigate('leaves')}>
          <span className="hrms-kpi-label">Leave & Comp-Off Queue</span>
          <strong className="hrms-kpi-value">
            {(kpis?.approvals.pendingLeaves ?? 0) + (kpis?.approvals.pendingCompOffs ?? 0)}
          </strong>
          <span className="hrms-kpi-sub">
            {kpis?.approvals.pendingLeaves ?? 0} leaves · {kpis?.approvals.pendingCompOffs ?? 0} comp-off
          </span>
        </button>

        <button type="button" className="hrms-kpi-card" onClick={() => onNavigate('expenses_loans')}>
          <span className="hrms-kpi-label">Pending Claims & Loans</span>
          <strong className="hrms-kpi-value">
            {(kpis?.approvals.pendingExpenses ?? 0) + (kpis?.approvals.pendingLoans ?? 0)}
          </strong>
          <span className="hrms-kpi-sub">
            {formatInrPaise(kpis?.approvals.pendingExpensePaise)} in claims
          </span>
        </button>

        <button type="button" className="hrms-kpi-card" onClick={() => onNavigate('documents')}>
          <span className="hrms-kpi-label">KYC & Helpdesk</span>
          <strong className="hrms-kpi-value">
            {(kpis?.operations.unverifiedDocs ?? 0) + (kpis?.operations.openTickets ?? 0)}
          </strong>
          <span className="hrms-kpi-sub">
            {kpis?.operations.unverifiedDocs ?? 0} unverified docs · {kpis?.operations.openTickets ?? 0} tickets
          </span>
        </button>
      </div>

      <section className="erp-card">
        <div className="erp-card-head">
          <span>Daily Workforce Pulse ({kpis?.date ?? absentDate})</span>
          <span className="erp-sub" style={{ margin: 0 }}>{kpis?.employees.active ?? 0} Active Staff</span>
        </div>
        <div className="erp-card-body">
          <div className="hrms-pulse-bar" aria-label="Attendance distribution">
            <div className="hrms-pulse-seg-present" style={{ width: pWidth }} />
            <div className="hrms-pulse-seg-half" style={{ width: hWidth }} />
            <div className="hrms-pulse-seg-leave" style={{ width: lWidth }} />
            <div className="hrms-pulse-seg-absent" style={{ width: aWidth }} />
          </div>
          <div className="hrms-pulse-legend">
            <span><i className="hrms-dot" style={{ background: '#16a34a' }} />Present: <strong>{kpis?.attendanceToday.present ?? 0}</strong></span>
            <span><i className="hrms-dot" style={{ background: '#2563eb' }} />Half Day: <strong>{kpis?.attendanceToday.halfDay ?? 0}</strong></span>
            <span><i className="hrms-dot" style={{ background: '#d97706' }} />On Leave: <strong>{kpis?.attendanceToday.onLeave ?? 0}</strong></span>
            <span><i className="hrms-dot" style={{ background: '#dc2626' }} />Absent: <strong>{kpis?.attendanceToday.absent ?? 0}</strong></span>
            <span><i className="hrms-dot" style={{ background: '#cbd5e1' }} />Unmarked: <strong>{kpis?.attendanceToday.unmarked ?? 0}</strong></span>
          </div>
        </div>
      </section>

      <section className="erp-card">
        <div className="erp-card-head">
          <div>
            <span>Absent & Unmarked Employee Report</span>
            <span className="erp-sub" style={{ marginLeft: 10 }}>
              {absentRows.length} staff unaccounted or absent on {absentDate}
            </span>
          </div>
          <div className="hrms-inline-actions">
            <input
              type="date"
              className="erp-input"
              style={{ width: 'auto' }}
              value={absentDate}
              onChange={(e) => onAbsentDateChange(e.target.value)}
            />
            <button type="button" className="erp-btn erp-btn-sm" onClick={() => onNavigate('attendance')}>
              Full Register
            </button>
          </div>
        </div>
        <div className="erp-table-wrap">
          <table className="erp-table">
            <thead>
              <tr>
                <th>Employee</th>
                <th>Department</th>
                <th>Status</th>
                <th>Approved Leave</th>
                <th>Remarks</th>
                <th>Quick Action</th>
              </tr>
            </thead>
            <tbody>
              {absentRows.length === 0 ? (
                <tr>
                  <td colSpan={6} style={{ textAlign: 'center', padding: 24, color: 'var(--neutral-600)' }}>
                    All active employees are accounted for on {absentDate}.
                  </td>
                </tr>
              ) : (
                absentRows.map((r) => (
                  <tr key={r.employeeId}>
                    <td>
                      <div className="hrms-emp-cell">
                        <span className="hrms-avatar">{initialsOf(r.fullName)}</span>
                        <div>
                          <strong>{r.fullName}</strong>
                          <div className="erp-sub" style={{ margin: 0 }}>{r.employeeCode} · {r.designation || 'Staff'}</div>
                        </div>
                      </div>
                    </td>
                    <td>{r.departmentName || '—'}</td>
                    <td>
                      <span className={`erp-badge ${r.attendanceStatus === 'absent' ? 'erp-badge-red' : 'erp-badge-amber'}`}>
                        {r.attendanceStatus}
                      </span>
                    </td>
                    <td>{r.hasApprovedLeave ? <span className="erp-badge erp-badge-blue">Approved Leave</span> : 'No'}</td>
                    <td>{r.remarks || '—'}</td>
                    <td className="hrms-actions-cell">
                      <button type="button" className="erp-btn erp-btn-sm" onClick={() => void quickMark(r.employeeId, 'present')}>Mark Present</button>
                      {r.attendanceStatus !== 'absent' && (
                        <button type="button" className="erp-btn erp-btn-danger erp-btn-sm" onClick={() => void quickMark(r.employeeId, 'absent')}>Mark Absent</button>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

interface DirectoryProps {
  employees: Employee[];
  departments: Department[];
  shifts: ShiftItem[];
  onRefresh: () => Promise<void>;
  onMessage: (m: string) => void;
}

export function DirectorySection({ employees, departments, shifts, onRefresh, onMessage }: DirectoryProps) {
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [deptFilter, setDeptFilter] = useState('all');
  const [selectedEmp, setSelectedEmp] = useState<Employee | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [showEmpModal, setShowEmpModal] = useState(false);

  const [form, setForm] = useState({
    employeeCode: '',
    fullName: '',
    workEmail: '',
    phone: '',
    designation: '',
    departmentId: '',
    reportingManagerId: '',
    shiftId: '',
    dateOfJoining: new Date().toISOString().slice(0, 10),
    employmentStatus: 'active',
    workMode: 'onsite',
    employmentType: 'full_time',
    location: 'Noida',
    pan: '',
    uan: '',
    bankName: '',
    bankAccountMasked: '',
    ifscCode: '',
    emergencyContact: '',
  });

  const [deptCode, setDeptCode] = useState('');
  const [deptName, setDeptName] = useState('');

  const filtered = employees.filter((e) => {
    if (statusFilter !== 'all' && e.employmentStatus !== statusFilter) return false;
    if (deptFilter !== 'all' && e.departmentId !== deptFilter) return false;
    if (search.trim()) {
      const q = search.toLowerCase();
      return (
        e.fullName.toLowerCase().includes(q) ||
        e.employeeCode.toLowerCase().includes(q) ||
        e.designation.toLowerCase().includes(q) ||
        e.workEmail.toLowerCase().includes(q)
      );
    }
    return true;
  });

  function startNew() {
    setEditingId(null);
    setForm({
      employeeCode: '',
      fullName: '',
      workEmail: '',
      phone: '',
      designation: '',
      departmentId: departments[0]?.id ?? '',
      reportingManagerId: '',
      shiftId: shifts[0]?.id ?? '',
      dateOfJoining: new Date().toISOString().slice(0, 10),
      employmentStatus: 'active',
      workMode: 'onsite',
      employmentType: 'full_time',
      location: 'Noida',
      pan: '',
      uan: '',
      bankName: '',
      bankAccountMasked: '',
      ifscCode: '',
      emergencyContact: '',
    });
    setShowEmpModal(true);
  }

  function startEdit(e: Employee) {
    setEditingId(e.id);
    setForm({
      employeeCode: e.employeeCode,
      fullName: e.fullName,
      workEmail: e.workEmail,
      phone: e.phone,
      designation: e.designation,
      departmentId: e.departmentId ?? '',
      reportingManagerId: e.reportingManagerId ?? '',
      shiftId: e.shiftId ?? '',
      dateOfJoining: e.dateOfJoining ?? '',
      employmentStatus: e.employmentStatus,
      workMode: e.workMode || 'onsite',
      employmentType: e.employmentType || 'full_time',
      location: e.location || '',
      pan: e.pan,
      uan: e.uan,
      bankName: e.bankName || '',
      bankAccountMasked: e.bankAccountMasked || '',
      ifscCode: e.ifscCode || '',
      emergencyContact: e.emergencyContact || '',
    });
    setSelectedEmp(null);
    setShowEmpModal(true);
  }

  async function submitEmployee(ev: React.FormEvent) {
    ev.preventDefault();
    try {
      const payload = {
        ...form,
        departmentId: form.departmentId || null,
        reportingManagerId: form.reportingManagerId || null,
        shiftId: form.shiftId || null,
        dateOfJoining: form.dateOfJoining || null,
      };
      if (editingId) {
        await hrmsFetch(`/employees/${editingId}`, { method: 'PUT', body: JSON.stringify(payload) });
        onMessage(`Updated employee ${form.employeeCode}`);
      } else {
        await hrmsFetch('/employees', { method: 'POST', body: JSON.stringify(payload) });
        onMessage(`Added employee ${form.employeeCode}`);
      }
      setShowEmpModal(false);
      await onRefresh();
    } catch (err) {
      onMessage((err as Error).message);
    }
  }

  const [invitingId, setInvitingId] = useState<string | null>(null);
  const [inviteRole, setInviteRole] = useState<string>('hrms_only');

  async function handleSendInvite(e: Employee) {
    if (invitingId) return;
    if (!e.workEmail || !e.workEmail.includes('@')) {
      onMessage(`Add a valid work email for ${e.fullName} before sending an invite.`);
      return;
    }
    setInvitingId(e.id);
    try {
      const res = await fetch('/api/erp/identity/invites', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: e.workEmail.trim().toLowerCase(),
          displayName: e.fullName,
          kind: 'staff',
          roles: inviteRole === 'hrms_only' ? [] : [inviteRole],
        }),
      });
      const out = (await res.json().catch(() => ({}))) as {
        message?: string;
        error?: string;
        url?: string;
        emailSent?: boolean;
        emailChannel?: string;
        emailError?: string;
      };
      if (!res.ok) {
        onMessage(out.message || out.error || 'Could not send invitation.');
        return;
      }
      if (out.emailSent) {
        onMessage(`Invitation email sent to ${e.workEmail} (${out.emailChannel || 'brevo'}).`);
      } else if (out.url) {
        const why = out.emailError ? ` [Email reason: ${out.emailError}]` : '';
        try {
          await navigator.clipboard.writeText(out.url);
          onMessage(`Invite link created & copied for ${e.workEmail}.${why} Link: ${out.url}`);
        } catch {
          onMessage(`Invite link created for ${e.workEmail}.${why} Link: ${out.url}`);
        }
      } else {
        onMessage(`Invite created for ${e.workEmail}.${out.emailError ? ` [Email reason: ${out.emailError}]` : ''}`);
      }
    } catch (err) {
      onMessage((err as Error).message || 'Network error sending invite.');
    } finally {
      setInvitingId(null);
    }
  }

  async function handleSeparate(e: Employee) {
    const todayIst = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    const exitDate = window.prompt(`Enter exit date (YYYY-MM-DD) for ${e.fullName}:`, todayIst);
    if (!exitDate) return;
    try {
      await hrmsFetch(`/employees/${e.id}/separate`, { method: 'POST', body: JSON.stringify({ dateOfExit: exitDate }) });
      setSelectedEmp(null);
      onMessage(`Marked ${e.fullName} as separated`);
      await onRefresh();
    } catch (err) {
      onMessage((err as Error).message);
    }
  }

  async function handleDelete(e: Employee) {
    if (!window.confirm(`Delete employee ${e.fullName} (${e.employeeCode})? This cannot be undone.`)) return;
    try {
      await hrmsFetch(`/employees/${e.id}`, { method: 'DELETE' });
      setSelectedEmp(null);
      onMessage(`Deleted employee ${e.employeeCode}`);
      await onRefresh();
    } catch (err) {
      onMessage((err as Error).message);
    }
  }

  async function addDepartment(ev: React.FormEvent) {
    ev.preventDefault();
    try {
      await hrmsFetch('/departments', { method: 'POST', body: JSON.stringify({ code: deptCode, name: deptName }) });
      setDeptCode('');
      setDeptName('');
      onMessage('Department added');
      await onRefresh();
    } catch (err) {
      onMessage((err as Error).message);
    }
  }

  return (
    <div className="hrms-stack">
      <section className="erp-card">
        <div className="erp-card-head">
          <div>
            <span>Employee Directory ({filtered.length})</span>
            <span className="erp-sub" style={{ marginLeft: 10 }}>Click any employee row to view full KYC & bank profile</span>
          </div>
          <div className="hrms-inline-actions">
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
              <span className="erp-sub" style={{ margin: 0 }}>Invite Role:</span>
              <select className="erp-select" style={{ width: 'auto' }} value={inviteRole} onChange={(e) => setInviteRole(e.target.value)}>
                <option value="hrms_only">HRMS Only (Employee Self-Service)</option>
                <option value="engineer">Engineer</option>
                <option value="site">Site Team</option>
                <option value="designer">Designer</option>
                <option value="sales">Sales</option>
                <option value="manager">Project Manager</option>
                <option value="proc">Procurement</option>
                <option value="finance">Finance</option>
                <option value="accountant">Accountant</option>
                <option value="admin">Administrator</option>
                <option value="director">Director</option>
              </select>
            </label>
            <a href="/settings/roles" className="erp-btn erp-btn-sm">Roles &amp; Access</a>
            <button type="button" className="erp-btn erp-btn-primary erp-btn-sm" onClick={startNew}>
              + Add Employee
            </button>
          </div>
        </div>
        <div className="erp-card-body">
          <div className="hrms-filter-bar">
            <div className="hrms-filter-pills">
              {(['all', 'active', 'onboarding', 'on_notice', 'separated'] as const).map((st) => (
                <button
                  key={st}
                  type="button"
                  className={`hrms-pill ${statusFilter === st ? 'is-active' : ''}`}
                  onClick={() => setStatusFilter(st)}
                >
                  {st === 'all' ? `All (${employees.length})` : st.replace('_', ' ')}
                </button>
              ))}
            </div>
            <div className="hrms-inline-actions">
              <input
                type="search"
                className="erp-input"
                style={{ width: 210 }}
                placeholder="Search name, code, email..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
              <select className="erp-select" style={{ width: 170 }} value={deptFilter} onChange={(e) => setDeptFilter(e.target.value)}>
                <option value="all">All Departments</option>
                {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
              </select>
            </div>
          </div>

          <div className="erp-table-wrap">
            <table className="erp-table">
              <thead>
                <tr>
                  <th>Employee</th>
                  <th>Department</th>
                  <th>Reporting Manager</th>
                  <th>Location / Mode</th>
                  <th>DOJ</th>
                  <th>Status</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {filtered.length === 0 ? (
                  <tr><td colSpan={7} style={{ textAlign: 'center', padding: 24, color: 'var(--neutral-600)' }}>No employees match the current filter.</td></tr>
                ) : (
                  filtered.map((e) => (
                    <tr key={e.id} style={{ cursor: 'pointer' }} onClick={() => setSelectedEmp(e)}>
                      <td>
                        <div className="hrms-emp-cell">
                          <span className="hrms-avatar">{initialsOf(e.fullName)}</span>
                          <div>
                            <strong>{e.fullName}</strong> <span className="erp-mono" style={{ color: 'var(--neutral-600)' }}>({e.employeeCode})</span>
                            <div className="erp-sub" style={{ margin: 0 }}>{e.designation || '—'} · {e.workEmail || e.phone || '—'}</div>
                          </div>
                        </div>
                      </td>
                      <td>{e.departmentName || '—'}</td>
                      <td>{e.reportingManagerName || 'Top Level'}</td>
                      <td>{e.location || '—'} · {e.workMode}</td>
                      <td>{e.dateOfJoining || '—'}</td>
                      <td><span className={empBadgeClass(e.employmentStatus)}>{e.employmentStatus.replace('_', ' ')}</span></td>
                      <td className="hrms-actions-cell" onClick={(ev) => ev.stopPropagation()}>
                        {e.employmentStatus !== 'separated' && e.workEmail ? (
                          <button
                            type="button"
                            className="erp-btn erp-btn-primary erp-btn-sm"
                            disabled={invitingId === e.id}
                            onClick={() => void handleSendInvite(e)}
                          >
                            {invitingId === e.id ? 'Sending...' : 'Send Invite'}
                          </button>
                        ) : null}
                        <button type="button" className="erp-btn erp-btn-sm" onClick={() => startEdit(e)}>Edit</button>
                        {e.employmentStatus !== 'separated' && (
                          <button type="button" className="erp-btn erp-btn-sm" onClick={() => void handleSeparate(e)}>Separate</button>
                        )}
                        <button type="button" className="erp-btn erp-btn-danger erp-btn-sm" onClick={() => void handleDelete(e)}>Delete</button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      <section className="erp-card">
        <div className="erp-card-head">
          <span>Departments ({departments.length})</span>
        </div>
        <div className="erp-card-body hrms-stack">
          <form className="hrms-inline-form" onSubmit={addDepartment}>
            <input required className="erp-input" placeholder="Code (e.g. PROJ)" value={deptCode} onChange={(e) => setDeptCode(e.target.value)} />
            <input required className="erp-input" placeholder="Department Name" value={deptName} onChange={(e) => setDeptName(e.target.value)} />
            <button type="submit" className="erp-btn erp-btn-primary">Add Department</button>
          </form>
          <div className="hrms-chip-list">
            {departments.map((d) => (
              <span key={d.id} className="hrms-chip">
                <strong>{d.code}</strong> · {d.name}
              </span>
            ))}
          </div>
        </div>
      </section>

      {selectedEmp && (
        <div className="hrms-drawer-backdrop" onClick={() => setSelectedEmp(null)}>
          <aside className="hrms-drawer" onClick={(e) => e.stopPropagation()}>
            <div className="hrms-section-head">
              <div className="hrms-emp-cell">
                <span className="hrms-avatar hrms-avatar-lg">{initialsOf(selectedEmp.fullName)}</span>
                <div>
                  <strong style={{ fontSize: 16 }}>{selectedEmp.fullName}</strong>
                  <div className="erp-sub" style={{ margin: 0 }}>{selectedEmp.employeeCode} · {selectedEmp.designation || 'Team Member'}</div>
                </div>
              </div>
              <button type="button" className="erp-btn erp-btn-sm" onClick={() => setSelectedEmp(null)}>Close</button>
            </div>

            <div className="hrms-inline-actions">
              <span className={empBadgeClass(selectedEmp.employmentStatus)}>{selectedEmp.employmentStatus}</span>
              <span className="erp-badge erp-badge-blue">{selectedEmp.workMode}</span>
              <span className="erp-badge erp-badge-gray">{selectedEmp.employmentType.replace('_', ' ')}</span>
              {selectedEmp.employmentStatus !== 'separated' && selectedEmp.workEmail ? (
                <button
                  type="button"
                  className="erp-btn erp-btn-primary erp-btn-sm"
                  disabled={invitingId === selectedEmp.id}
                  onClick={() => void handleSendInvite(selectedEmp)}
                >
                  {invitingId === selectedEmp.id ? 'Sending...' : 'Send Invite Email'}
                </button>
              ) : null}
            </div>

            <div className="hrms-kv-grid">
              <div><span>Department</span><strong>{selectedEmp.departmentName || '—'}</strong></div>
              <div><span>Manager</span><strong>{selectedEmp.reportingManagerName || 'Top Level'}</strong></div>
              <div><span>Work Email</span><strong>{selectedEmp.workEmail || '—'}</strong></div>
              <div><span>Phone</span><strong>{selectedEmp.phone || '—'}</strong></div>
              <div><span>Date of Joining</span><strong>{selectedEmp.dateOfJoining || '—'}</strong></div>
              <div><span>Location</span><strong>{selectedEmp.location || '—'}</strong></div>
              <div><span>Shift</span><strong>{selectedEmp.shiftName || 'Default'}</strong></div>
              <div><span>Emergency</span><strong>{selectedEmp.emergencyContact || '—'}</strong></div>
            </div>

            <div className="hrms-kv-grid">
              <div><span>PAN</span><strong className="erp-mono">{selectedEmp.pan || '—'}</strong></div>
              <div><span>UAN</span><strong className="erp-mono">{selectedEmp.uan || '—'}</strong></div>
              <div><span>Bank Name</span><strong>{selectedEmp.bankName || '—'}</strong></div>
              <div><span>Account</span><strong className="erp-mono">{selectedEmp.bankAccountMasked || '—'}</strong></div>
              <div><span>IFSC</span><strong className="erp-mono">{selectedEmp.ifscCode || '—'}</strong></div>
              <div><span>Exit Date</span><strong>{selectedEmp.dateOfExit || '—'}</strong></div>
            </div>

            <div className="hrms-inline-actions" style={{ marginTop: 'auto' }}>
              <button type="button" className="erp-btn erp-btn-primary" onClick={() => startEdit(selectedEmp)}>Edit Profile</button>
              {selectedEmp.employmentStatus !== 'separated' && (
                <button type="button" className="erp-btn" onClick={() => void handleSeparate(selectedEmp)}>Mark Separated</button>
              )}
              <button type="button" className="erp-btn erp-btn-danger" onClick={() => void handleDelete(selectedEmp)}>Delete</button>
            </div>
          </aside>
        </div>
      )}

      {showEmpModal && (
        <div className="hrms-modal-backdrop" onClick={() => setShowEmpModal(false)}>
          <form className="hrms-modal hrms-stack" onClick={(e) => e.stopPropagation()} onSubmit={submitEmployee}>
            <div className="hrms-section-head">
              <h3>{editingId ? `Edit Employee · ${form.employeeCode}` : 'Onboard New Employee'}</h3>
              <button type="button" className="erp-btn erp-btn-sm" onClick={() => setShowEmpModal(false)}>Close</button>
            </div>
            <div className="hrms-form-grid">
              <label><span>Employee Code *</span><input required className="erp-input" placeholder="e.g. TPS-001" value={form.employeeCode} onChange={(e) => setForm({ ...form, employeeCode: e.target.value })} /></label>
              <label><span>Full Name *</span><input required className="erp-input" value={form.fullName} onChange={(e) => setForm({ ...form, fullName: e.target.value })} /></label>
              <label><span>Work Email</span><input type="email" className="erp-input" value={form.workEmail} onChange={(e) => setForm({ ...form, workEmail: e.target.value })} /></label>
              <label><span>Phone</span><input className="erp-input" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} /></label>
              <label><span>Designation</span><input className="erp-input" value={form.designation} onChange={(e) => setForm({ ...form, designation: e.target.value })} /></label>
              <label>
                <span>Department</span>
                <select className="erp-select" value={form.departmentId} onChange={(e) => setForm({ ...form, departmentId: e.target.value })}>
                  <option value="">— Unassigned —</option>
                  {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                </select>
              </label>
              <label>
                <span>Reporting Manager</span>
                <select className="erp-select" value={form.reportingManagerId} onChange={(e) => setForm({ ...form, reportingManagerId: e.target.value })}>
                  <option value="">— Top Level —</option>
                  {employees.filter((x) => x.id !== editingId).map((m) => <option key={m.id} value={m.id}>{m.fullName} ({m.employeeCode})</option>)}
                </select>
              </label>
              <label>
                <span>Assigned Shift</span>
                <select className="erp-select" value={form.shiftId} onChange={(e) => setForm({ ...form, shiftId: e.target.value })}>
                  <option value="">— Default —</option>
                  {shifts.map((s) => <option key={s.id} value={s.id}>{s.name} ({s.startTime}-{s.endTime})</option>)}
                </select>
              </label>
              <label><span>Date of Joining</span><input type="date" className="erp-input" value={form.dateOfJoining} onChange={(e) => setForm({ ...form, dateOfJoining: e.target.value })} /></label>
              <label>
                <span>Status</span>
                <select className="erp-select" value={form.employmentStatus} onChange={(e) => setForm({ ...form, employmentStatus: e.target.value })}>
                  <option value="active">Active</option>
                  <option value="onboarding">Onboarding</option>
                  <option value="on_notice">On Notice</option>
                  <option value="separated">Separated</option>
                  <option value="inactive">Inactive</option>
                </select>
              </label>
              <label><span>Location</span><input className="erp-input" value={form.location} onChange={(e) => setForm({ ...form, location: e.target.value })} /></label>
              <label>
                <span>Work Mode</span>
                <select className="erp-select" value={form.workMode} onChange={(e) => setForm({ ...form, workMode: e.target.value })}>
                  <option value="onsite">Onsite / Site</option>
                  <option value="office">Office</option>
                  <option value="hybrid">Hybrid</option>
                  <option value="remote">Remote</option>
                </select>
              </label>
              <label><span>PAN</span><input className="erp-input" value={form.pan} onChange={(e) => setForm({ ...form, pan: e.target.value })} /></label>
              <label><span>UAN</span><input className="erp-input" value={form.uan} onChange={(e) => setForm({ ...form, uan: e.target.value })} /></label>
              <label><span>Bank Name</span><input className="erp-input" value={form.bankName} onChange={(e) => setForm({ ...form, bankName: e.target.value })} /></label>
              <label><span>Bank A/C (Masked)</span><input className="erp-input" value={form.bankAccountMasked} onChange={(e) => setForm({ ...form, bankAccountMasked: e.target.value })} /></label>
              <label><span>IFSC Code</span><input className="erp-input" value={form.ifscCode} onChange={(e) => setForm({ ...form, ifscCode: e.target.value })} /></label>
              <label><span>Emergency Contact</span><input className="erp-input" value={form.emergencyContact} onChange={(e) => setForm({ ...form, emergencyContact: e.target.value })} /></label>
            </div>
            <div className="hrms-form-actions">
              <button type="button" className="erp-btn" onClick={() => setShowEmpModal(false)}>Cancel</button>
              <button type="submit" className="erp-btn erp-btn-primary">{editingId ? 'Save Changes' : 'Create Employee'}</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}

export function OrgChartSection({ employees, departments }: { employees: Employee[]; departments: Department[] }) {
  const roots = employees.filter((e) => !e.reportingManagerId || !employees.some((m) => m.id === e.reportingManagerId));

  function renderNode(emp: Employee, depth = 0): React.ReactNode {
    const reports = employees.filter((e) => e.reportingManagerId === emp.id);
    return (
      <div key={emp.id} className="hrms-org-node" style={{ marginLeft: depth > 0 ? 18 : 0 }}>
        <div className="hrms-org-card">
          <div className="hrms-emp-cell">
            <span className="hrms-avatar">{initialsOf(emp.fullName)}</span>
            <div>
              <strong>{emp.fullName}</strong> <span className="erp-mono" style={{ color: 'var(--neutral-600)' }}>({emp.employeeCode})</span>
              <div className="erp-sub" style={{ margin: 0 }}>{emp.designation || 'Team Member'} · {emp.departmentName || 'Unassigned'}</div>
            </div>
          </div>
          {reports.length > 0 && <span className="erp-badge erp-badge-blue">{reports.length} direct</span>}
        </div>
        {reports.map((r) => renderNode(r, depth + 1))}
      </div>
    );
  }

  return (
    <section className="erp-card">
      <div className="erp-card-head">
        <span>Organisation Chart</span>
        <span className="erp-sub" style={{ margin: 0 }}>{employees.length} employees across {departments.length} departments</span>
      </div>
      <div className="erp-card-body">
        <div className="hrms-org-tree">
          {roots.length === 0 ? <p className="erp-sub">No employees found.</p> : roots.map((r) => renderNode(r))}
        </div>
      </div>
    </section>
  );
}

export function OnboardingSection({
  tasks,
  employees,
  onRefresh,
  onMessage,
}: {
  tasks: OnboardingTask[];
  employees: Employee[];
  onRefresh: () => Promise<void>;
  onMessage: (m: string) => void;
}) {
  const [employeeId, setEmployeeId] = useState(employees[0]?.id ?? '');
  const [phase, setPhase] = useState<'onboarding' | 'exit'>('onboarding');
  const [title, setTitle] = useState('');
  const [category, setCategory] = useState('HR');
  const [assignedTo, setAssignedTo] = useState('HR Operations');

  async function addTask(ev: React.FormEvent) {
    ev.preventDefault();
    try {
      await hrmsFetch('/onboarding-tasks', {
        method: 'POST',
        body: JSON.stringify({ employeeId: employeeId || employees[0]?.id, phase, title, category, assignedTo }),
      });
      setTitle('');
      onMessage('Lifecycle task added');
      await onRefresh();
    } catch (err) {
      onMessage((err as Error).message);
    }
  }

  return (
    <section className="erp-card">
      <div className="erp-card-head">
        <span>Onboarding & Exit Checklists ({tasks.length})</span>
      </div>
      <div className="erp-card-body hrms-stack">
        <form className="hrms-inline-form" onSubmit={addTask}>
          <select className="erp-select" value={employeeId || employees[0]?.id || ''} onChange={(e) => setEmployeeId(e.target.value)}>
            {employees.map((e) => <option key={e.id} value={e.id}>{e.fullName} ({e.employeeCode})</option>)}
          </select>
          <select className="erp-select" value={phase} onChange={(e) => setPhase(e.target.value as 'onboarding' | 'exit')}>
            <option value="onboarding">Onboarding</option>
            <option value="exit">Exit Clearance</option>
          </select>
          <input required className="erp-input" placeholder="Task title (e.g. Laptop handover)" value={title} onChange={(e) => setTitle(e.target.value)} />
          <input className="erp-input" placeholder="Category (HR/IT/Finance)" value={category} onChange={(e) => setCategory(e.target.value)} />
          <input className="erp-input" placeholder="Owner" value={assignedTo} onChange={(e) => setAssignedTo(e.target.value)} />
          <button type="submit" className="erp-btn erp-btn-primary">Add Task</button>
        </form>

        <div className="erp-table-wrap">
          <table className="erp-table">
            <thead>
              <tr><th>Employee</th><th>Phase</th><th>Task</th><th>Category</th><th>Owner</th><th>Status</th><th>Actions</th></tr>
            </thead>
            <tbody>
              {tasks.length === 0 ? (
                <tr><td colSpan={7} style={{ textAlign: 'center', padding: 20, color: 'var(--neutral-600)' }}>No onboarding or exit tasks yet.</td></tr>
              ) : (
                tasks.map((t) => (
                  <tr key={t.id}>
                    <td>{t.employeeName} <span className="erp-mono">({t.employeeCode})</span></td>
                    <td><span className={`erp-badge ${t.phase === 'exit' ? 'erp-badge-amber' : 'erp-badge-blue'}`}>{t.phase}</span></td>
                    <td>{t.title}</td>
                    <td>{t.category}</td>
                    <td>{t.assignedTo || '—'}</td>
                    <td><span className={`erp-badge ${t.status === 'completed' ? 'erp-badge-green' : 'erp-badge-amber'}`}>{t.status}</span></td>
                    <td className="hrms-actions-cell">
                      <button type="button" className="erp-btn erp-btn-sm" onClick={async () => { await hrmsFetch(`/onboarding-tasks/${t.id}`, { method: 'PATCH', body: JSON.stringify({ status: t.status === 'completed' ? 'pending' : 'completed' }) }); await onRefresh(); }}>
                        {t.status === 'completed' ? 'Reopen' : 'Mark Done'}
                      </button>
                      <button type="button" className="erp-btn erp-btn-danger erp-btn-sm" onClick={async () => { await hrmsFetch(`/onboarding-tasks/${t.id}`, { method: 'DELETE' }); await onRefresh(); }}>Delete</button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}

export function DocumentsSection({
  docs,
  employees,
  onRefresh,
  onMessage,
}: {
  docs: EmployeeDoc[];
  employees: Employee[];
  onRefresh: () => Promise<void>;
  onMessage: (m: string) => void;
}) {
  const [employeeId, setEmployeeId] = useState(employees[0]?.id ?? '');
  const [docType, setDocType] = useState('PAN Card');
  const [title, setTitle] = useState('');
  const [fileUrl, setFileUrl] = useState('');

  async function addDoc(ev: React.FormEvent) {
    ev.preventDefault();
    try {
      await hrmsFetch('/documents', {
        method: 'POST',
        body: JSON.stringify({ employeeId: employeeId || employees[0]?.id, docType, title, fileUrl }),
      });
      setTitle('');
      setFileUrl('');
      onMessage('Document saved');
      await onRefresh();
    } catch (err) {
      onMessage((err as Error).message);
    }
  }

  return (
    <section className="erp-card">
      <div className="erp-card-head">
        <span>Employee Documents & KYC Vault ({docs.length})</span>
      </div>
      <div className="erp-card-body hrms-stack">
        <form className="hrms-inline-form" onSubmit={addDoc}>
          <select className="erp-select" value={employeeId || employees[0]?.id || ''} onChange={(e) => setEmployeeId(e.target.value)}>
            {employees.map((e) => <option key={e.id} value={e.id}>{e.fullName} ({e.employeeCode})</option>)}
          </select>
          <select className="erp-select" value={docType} onChange={(e) => setDocType(e.target.value)}>
            <option>PAN Card</option>
            <option>Aadhaar</option>
            <option>Offer Letter</option>
            <option>Educational Certificate</option>
            <option>Bank Proof</option>
            <option>Relieving Letter</option>
          </select>
          <input required className="erp-input" placeholder="Document title" value={title} onChange={(e) => setTitle(e.target.value)} />
          <input className="erp-input" placeholder="Document URL (Cloudinary / Drive)" value={fileUrl} onChange={(e) => setFileUrl(e.target.value)} />
          <button type="submit" className="erp-btn erp-btn-primary">Save Document</button>
        </form>

        <div className="erp-table-wrap">
          <table className="erp-table">
            <thead>
              <tr><th>Employee</th><th>Type</th><th>Title</th><th>Link</th><th>Verification</th><th>Actions</th></tr>
            </thead>
            <tbody>
              {docs.length === 0 ? (
                <tr><td colSpan={6} style={{ textAlign: 'center', padding: 20, color: 'var(--neutral-600)' }}>No documents uploaded yet.</td></tr>
              ) : (
                docs.map((d) => (
                  <tr key={d.id}>
                    <td>{d.employeeName} <span className="erp-mono">({d.employeeCode})</span></td>
                    <td>{d.docType}</td>
                    <td>{d.title}</td>
                    <td>{d.fileUrl ? <a href={d.fileUrl} target="_blank" rel="noreferrer">Open</a> : '—'}</td>
                    <td><span className={`erp-badge ${d.verified ? 'erp-badge-green' : 'erp-badge-amber'}`}>{d.verified ? 'Verified' : 'Pending'}</span></td>
                    <td className="hrms-actions-cell">
                      <button type="button" className="erp-btn erp-btn-sm" onClick={async () => { await hrmsFetch(`/documents/${d.id}/verify`, { method: 'POST', body: JSON.stringify({ verified: !d.verified }) }); await onRefresh(); }}>
                        {d.verified ? 'Unverify' : 'Verify'}
                      </button>
                      <button type="button" className="erp-btn erp-btn-danger erp-btn-sm" onClick={async () => { await hrmsFetch(`/documents/${d.id}`, { method: 'DELETE' }); await onRefresh(); }}>Delete</button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}

export function LettersSection({
  letters,
  employees,
  onRefresh,
  onMessage,
}: {
  letters: HrLetter[];
  employees: Employee[];
  onRefresh: () => Promise<void>;
  onMessage: (m: string) => void;
}) {
  const [employeeId, setEmployeeId] = useState(employees[0]?.id ?? '');
  const [letterType, setLetterType] = useState('Offer Letter');
  const [subject, setSubject] = useState('Offer of Employment');
  const [bodyMarkdown, setBodyMarkdown] = useState(
    'Dear Team Member,\n\nWe are pleased to issue this official HR communication regarding your association with the organisation.\n\nWarm regards,\nHuman Resources',
  );
  const [preview, setPreview] = useState<HrLetter | null>(null);

  async function issueLetter(ev: React.FormEvent) {
    ev.preventDefault();
    try {
      await hrmsFetch('/letters', {
        method: 'POST',
        body: JSON.stringify({ employeeId: employeeId || employees[0]?.id, letterType, subject, bodyMarkdown }),
      });
      onMessage('HR letter issued');
      await onRefresh();
    } catch (err) {
      onMessage((err as Error).message);
    }
  }

  return (
    <div className="hrms-stack">
      <section className="erp-card">
        <div className="erp-card-head">
          <span>HR Letters Generator ({letters.length})</span>
        </div>
        <div className="erp-card-body hrms-stack">
          <form className="hrms-form-panel" onSubmit={issueLetter}>
            <div className="hrms-form-grid">
              <label>
                <span>Employee</span>
                <select className="erp-select" value={employeeId || employees[0]?.id || ''} onChange={(e) => setEmployeeId(e.target.value)}>
                  {employees.map((e) => <option key={e.id} value={e.id}>{e.fullName} ({e.employeeCode})</option>)}
                </select>
              </label>
              <label>
                <span>Letter Type</span>
                <select className="erp-select" value={letterType} onChange={(e) => setLetterType(e.target.value)}>
                  <option>Offer Letter</option>
                  <option>Appointment Letter</option>
                  <option>Salary Revision Letter</option>
                  <option>Experience & Relieving Letter</option>
                  <option>Warning / Show Cause Notice</option>
                </select>
              </label>
              <label>
                <span>Subject</span>
                <input required className="erp-input" value={subject} onChange={(e) => setSubject(e.target.value)} />
              </label>
            </div>
            <textarea className="erp-input" rows={4} value={bodyMarkdown} onChange={(e) => setBodyMarkdown(e.target.value)} />
            <div className="hrms-form-actions">
              <button type="submit" className="erp-btn erp-btn-primary">Generate & Record Letter</button>
            </div>
          </form>

          <div className="erp-table-wrap">
            <table className="erp-table">
              <thead>
                <tr><th>Ref No</th><th>Employee</th><th>Type</th><th>Subject</th><th>Issued Date</th><th>Actions</th></tr>
              </thead>
              <tbody>
                {letters.length === 0 ? (
                  <tr><td colSpan={6} style={{ textAlign: 'center', padding: 20, color: 'var(--neutral-600)' }}>No letters generated yet.</td></tr>
                ) : (
                  letters.map((l) => (
                    <tr key={l.id}>
                      <td className="erp-mono">{l.referenceNo}</td>
                      <td>{l.employeeName}</td>
                      <td>{l.letterType}</td>
                      <td>{l.subject}</td>
                      <td>{l.issuedDate}</td>
                      <td className="hrms-actions-cell">
                        <button type="button" className="erp-btn erp-btn-sm" onClick={() => setPreview(l)}>Preview / Print</button>
                        <button type="button" className="erp-btn erp-btn-danger erp-btn-sm" onClick={async () => { await hrmsFetch(`/letters/${l.id}`, { method: 'DELETE' }); await onRefresh(); }}>Delete</button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      {preview && (
        <div className="hrms-modal-backdrop" onClick={() => setPreview(null)}>
          <div className="hrms-modal" onClick={(e) => e.stopPropagation()}>
            <div className="hrms-section-head">
              <div>
                <strong>Official HR Communication</strong>
                <div className="erp-sub" style={{ margin: 0 }}>Ref: {preview.referenceNo} · Date: {preview.issuedDate}</div>
              </div>
              <div className="hrms-inline-actions">
                <button type="button" className="erp-btn erp-btn-primary erp-btn-sm" onClick={() => window.print()}>Print</button>
                <button type="button" className="erp-btn erp-btn-sm" onClick={() => setPreview(null)}>Close</button>
              </div>
            </div>
            <hr />
            <p><strong>To:</strong> {preview.employeeName} ({preview.employeeCode}) — {preview.designation}</p>
            <p><strong>Subject:</strong> {preview.subject}</p>
            <pre className="hrms-letter-body">{preview.bodyMarkdown}</pre>
          </div>
        </div>
      )}
    </div>
  );
}
