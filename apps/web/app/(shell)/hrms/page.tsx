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
  phone: string;
  designation: string;
  departmentId: string | null;
  departmentName: string | null;
  employmentStatus: string;
  dateOfJoining: string | null;
}

interface LeaveReq {
  id: string;
  employeeName: string;
  leaveTypeName: string;
  startDate: string;
  endDate: string;
  daysCount: string;
  status: string;
  reason: string;
}

interface PerfRow {
  employeeId: string;
  employeeCode: string;
  fullName: string;
  designation: string;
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

  // New employee form
  const [empCode, setEmpCode] = useState('');
  const [fullName, setFullName] = useState('');
  const [workEmail, setWorkEmail] = useState('');
  const [designation, setDesignation] = useState('');
  const [deptId, setDeptId] = useState('');

  // New department
  const [deptCode, setDeptCode] = useState('');
  const [deptName, setDeptName] = useState('');

  // Attendance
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
      body: JSON.stringify({
        employeeCode: empCode,
        fullName,
        workEmail,
        designation,
        departmentId: deptId || null,
      }),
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
    if (res.ok) {
      setMsg('Attendance recorded');
    }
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
    <div className="space-y-6 p-6">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-stone-200 pb-4">
        <div>
          <h1 className="text-2xl font-semibold text-stone-900">HRMS &amp; Workforce</h1>
          <p className="text-sm text-stone-600">
            Employee master, departments, attendance, leaves, holidays &amp; operational performance.
          </p>
        </div>
        {msg && <span className="rounded bg-emerald-50 px-3 py-1 text-xs font-medium text-emerald-800">{msg}</span>}
      </div>

      <div className="flex flex-wrap gap-2">
        {(['employees', 'attendance', 'leaves', 'holidays', 'performance'] as const).map((t) => (
          <button
            key={t}
            onClick={() => setTab(t)}
            className={`rounded-md px-3 py-1.5 text-sm font-medium capitalize ${
              tab === t ? 'bg-stone-900 text-white' : 'bg-stone-100 text-stone-700 hover:bg-stone-200'
            }`}
          >
            {t}
          </button>
        ))}
      </div>

      {loading ? (
        <div className="text-sm text-stone-500">Loading HRMS data...</div>
      ) : (
        <>
          {tab === 'employees' && (
            <div className="grid gap-6 lg:grid-cols-3">
              <div className="space-y-6 lg:col-span-2">
                <div className="overflow-x-auto rounded-lg border border-stone-200 bg-white">
                  <table className="w-full text-left text-sm">
                    <thead className="bg-stone-50 text-xs uppercase text-stone-500">
                      <tr>
                        <th className="px-4 py-3">Code</th>
                        <th className="px-4 py-3">Name</th>
                        <th className="px-4 py-3">Designation</th>
                        <th className="px-4 py-3">Department</th>
                        <th className="px-4 py-3">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-stone-100">
                      {employees.length === 0 ? (
                        <tr>
                          <td colSpan={5} className="px-4 py-6 text-center text-stone-500">
                            No employees onboarded yet.
                          </td>
                        </tr>
                      ) : (
                        employees.map((emp) => (
                          <tr key={emp.id}>
                            <td className="px-4 py-3 font-mono text-xs">{emp.employeeCode}</td>
                            <td className="px-4 py-3 font-medium text-stone-900">
                              {emp.fullName}
                              <div className="text-xs font-normal text-stone-500">{emp.workEmail}</div>
                            </td>
                            <td className="px-4 py-3 text-stone-700">{emp.designation || '—'}</td>
                            <td className="px-4 py-3 text-stone-700">{emp.departmentName || '—'}</td>
                            <td className="px-4 py-3">
                              <span className="rounded bg-stone-100 px-2 py-0.5 text-xs capitalize text-stone-800">
                                {emp.employmentStatus}
                              </span>
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              <div className="space-y-6">
                <form onSubmit={handleAddEmployee} className="space-y-3 rounded-lg border border-stone-200 bg-white p-4">
                  <h2 className="text-sm font-semibold text-stone-900">Onboard Employee</h2>
                  <input
                    required
                    placeholder="Employee Code (e.g. EMP-001)"
                    value={empCode}
                    onChange={(e) => setEmpCode(e.target.value)}
                    className="w-full rounded border border-stone-300 px-3 py-1.5 text-sm"
                  />
                  <input
                    required
                    placeholder="Full Name"
                    value={fullName}
                    onChange={(e) => setFullName(e.target.value)}
                    className="w-full rounded border border-stone-300 px-3 py-1.5 text-sm"
                  />
                  <input
                    type="email"
                    placeholder="Work Email"
                    value={workEmail}
                    onChange={(e) => setWorkEmail(e.target.value)}
                    className="w-full rounded border border-stone-300 px-3 py-1.5 text-sm"
                  />
                  <input
                    placeholder="Designation (e.g. Site Engineer)"
                    value={designation}
                    onChange={(e) => setDesignation(e.target.value)}
                    className="w-full rounded border border-stone-300 px-3 py-1.5 text-sm"
                  />
                  <select
                    value={deptId}
                    onChange={(e) => setDeptId(e.target.value)}
                    className="w-full rounded border border-stone-300 px-3 py-1.5 text-sm"
                  >
                    <option value="">Select Department</option>
                    {departments.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.name}
                      </option>
                    ))}
                  </select>
                  <button type="submit" className="w-full rounded bg-stone-900 px-3 py-2 text-sm font-medium text-white">
                    Add Employee
                  </button>
                </form>

                <form onSubmit={handleAddDepartment} className="space-y-3 rounded-lg border border-stone-200 bg-white p-4">
                  <h2 className="text-sm font-semibold text-stone-900">Create Department</h2>
                  <input
                    required
                    placeholder="Code (e.g. MEP)"
                    value={deptCode}
                    onChange={(e) => setDeptCode(e.target.value)}
                    className="w-full rounded border border-stone-300 px-3 py-1.5 text-sm"
                  />
                  <input
                    required
                    placeholder="Department Name"
                    value={deptName}
                    onChange={(e) => setDeptName(e.target.value)}
                    className="w-full rounded border border-stone-300 px-3 py-1.5 text-sm"
                  />
                  <button type="submit" className="w-full rounded border border-stone-300 px-3 py-1.5 text-sm font-medium text-stone-800">
                    Add Department
                  </button>
                </form>
              </div>
            </div>
          )}

          {tab === 'attendance' && (
            <form onSubmit={handleMarkAttendance} className="max-w-lg space-y-3 rounded-lg border border-stone-200 bg-white p-4">
              <h2 className="text-sm font-semibold text-stone-900">Mark Daily Attendance</h2>
              <select
                required
                value={attEmpId}
                onChange={(e) => setAttEmpId(e.target.value)}
                className="w-full rounded border border-stone-300 px-3 py-1.5 text-sm"
              >
                <option value="">Select Employee</option>
                {employees.map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.employeeCode} — {e.fullName}
                  </option>
                ))}
              </select>
              <input
                type="date"
                value={attDate}
                onChange={(e) => setAttDate(e.target.value)}
                className="w-full rounded border border-stone-300 px-3 py-1.5 text-sm"
              />
              <select
                value={attStatus}
                onChange={(e) => setAttStatus(e.target.value as typeof attStatus)}
                className="w-full rounded border border-stone-300 px-3 py-1.5 text-sm"
              >
                <option value="present">Present</option>
                <option value="half_day">Half Day</option>
                <option value="absent">Absent</option>
                <option value="on_leave">On Leave</option>
              </select>
              <button type="submit" className="rounded bg-stone-900 px-4 py-2 text-sm font-medium text-white">
                Save Attendance
              </button>
            </form>
          )}

