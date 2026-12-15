'use client';

import { useEffect, useState } from 'react';

interface Department {
  id: string;
  code: string;
  name: string;
}

interface Employee {
  id: string;
  employeeCode: string;
  fullName: string;
  workEmail: string;
  designation: string;
  departmentName: string | null;
  employmentStatus: string;
}

interface LeaveReq {
  id: string;
  employeeName: string;
  leaveTypeName: string;
  startDate: string;
  endDate: string;
  daysCount: string;
  status: string;
}

interface PerfRow {
  employeeId: string;
  employeeCode: string;
  fullName: string;
  totalAssigned: number;
  completedCount: number;
  delayedCount: number;
  avgProgressPct: number | null;
}

export default function HrmsPage() {
  const [tab, setTab] = useState<'employees' | 'attendance' | 'leaves' | 'holidays' | 'performance'>('employees');
  const [departments, setDepartments] = useState<Department[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [leaves, setLeaves] = useState<LeaveReq[]>([]);
  const [holidays, setHolidays] = useState<Array<{ id: string; holidayDate: string; name: string }>>([]);
  const [leaveTypes, setLeaveTypes] = useState<Array<{ id: string; code: string; name: string }>>([]);
  const [performance, setPerformance] = useState<PerfRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState('');

  const [empCode, setEmpCode] = useState('');
  const [fullName, setFullName] = useState('');
  const [workEmail, setWorkEmail] = useState('');
  const [designation, setDesignation] = useState('');
  const [deptId, setDeptId] = useState('');

  const [deptCode, setDeptCode] = useState('');
  const [deptName, setDeptName] = useState('');

  const [attEmpId, setAttEmpId] = useState('');
  const [attDate, setAttDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [attStatus, setAttStatus] = useState<'present' | 'absent' | 'half_day' | 'on_leave'>('present');

  async function loadAll() {
    setLoading(true);
    try {
      const [d, e, l, h, lt, p] = await Promise.all([
        fetch('/api/erp/hrms/departments').then((r) => r.json()),
        fetch('/api/erp/hrms/employees').then((r) => r.json()),
        fetch('/api/erp/hrms/leaves').then((r) => r.json()),
        fetch('/api/erp/hrms/holidays').then((r) => r.json()),
        fetch('/api/erp/hrms/leave-types').then((r) => r.json()),
        fetch('/api/erp/hrms/performance').then((r) => r.json()),
      ]);
      setDepartments(d.items ?? []);
      setEmployees(e.items ?? []);
      setLeaves(l.items ?? []);
      setHolidays(h.items ?? []);
      setLeaveTypes(lt.items ?? []);
      setPerformance(p.items ?? []);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadAll();
  }, []);

  async function handleAddDepartment(e: React.FormEvent) {
    e.preventDefault();
    const res = await fetch('/api/erp/hrms/departments', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: deptCode, name: deptName }),
    });
    if (res.ok) {
      setDeptCode('');
      setDeptName('');
      setMsg('Department created');
      await loadAll();
    }
  }

  async function handleAddEmployee(e: React.FormEvent) {
    e.preventDefault();
    const res = await fetch('/api/erp/hrms/employees', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ employeeCode: empCode, fullName, workEmail, designation, departmentId: deptId || null }),
    });
    if (res.ok) {
      setEmpCode('');
      setFullName('');
      setWorkEmail('');
      setDesignation('');
      setMsg('Employee onboarded');
      await loadAll();
    }
  }

  async function handleMarkAttendance(e: React.FormEvent) {
    e.preventDefault();
    if (!attEmpId) return;
    const res = await fetch('/api/erp/hrms/attendance', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ employeeId: attEmpId, workDate: attDate, status: attStatus }),
    });
    if (res.ok) setMsg('Attendance recorded');
  }

  async function handleReviewLeave(id: string, status: 'approved' | 'rejected') {
    const res = await fetch(`/api/erp/hrms/leaves/${id}/review`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status }),
    });
    if (res.ok) {
      setMsg(`Leave ${status}`);
      await loadAll();
    }
  }

  return (
    <div className="erp-page">
      <div className="erp-head">
        <div>
          <h1 className="erp-title">HRMS &amp; Workforce</h1>
          <p className="erp-sub">
            Employee master, departments, attendance, leaves, holidays &amp; operational performance.
          </p>
        </div>
        {msg && <span className="erp-badge erp-badge-green">{msg}</span>}
      </div>

      <div className="erp-tabs">
        {(['employees', 'attendance', 'leaves', 'holidays', 'performance'] as const).map((t) => (
          <button key={t} onClick={() => setTab(t)} className={`erp-tab ${tab === t ? 'active' : ''}`}>
            {t}
          </button>
        ))}
      </div>

      {loading ? (
        <div className="erp-sub">Loading HRMS data...</div>
      ) : (
        <>
          {tab === 'employees' && (
            <div className="erp-grid-2">
              <div className="erp-card">
                <div className="erp-card-head">Employees ({employees.length})</div>
                <div className="erp-table-wrap">
                  <table className="erp-table">
                    <thead>
                      <tr>
                        <th>Code</th>
                        <th>Name</th>
                        <th>Designation</th>
                        <th>Department</th>
                        <th>Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {employees.length === 0 ? (
                        <tr>
                          <td colSpan={5} style={{ textAlign: 'center', color: 'var(--neutral-700)', padding: '24px' }}>
                            No employees onboarded yet.
                          </td>
                        </tr>
                      ) : (
                        employees.map((emp) => (
                          <tr key={emp.id}>
                            <td className="erp-mono">{emp.employeeCode}</td>
                            <td>
                              <strong>{emp.fullName}</strong>
                              <div className="erp-sub">{emp.workEmail}</div>
                            </td>
                            <td>{emp.designation || '—'}</td>
                            <td>{emp.departmentName || '—'}</td>
                            <td>
                              <span className="erp-badge erp-badge-gray">{emp.employmentStatus}</span>
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
                <form onSubmit={handleAddEmployee} className="erp-card">
                  <div className="erp-card-head">Onboard Employee</div>
                  <div className="erp-card-body erp-form">
                    <input required placeholder="Employee Code (e.g. EMP-001)" value={empCode} onChange={(e) => setEmpCode(e.target.value)} className="erp-input" />
                    <input required placeholder="Full Name" value={fullName} onChange={(e) => setFullName(e.target.value)} className="erp-input" />
                    <input type="email" placeholder="Work Email" value={workEmail} onChange={(e) => setWorkEmail(e.target.value)} className="erp-input" />
                    <input placeholder="Designation (e.g. Site Engineer)" value={designation} onChange={(e) => setDesignation(e.target.value)} className="erp-input" />
                    <select value={deptId} onChange={(e) => setDeptId(e.target.value)} className="erp-select">
                      <option value="">Select Department</option>
                      {departments.map((d) => (
                        <option key={d.id} value={d.id}>
                          {d.name}
                        </option>
                      ))}
                    </select>
                    <button type="submit" className="erp-btn erp-btn-primary">
                      Add Employee
                    </button>
                  </div>
                </form>

                <form onSubmit={handleAddDepartment} className="erp-card">
                  <div className="erp-card-head">Create Department</div>
                  <div className="erp-card-body erp-form">
                    <input required placeholder="Code (e.g. MEP)" value={deptCode} onChange={(e) => setDeptCode(e.target.value)} className="erp-input" />
                    <input required placeholder="Department Name" value={deptName} onChange={(e) => setDeptName(e.target.value)} className="erp-input" />
                    <button type="submit" className="erp-btn">
                      Add Department
                    </button>
                  </div>
                </form>
              </div>
            </div>
          )}

          {tab === 'attendance' && (
            <form onSubmit={handleMarkAttendance} className="erp-card" style={{ maxWidth: '480px' }}>
              <div className="erp-card-head">Mark Daily Attendance</div>
              <div className="erp-card-body erp-form">
                <select required value={attEmpId} onChange={(e) => setAttEmpId(e.target.value)} className="erp-select">
                  <option value="">Select Employee</option>
                  {employees.map((e) => (
                    <option key={e.id} value={e.id}>
                      {e.employeeCode} — {e.fullName}
                    </option>
                  ))}
                </select>
                <input type="date" value={attDate} onChange={(e) => setAttDate(e.target.value)} className="erp-input" />
                <select value={attStatus} onChange={(e) => setAttStatus(e.target.value as typeof attStatus)} className="erp-select">
                  <option value="present">Present</option>
                  <option value="half_day">Half Day</option>
                  <option value="absent">Absent</option>
                  <option value="on_leave">On Leave</option>
                </select>
                <button type="submit" className="erp-btn erp-btn-primary">
                  Save Attendance
                </button>
              </div>
            </form>
          )}

          {tab === 'leaves' && (
            <div className="erp-card">
              <div className="erp-card-head">Leave Requests (Types configured: {leaveTypes.length})</div>
              <div className="erp-table-wrap">
                <table className="erp-table">
                  <thead>
                    <tr>
                      <th>Employee</th>
                      <th>Type</th>
                      <th>Dates</th>
                      <th>Days</th>
                      <th>Status</th>
                      <th>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {leaves.length === 0 ? (
                      <tr>
                        <td colSpan={6} style={{ textAlign: 'center', color: 'var(--neutral-700)', padding: '24px' }}>
                          No leave requests recorded.
                        </td>
                      </tr>
                    ) : (
                      leaves.map((l) => (
                        <tr key={l.id}>
                          <td><strong>{l.employeeName}</strong></td>
                          <td>{l.leaveTypeName}</td>
                          <td className="erp-mono">{l.startDate} → {l.endDate}</td>
                          <td>{l.daysCount}</td>
                          <td><span className="erp-badge erp-badge-gray">{l.status}</span></td>
                          <td>
                            {l.status === 'pending' && (
                              <div className="erp-actions">
                                <button onClick={() => handleReviewLeave(l.id, 'approved')} className="erp-btn erp-btn-sm erp-btn-success">
                                  Approve
                                </button>
                                <button onClick={() => handleReviewLeave(l.id, 'rejected')} className="erp-btn erp-btn-sm erp-btn-danger">
                                  Reject
                                </button>
                              </div>
                            )}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {tab === 'holidays' && (
            <div className="erp-card">
              <div className="erp-card-head">Holiday Calendar</div>
              <div className="erp-card-body">
                {holidays.length === 0 ? (
                  <div className="erp-sub">No holidays configured yet.</div>
                ) : (
                  <div className="erp-table-wrap">
                  <table className="erp-table">
                    <tbody>
                      {holidays.map((h) => (
                        <tr key={h.id}>
                          <td><strong>{h.name}</strong></td>
                          <td className="erp-mono" style={{ textAlign: 'right' }}>{h.holidayDate}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  </div>
                )}
              </div>
            </div>
          )}

          {tab === 'performance' && (
            <div className="erp-card">
              <div className="erp-card-head">Operational Performance Summary</div>
              <div className="erp-table-wrap">
                <table className="erp-table">
                  <thead>
                    <tr>
                      <th>Employee</th>
                      <th>Assigned</th>
                      <th>Completed</th>
                      <th>Delayed</th>
                      <th>Avg Progress</th>
                    </tr>
                  </thead>
                  <tbody>
                    {performance.map((p) => (
                      <tr key={p.employeeId}>
                        <td>
                          <strong>{p.fullName}</strong> <span className="erp-mono">({p.employeeCode})</span>
                        </td>
                        <td>{p.totalAssigned}</td>
                        <td style={{ color: '#166534' }}>{p.completedCount}</td>
                        <td style={{ color: '#b91c1c' }}>{p.delayedCount}</td>
                        <td>{p.avgProgressPct ?? 0}%</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
