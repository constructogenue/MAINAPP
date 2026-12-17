'use client';

import { useState } from 'react';
import {
  hrmsFetch,
  formatInrPaise,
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

interface OverviewProps {
  kpis: DashboardKpis | null;
  absentRows: AbsentRow[];
  absentDate: string;
  onAbsentDateChange: (d: string) => void;
  onNavigate: (tab: HrmsTab) => void;
}

export function HrmsDashboardSection({
  kpis,
  absentRows,
  absentDate,
  onAbsentDateChange,
  onNavigate,
}: OverviewProps) {
  return (
    <div className="hrms-stack">
      <div className="hrms-kpi-grid">
        <button type="button" className="hrms-kpi-card" onClick={() => onNavigate('directory')}>
          <span className="hrms-kpi-label">Total Workforce</span>
          <strong className="hrms-kpi-value">{kpis?.employees.total ?? 0}</strong>
          <span className="hrms-kpi-sub">
            {kpis?.employees.active ?? 0} active · {kpis?.employees.onNotice ?? 0} on notice
          </span>
        </button>

        <button type="button" className="hrms-kpi-card" onClick={() => onNavigate('attendance')}>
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
            {kpis?.attendanceToday.absent ?? 0} marked absent · {kpis?.attendanceToday.unmarked ?? 0} unmarked
          </span>
        </button>

        <button type="button" className="hrms-kpi-card" onClick={() => onNavigate('leaves')}>
          <span className="hrms-kpi-label">Pending Leave & Comp-Off</span>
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
            {formatInrPaise(kpis?.approvals.pendingExpensePaise)} in expense claims
          </span>
        </button>

        <button type="button" className="hrms-kpi-card" onClick={() => onNavigate('documents')}>
          <span className="hrms-kpi-label">Compliance & Helpdesk</span>
          <strong className="hrms-kpi-value">
            {(kpis?.operations.unverifiedDocs ?? 0) + (kpis?.operations.openTickets ?? 0)}
          </strong>
          <span className="hrms-kpi-sub">
            {kpis?.operations.unverifiedDocs ?? 0} unverified docs · {kpis?.operations.openTickets ?? 0} open tickets
          </span>
        </button>
      </div>

      <section className="card hrms-card">
        <div className="hrms-section-head">
          <div>
            <h3>Absent & Unmarked Employee Report</h3>
            <p className="erp-muted">
              Employees with no attendance log or marked absent / on leave for {absentDate}.
            </p>
          </div>
          <div className="hrms-inline-actions">
            <input
              type="date"
              className="erp-input"
              value={absentDate}
              onChange={(e) => onAbsentDateChange(e.target.value)}
            />
            <button type="button" className="erp-btn-secondary" onClick={() => onNavigate('attendance')}>
              Open Attendance
            </button>
          </div>
        </div>
        <div className="erp-table-wrap">
          <table className="erp-table">
            <thead>
              <tr>
                <th>Code</th>
                <th>Employee</th>
                <th>Department</th>
                <th>Designation</th>
                <th>Status</th>
                <th>Approved Leave</th>
                <th>Remarks</th>
              </tr>
            </thead>
            <tbody>
              {absentRows.length === 0 ? (
                <tr>
                  <td colSpan={7} className="erp-empty">
                    All active employees are accounted for on {absentDate}.
                  </td>
                </tr>
              ) : (
                absentRows.map((r) => (
                  <tr key={r.employeeId}>
                    <td className="erp-mono">{r.employeeCode}</td>
                    <td>{r.fullName}</td>
                    <td>{r.departmentName || '—'}</td>
                    <td>{r.designation || '—'}</td>
                    <td>
                      <span className={`erp-badge erp-badge-${r.attendanceStatus === 'absent' ? 'danger' : 'warn'}`}>
                        {r.attendanceStatus}
                      </span>
                    </td>
                    <td>{r.hasApprovedLeave ? 'Yes' : 'No'}</td>
                    <td>{r.remarks || '—'}</td>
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
  const [editingId, setEditingId] = useState<string | null>(null);
  const [showEmpForm, setShowEmpForm] = useState(false);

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
    setShowEmpForm(true);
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
    setShowEmpForm(true);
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
      setShowEmpForm(false);
      await onRefresh();
    } catch (err) {
      onMessage((err as Error).message);
    }
  }

  async function handleSeparate(e: Employee) {
    const exitDate = window.prompt(`Enter exit date (YYYY-MM-DD) for ${e.fullName}:`, new Date().toISOString().slice(0, 10));
    if (!exitDate) return;
    try {
      await hrmsFetch(`/employees/${e.id}/separate`, { method: 'POST', body: JSON.stringify({ dateOfExit: exitDate }) });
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
      <section className="card hrms-card">
        <div className="hrms-section-head">
          <div>
            <h3>Employee Directory ({filtered.length})</h3>
            <p className="erp-muted">Custom employee codes, reporting hierarchy, statutory KYC & lifecycle.</p>
          </div>
          <div className="hrms-inline-actions">
            <input
              type="search"
              className="erp-input"
              placeholder="Search name, code, email..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <select className="erp-select" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
              <option value="all">All Statuses</option>
              <option value="active">Active</option>
              <option value="onboarding">Onboarding</option>
              <option value="on_notice">On Notice</option>
              <option value="separated">Separated</option>
            </select>
            <select className="erp-select" value={deptFilter} onChange={(e) => setDeptFilter(e.target.value)}>
              <option value="all">All Departments</option>
              {departments.map((d) => (
                <option key={d.id} value={d.id}>{d.name}</option>
              ))}
            </select>
            <button type="button" className="erp-btn" onClick={startNew}>
              + Add Employee
            </button>
          </div>
        </div>

        {showEmpForm && (
          <form className="hrms-form-panel" onSubmit={submitEmployee}>
            <div className="hrms-section-head">
              <h4>{editingId ? 'Edit Employee' : 'Onboard New Employee'}</h4>
              <button type="button" className="erp-btn-secondary" onClick={() => setShowEmpForm(false)}>Close</button>
            </div>
            <div className="hrms-form-grid">
              <label>
                <span>Employee Code *</span>
                <input required className="erp-input" placeholder="e.g. TPS-001" value={form.employeeCode} onChange={(e) => setForm({ ...form, employeeCode: e.target.value })} />
              </label>
              <label>
                <span>Full Name *</span>
                <input required className="erp-input" value={form.fullName} onChange={(e) => setForm({ ...form, fullName: e.target.value })} />
              </label>
              <label>
                <span>Work Email</span>
                <input type="email" className="erp-input" value={form.workEmail} onChange={(e) => setForm({ ...form, workEmail: e.target.value })} />
              </label>
              <label>
                <span>Phone</span>
                <input className="erp-input" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} />
              </label>
              <label>
                <span>Designation</span>
                <input className="erp-input" value={form.designation} onChange={(e) => setForm({ ...form, designation: e.target.value })} />
              </label>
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
              <label>
                <span>Date of Joining</span>
                <input type="date" className="erp-input" value={form.dateOfJoining} onChange={(e) => setForm({ ...form, dateOfJoining: e.target.value })} />
              </label>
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
              <label>
                <span>Location</span>
                <input className="erp-input" value={form.location} onChange={(e) => setForm({ ...form, location: e.target.value })} />
              </label>
              <label>
                <span>Work Mode</span>
                <select className="erp-select" value={form.workMode} onChange={(e) => setForm({ ...form, workMode: e.target.value })}>
                  <option value="onsite">Onsite / Site</option>
                  <option value="office">Office</option>
                  <option value="hybrid">Hybrid</option>
                  <option value="remote">Remote</option>
                </select>
              </label>
              <label>
                <span>PAN</span>
                <input className="erp-input" value={form.pan} onChange={(e) => setForm({ ...form, pan: e.target.value })} />
              </label>
              <label>
                <span>UAN</span>
                <input className="erp-input" value={form.uan} onChange={(e) => setForm({ ...form, uan: e.target.value })} />
              </label>
              <label>
                <span>Bank Name</span>
                <input className="erp-input" value={form.bankName} onChange={(e) => setForm({ ...form, bankName: e.target.value })} />
              </label>
              <label>
                <span>Bank A/C (Masked)</span>
                <input className="erp-input" value={form.bankAccountMasked} onChange={(e) => setForm({ ...form, bankAccountMasked: e.target.value })} />
              </label>
              <label>
                <span>IFSC Code</span>
                <input className="erp-input" value={form.ifscCode} onChange={(e) => setForm({ ...form, ifscCode: e.target.value })} />
              </label>
              <label>
                <span>Emergency Contact</span>
                <input className="erp-input" value={form.emergencyContact} onChange={(e) => setForm({ ...form, emergencyContact: e.target.value })} />
              </label>
            </div>
            <div className="hrms-form-actions">
              <button type="submit" className="erp-btn">{editingId ? 'Save Changes' : 'Create Employee'}</button>
            </div>
          </form>
        )}

        <div className="erp-table-wrap">
          <table className="erp-table">
            <thead>
              <tr>
                <th>Code</th>
                <th>Employee</th>
                <th>Department</th>
                <th>Manager</th>
                <th>Location / Mode</th>
                <th>DOJ</th>
                <th>Status</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {filtered.length === 0 ? (
                <tr><td colSpan={8} className="erp-empty">No employees match the current filter.</td></tr>
              ) : (
                filtered.map((e) => (
                  <tr key={e.id}>
                    <td className="erp-mono">{e.employeeCode}</td>
                    <td>
                      <strong>{e.fullName}</strong>
                      <div className="erp-muted">{e.designation || '—'} · {e.workEmail || e.phone || '—'}</div>
                    </td>
                    <td>{e.departmentName || '—'}</td>
                    <td>{e.reportingManagerName || 'Top Level'}</td>
                    <td>{e.location || '—'} · {e.workMode}</td>
                    <td>{e.dateOfJoining || '—'}</td>
                    <td>
                      <span className={`erp-badge erp-badge-${e.employmentStatus === 'active' ? 'ok' : e.employmentStatus === 'separated' ? 'danger' : 'warn'}`}>
                        {e.employmentStatus}
                      </span>
                    </td>
                    <td className="hrms-actions-cell">
                      <button type="button" className="erp-btn-secondary" onClick={() => startEdit(e)}>Edit</button>
                      {e.employmentStatus !== 'separated' && (
                        <button type="button" className="erp-btn-secondary" onClick={() => handleSeparate(e)}>Separate</button>
                      )}
                      <button type="button" className="erp-btn-danger" onClick={() => handleDelete(e)}>Delete</button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="card hrms-card">
        <h3>Departments ({departments.length})</h3>
        <form className="hrms-inline-form" onSubmit={addDepartment}>
          <input required className="erp-input" placeholder="Code (e.g. PROJ)" value={deptCode} onChange={(e) => setDeptCode(e.target.value)} />
          <input required className="erp-input" placeholder="Department Name" value={deptName} onChange={(e) => setDeptName(e.target.value)} />
          <button type="submit" className="erp-btn">Add Department</button>
        </form>
        <div className="hrms-chip-list">
          {departments.map((d) => (
            <span key={d.id} className="hrms-chip">
              <strong>{d.code}</strong> · {d.name}
            </span>
          ))}
        </div>
      </section>
    </div>
  );
}

export function OrgChartSection({ employees, departments }: { employees: Employee[]; departments: Department[] }) {
  const roots = employees.filter((e) => !e.reportingManagerId || !employees.some((m) => m.id === e.reportingManagerId));

  function renderNode(emp: Employee, depth = 0): React.ReactNode {
    const reports = employees.filter((e) => e.reportingManagerId === emp.id);
    return (
      <div key={emp.id} className="hrms-org-node" style={{ marginLeft: depth > 0 ? 20 : 0 }}>
        <div className="hrms-org-card">
          <div>
            <strong>{emp.fullName}</strong> <span className="erp-mono erp-muted">({emp.employeeCode})</span>
          </div>
          <div className="erp-muted">{emp.designation || 'Team Member'} · {emp.departmentName || 'Unassigned'}</div>
        </div>
        {reports.map((r) => renderNode(r, depth + 1))}
      </div>
    );
  }

  return (
    <section className="card hrms-card">
      <h3>Organisation Chart</h3>
      <p className="erp-muted">{employees.length} employees across {departments.length} departments.</p>
      <div className="hrms-org-tree">
        {roots.length === 0 ? <p className="erp-empty">No employees found.</p> : roots.map((r) => renderNode(r))}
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

  async function toggleStatus(t: OnboardingTask) {
    const next = t.status === 'completed' ? 'pending' : 'completed';
    await hrmsFetch(`/onboarding-tasks/${t.id}`, { method: 'PATCH', body: JSON.stringify({ status: next }) });
    await onRefresh();
  }

  async function removeTask(id: string) {
    await hrmsFetch(`/onboarding-tasks/${id}`, { method: 'DELETE' });
    await onRefresh();
  }

  return (
    <section className="card hrms-card">
      <h3>Onboarding & Exit Checklists</h3>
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
        <button type="submit" className="erp-btn">Add Task</button>
      </form>

      <div className="erp-table-wrap">
        <table className="erp-table">
          <thead>
            <tr><th>Employee</th><th>Phase</th><th>Task</th><th>Category</th><th>Owner</th><th>Status</th><th>Actions</th></tr>
          </thead>
          <tbody>
            {tasks.length === 0 ? (
              <tr><td colSpan={7} className="erp-empty">No onboarding/exit tasks yet.</td></tr>
            ) : (
              tasks.map((t) => (
                <tr key={t.id}>
                  <td>{t.employeeName} <span className="erp-muted">({t.employeeCode})</span></td>
                  <td><span className="erp-badge">{t.phase}</span></td>
                  <td>{t.title}</td>
                  <td>{t.category}</td>
                  <td>{t.assignedTo || '—'}</td>
                  <td><span className={`erp-badge erp-badge-${t.status === 'completed' ? 'ok' : 'warn'}`}>{t.status}</span></td>
                  <td className="hrms-actions-cell">
                    <button type="button" className="erp-btn-secondary" onClick={() => toggleStatus(t)}>
                      {t.status === 'completed' ? 'Reopen' : 'Mark Done'}
                    </button>
                    <button type="button" className="erp-btn-danger" onClick={() => removeTask(t.id)}>Delete</button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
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
      onMessage('Document added');
      await onRefresh();
    } catch (err) {
      onMessage((err as Error).message);
    }
  }

  async function toggleVerify(d: EmployeeDoc) {
    await hrmsFetch(`/documents/${d.id}/verify`, { method: 'POST', body: JSON.stringify({ verified: !d.verified }) });
    await onRefresh();
  }

  async function deleteDoc(id: string) {
    await hrmsFetch(`/documents/${id}`, { method: 'DELETE' });
    await onRefresh();
  }

  return (
    <section className="card hrms-card">
      <h3>Employee Documents & KYC Vault</h3>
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
        <button type="submit" className="erp-btn">Save Document</button>
      </form>

      <div className="erp-table-wrap">
        <table className="erp-table">
          <thead>
            <tr><th>Employee</th><th>Type</th><th>Title</th><th>Link</th><th>Verification</th><th>Actions</th></tr>
          </thead>
          <tbody>
            {docs.length === 0 ? (
              <tr><td colSpan={6} className="erp-empty">No documents uploaded yet.</td></tr>
            ) : (
              docs.map((d) => (
                <tr key={d.id}>
                  <td>{d.employeeName} <span className="erp-muted">({d.employeeCode})</span></td>
                  <td>{d.docType}</td>
                  <td>{d.title}</td>
                  <td>{d.fileUrl ? <a href={d.fileUrl} target="_blank" rel="noreferrer">Open</a> : '—'}</td>
                  <td><span className={`erp-badge erp-badge-${d.verified ? 'ok' : 'warn'}`}>{d.verified ? 'Verified' : 'Pending'}</span></td>
                  <td className="hrms-actions-cell">
                    <button type="button" className="erp-btn-secondary" onClick={() => toggleVerify(d)}>
                      {d.verified ? 'Unverify' : 'Verify'}
                    </button>
                    <button type="button" className="erp-btn-danger" onClick={() => deleteDoc(d.id)}>Delete</button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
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
  const [subject, setSubject] = useState('Offer of Employment — The Parallel Space Private Limited');
  const [bodyMarkdown, setBodyMarkdown] = useState(
    'Dear Team Member,\n\nWe are pleased to issue this official HR communication regarding your association with The Parallel Space Private Limited.\n\nWarm regards,\nHuman Resources',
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
      <section className="card hrms-card">
        <h3>HR Letters Generator</h3>
        <form className="hrms-stack" onSubmit={issueLetter}>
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
            <button type="submit" className="erp-btn">Generate & Record Letter</button>
          </div>
        </form>

        <div className="erp-table-wrap">
          <table className="erp-table">
            <thead>
              <tr><th>Ref No</th><th>Employee</th><th>Type</th><th>Subject</th><th>Issued Date</th><th>Actions</th></tr>
            </thead>
            <tbody>
              {letters.length === 0 ? (
                <tr><td colSpan={6} className="erp-empty">No letters generated yet.</td></tr>
              ) : (
                letters.map((l) => (
                  <tr key={l.id}>
                    <td className="erp-mono">{l.referenceNo}</td>
                    <td>{l.employeeName}</td>
                    <td>{l.letterType}</td>
                    <td>{l.subject}</td>
                    <td>{l.issuedDate}</td>
                    <td className="hrms-actions-cell">
                      <button type="button" className="erp-btn-secondary" onClick={() => setPreview(l)}>Preview / Print</button>
                      <button type="button" className="erp-btn-danger" onClick={async () => { await hrmsFetch(`/letters/${l.id}`, { method: 'DELETE' }); await onRefresh(); }}>Delete</button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {preview && (
        <div className="hrms-modal-backdrop" onClick={() => setPreview(null)}>
          <div className="hrms-modal" onClick={(e) => e.stopPropagation()}>
            <div className="hrms-section-head">
              <div>
                <strong>THE PARALLEL SPACE PRIVATE LIMITED</strong>
                <div className="erp-muted">Ref: {preview.referenceNo} · Date: {preview.issuedDate}</div>
              </div>
              <div className="hrms-inline-actions">
                <button type="button" className="erp-btn" onClick={() => window.print()}>Print</button>
                <button type="button" className="erp-btn-secondary" onClick={() => setPreview(null)}>Close</button>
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