          {tab === 'leaves' && (
            <div className="space-y-4">
              <div className="text-xs text-stone-500">Configured Leave Types: {leaveTypes.length}</div>
              <div className="overflow-x-auto rounded-lg border border-stone-200 bg-white">
                <table className="w-full text-left text-sm">
                  <thead className="bg-stone-50 text-xs uppercase text-stone-500">
                    <tr>
                      <th className="px-4 py-3">Employee</th>
                      <th className="px-4 py-3">Type</th>
                      <th className="px-4 py-3">Dates</th>
                      <th className="px-4 py-3">Days</th>
                      <th className="px-4 py-3">Status</th>
                      <th className="px-4 py-3">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-stone-100">
                    {leaves.length === 0 ? (
                      <tr>
                        <td colSpan={6} className="px-4 py-6 text-center text-stone-500">
                          No leave requests recorded.
                        </td>
                      </tr>
                    ) : (
                      leaves.map((l) => (
                        <tr key={l.id}>
                          <td className="px-4 py-3 font-medium">{l.employeeName}</td>
                          <td className="px-4 py-3">{l.leaveTypeName}</td>
                          <td className="px-4 py-3 text-xs">
                            {l.startDate} → {l.endDate}
                          </td>
                          <td className="px-4 py-3">{l.daysCount}</td>
                          <td className="px-4 py-3 capitalize">{l.status}</td>
                          <td className="px-4 py-3 space-x-2">
                            {l.status === 'pending' && (
                              <>
                                <button
                                  onClick={() => handleReviewLeave(l.id, 'approved')}
                                  className="rounded bg-emerald-700 px-2 py-1 text-xs text-white"
                                >
                                  Approve
                                </button>
                                <button
                                  onClick={() => handleReviewLeave(l.id, 'rejected')}
                                  className="rounded bg-rose-700 px-2 py-1 text-xs text-white"
                                >
                                  Reject
                                </button>
                              </>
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
            <div className="rounded-lg border border-stone-200 bg-white p-4">
              <h2 className="mb-3 text-sm font-semibold">Holiday Calendar</h2>
              {holidays.length === 0 ? (
                <p className="text-sm text-stone-500">No holidays configured yet.</p>
              ) : (
                <ul className="divide-y divide-stone-100 text-sm">
                  {holidays.map((h) => (
                    <li key={h.id} className="flex justify-between py-2">
                      <span className="font-medium">{h.name}</span>
                      <span className="font-mono text-xs text-stone-500">{h.holidayDate}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {tab === 'performance' && (
            <div className="overflow-x-auto rounded-lg border border-stone-200 bg-white">
              <table className="w-full text-left text-sm">
                <thead className="bg-stone-50 text-xs uppercase text-stone-500">
                  <tr>
                    <th className="px-4 py-3">Employee</th>
                    <th className="px-4 py-3">Assigned Activities</th>
                    <th className="px-4 py-3">Completed</th>
                    <th className="px-4 py-3">Delayed</th>
                    <th className="px-4 py-3">Avg Progress</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100">
                  {performance.map((p) => (
                    <tr key={p.employeeId}>
                      <td className="px-4 py-3 font-medium">
                        {p.fullName} <span className="text-xs text-stone-500">({p.employeeCode})</span>
                      </td>
                      <td className="px-4 py-3">{p.totalAssigned}</td>
                      <td className="px-4 py-3 text-emerald-700">{p.completedCount}</td>
                      <td className="px-4 py-3 text-rose-700">{p.delayedCount}</td>
                      <td className="px-4 py-3">{p.avgProgressPct ?? 0}%</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
}
