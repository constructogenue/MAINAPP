'use client';

import { useState } from 'react';
import {
  hrmsFetch,
  type AttendanceRow,
  type CompOffReq,
  type Employee,
  type HolidayItem,
  type LeaveBalance,
  type LeaveReq,
  type LeaveType,
  type MonthlyAttendanceData,
  type ShiftItem,
} from '../types';

export function AttendanceSection({
  employees,
  attendance,
  monthly,
  periodYm,
  onPeriodYmChange,
  onRefresh,
  onMessage,
}: {
  employees: Employee[];
  attendance: AttendanceRow[];
  monthly: MonthlyAttendanceData | null;
  periodYm: string;
  onPeriodYmChange: (ym: string) => void;
  onRefresh: () => Promise<void>;
  onMessage: (m: string) => void;
}) {
  const [employeeId, setEmployeeId] = useState(employees[0]?.id ?? '');
  const [workDate, setWorkDate] = useState(new Date().toISOString().slice(0, 10));
  const [status, setStatus] = useState('present');
  const [remarks, setRemarks] = useState('');

  async function mark(ev: React.FormEvent) {
    ev.preventDefault();
    try {
      await hrmsFetch('/attendance', {
        method: 'POST',
        body: JSON.stringify({ employeeId: employeeId || employees[0]?.id, workDate, status, remarks }),
      });
      setRemarks('');
      onMessage('Attendance recorded');
      await onRefresh();
    } catch (err) {
      onMessage((err as Error).message);
    }
  }

  async function lockMonth() {
    if (!window.confirm(`Lock attendance register for ${periodYm} for payroll processing?`)) return;
    try {
      await hrmsFetch('/attendance/monthly/lock', { method: 'POST', body: JSON.stringify({ periodYm }) });
      onMessage(`Attendance locked for ${periodYm}`);
      await onRefresh();
    } catch (err) {
      onMessage((err as Error).message);
    }
  }

  return (
    <div className="hrms-stack">
      <section className="card hrms-card">
        <h3>Daily Attendance Log</h3>
        <form className="hrms-inline-form" onSubmit={mark}>
          <select className="erp-select" value={employeeId || employees[0]?.id || ''} onChange={(e) => setEmployeeId(e.target.value)}>
            {employees.map((e) => <option key={e.id} value={e.id}>{e.fullName} ({e.employeeCode})</option>)}
          </select>
          <input type="date" className="erp-input" value={workDate} onChange={(e) => setWorkDate(e.target.value)} />
          <select className="erp-select" value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="present">Present</option>
            <option value="half_day">Half Day</option>
            <option value="absent">Absent</option>
            <option value="on_leave">On Leave</option>
            <option value="holiday">Holiday</option>
            <option value="week_off">Week Off</option>
          </select>
          <input className="erp-input" placeholder="Remarks" value={remarks} onChange={(e) => setRemarks(e.target.value)} />
          <button type="submit" className="erp-btn">Save Attendance</button>
        </form>

        <div className="erp-table-wrap">
          <table className="erp-table">
            <thead>
              <tr><th>Date</th><th>Code</th><th>Employee</th><th>Status</th><th>Remarks</th></tr>
            </thead>
            <tbody>
              {attendance.length === 0 ? (
                <tr><td colSpan={5} className="erp-empty">No attendance logs yet.</td></tr>
              ) : (
                attendance.slice(0, 40).map((a) => (
                  <tr key={a.id}>
                    <td>{a.workDate}</td>
                    <td className="erp-mono">{a.employeeCode}</td>
                    <td>{a.employeeName}</td>
                    <td><span className={`erp-badge erp-badge-${a.status === 'present' ? 'ok' : a.status === 'absent' ? 'danger' : 'warn'}`}>{a.status}</span></td>
                    <td>{a.remarks || '—'}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="card hrms-card">
        <div className="hrms-section-head">
          <div>
            <h3>Monthly Attendance Register ({periodYm})</h3>
            <p className="erp-muted">
              {monthly?.locked ? `Locked at ${monthly.lock?.lockedAt?.slice(0, 10)}` : 'Open for edits before payroll run'}
            </p>
          </div>
          <div className="hrms-inline-actions">
            <input type="month" className="erp-input" value={periodYm} onChange={(e) => onPeriodYmChange(e.target.value)} />
            <button type="button" className="erp-btn" onClick={lockMonth}>
              {monthly?.locked ? 'Re-lock Month' : 'Lock Month'}
            </button>
          </div>
        </div>
        <div className="erp-table-wrap">
          <table className="erp-table">
            <thead>
              <tr><th>Code</th><th>Employee</th><th>Department</th><th>Present</th><th>Half Day</th><th>Absent</th><th>Leave</th><th>Holiday/Off</th></tr>
            </thead>
            <tbody>
              {(monthly?.rows ?? []).map((r) => (
                <tr key={r.employeeId}>
                  <td className="erp-mono">{r.employeeCode}</td>
                  <td>{r.fullName}</td>
                  <td>{r.departmentName || '—'}</td>
                  <td>{r.presentDays}</td>
                  <td>{r.halfDays}</td>
                  <td>{r.absentDays}</td>
                  <td>{r.leaveDays}</td>
                  <td>{r.holidayWeekOffDays}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

export function ShiftsAndHolidaysSection({
  shifts,
  holidays,
  onRefresh,
  onMessage,
}: {
  shifts: ShiftItem[];
  holidays: HolidayItem[];
  onRefresh: () => Promise<void>;
  onMessage: (m: string) => void;
}) {
  const [shiftName, setShiftName] = useState('');
  const [startTime, setStartTime] = useState('09:30');
  const [endTime, setEndTime] = useState('18:30');
  const [graceMinutes, setGraceMinutes] = useState(15);

  const [holidayDate, setHolidayDate] = useState('');
  const [holidayName, setHolidayName] = useState('');
  const [isOptional, setIsOptional] = useState(false);

  async function addShift(ev: React.FormEvent) {
    ev.preventDefault();
    try {
      await hrmsFetch('/shifts', { method: 'POST', body: JSON.stringify({ name: shiftName, startTime, endTime, graceMinutes }) });
      setShiftName('');
      onMessage('Shift created');
      await onRefresh();
    } catch (err) {
      onMessage((err as Error).message);
    }
  }

  async function addHoliday(ev: React.FormEvent) {
    ev.preventDefault();
    try {
      await hrmsFetch('/holidays', { method: 'POST', body: JSON.stringify({ holidayDate, name: holidayName, isOptional }) });
      setHolidayDate('');
      setHolidayName('');
      onMessage('Holiday added');
      await onRefresh();
    } catch (err) {
      onMessage((err as Error).message);
    }
  }

  return (
    <div className="hrms-stack">
      <section className="card hrms-card">
        <h3>Shift Master</h3>
        <form className="hrms-inline-form" onSubmit={addShift}>
          <input required className="erp-input" placeholder="Shift name (e.g. General Site)" value={shiftName} onChange={(e) => setShiftName(e.target.value)} />
          <input type="time" className="erp-input" value={startTime} onChange={(e) => setStartTime(e.target.value)} />
          <input type="time" className="erp-input" value={endTime} onChange={(e) => setEndTime(e.target.value)} />
          <input type="number" className="erp-input" placeholder="Grace mins" value={graceMinutes} onChange={(e) => setGraceMinutes(Number(e.target.value))} />
          <button type="submit" className="erp-btn">Add Shift</button>
        </form>
        <div className="erp-table-wrap">
          <table className="erp-table">
            <thead><tr><th>Name</th><th>Timings</th><th>Grace</th><th>Weekly Off</th><th>Actions</th></tr></thead>
            <tbody>
              {shifts.length === 0 ? (
                <tr><td colSpan={5} className="erp-empty">No shifts configured.</td></tr>
              ) : (
                shifts.map((s) => (
                  <tr key={s.id}>
                    <td><strong>{s.name}</strong></td>
                    <td>{s.startTime} – {s.endTime}</td>
                    <td>{s.graceMinutes} mins</td>
                    <td>{(s.weeklyOffDays ?? []).join(', ')}</td>
                    <td>
                      <button type="button" className="erp-btn-danger" onClick={async () => { await hrmsFetch(`/shifts/${s.id}`, { method: 'DELETE' }); await onRefresh(); }}>Delete</button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="card hrms-card">
        <h3>Holiday Calendar</h3>
        <form className="hrms-inline-form" onSubmit={addHoliday}>
          <input required type="date" className="erp-input" value={holidayDate} onChange={(e) => setHolidayDate(e.target.value)} />
          <input required className="erp-input" placeholder="Holiday name" value={holidayName} onChange={(e) => setHolidayName(e.target.value)} />
          <label className="hrms-check">
            <input type="checkbox" checked={isOptional} onChange={(e) => setIsOptional(e.target.checked)} /> Optional
          </label>
          <button type="submit" className="erp-btn">Add Holiday</button>
        </form>
        <div className="erp-table-wrap">
          <table className="erp-table">
            <thead><tr><th>Date</th><th>Holiday</th><th>Type</th><th>Actions</th></tr></thead>
            <tbody>
              {holidays.length === 0 ? (
                <tr><td colSpan={4} className="erp-empty">No holidays added.</td></tr>
              ) : (
                holidays.map((h) => (
                  <tr key={h.id}>
                    <td>{h.holidayDate}</td>
                    <td>{h.name}</td>
                    <td><span className="erp-badge">{h.isOptional ? 'Optional' : 'Mandatory'}</span></td>
                    <td>
                      <button type="button" className="erp-btn-danger" onClick={async () => { await hrmsFetch(`/holidays/${h.id}`, { method: 'DELETE' }); await onRefresh(); }}>Delete</button>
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

export function LeavesAndCompOffSection({
  employees,
  leaveTypes,
  leaveBalances,
  leaves,
  compOffs,
  onRefresh,
  onMessage,
}: {
  employees: Employee[];
  leaveTypes: LeaveType[];
  leaveBalances: LeaveBalance[];
  leaves: LeaveReq[];
  compOffs: CompOffReq[];
  onRefresh: () => Promise<void>;
  onMessage: (m: string) => void;
}) {
  const [empId, setEmpId] = useState(employees[0]?.id ?? '');
  const [ltId, setLtId] = useState(leaveTypes[0]?.id ?? '');
  const [startDate, setStartDate] = useState(new Date().toISOString().slice(0, 10));
  const [endDate, setEndDate] = useState(new Date().toISOString().slice(0, 10));
  const [daysCount, setDaysCount] = useState(1);
  const [reason, setReason] = useState('');

  const [ltCode, setLtCode] = useState('');
  const [ltName, setLtName] = useState('');
  const [ltQuota, setLtQuota] = useState(12);

  const [coEmpId, setCoEmpId] = useState(employees[0]?.id ?? '');
  const [coDate, setCoDate] = useState(new Date().toISOString().slice(0, 10));
  const [coDays, setCoDays] = useState(1);
  const [coReason, setCoReason] = useState('');

  async function applyLeave(ev: React.FormEvent) {
    ev.preventDefault();
    try {
      await hrmsFetch('/leaves', {
        method: 'POST',
        body: JSON.stringify({
          employeeId: empId || employees[0]?.id,
          leaveTypeId: ltId || leaveTypes[0]?.id,
          startDate,
          endDate,
          daysCount,
          reason,
        }),
      });
      setReason('');
      onMessage('Leave request submitted');
      await onRefresh();
    } catch (err) {
      onMessage((err as Error).message);
    }
  }

  async function reviewLeave(id: string, status: 'approved' | 'rejected' | 'cancelled') {
    await hrmsFetch(`/leaves/${id}/review`, { method: 'POST', body: JSON.stringify({ status }) });
    await onRefresh();
  }

  async function addLeaveType(ev: React.FormEvent) {
    ev.preventDefault();
    try {
      await hrmsFetch('/leave-types', { method: 'POST', body: JSON.stringify({ code: ltCode, name: ltName, annualQuota: ltQuota, isPaid: true }) });
      setLtCode('');
      setLtName('');
      await onRefresh();
    } catch (err) {
      onMessage((err as Error).message);
    }
  }

  async function submitCompOff(ev: React.FormEvent) {
    ev.preventDefault();
    try {
      await hrmsFetch('/comp-off', {
        method: 'POST',
        body: JSON.stringify({ employeeId: coEmpId || employees[0]?.id, workedDate: coDate, daysCount: coDays, reason: coReason }),
      });
      setCoReason('');
      onMessage('Comp-off requested');
      await onRefresh();
    } catch (err) {
      onMessage((err as Error).message);
    }
  }

  return (
    <div className="hrms-stack">
      <section className="card hrms-card">
        <h3>Apply & Review Leaves</h3>
        <form className="hrms-inline-form" onSubmit={applyLeave}>
          <select className="erp-select" value={empId || employees[0]?.id || ''} onChange={(e) => setEmpId(e.target.value)}>
            {employees.map((e) => <option key={e.id} value={e.id}>{e.fullName}</option>)}
          </select>
          <select className="erp-select" value={ltId || leaveTypes[0]?.id || ''} onChange={(e) => setLtId(e.target.value)}>
            {leaveTypes.map((lt) => <option key={lt.id} value={lt.id}>{lt.name} ({lt.code})</option>)}
          </select>
          <input type="date" className="erp-input" value={startDate} onChange={(e) => setStartDate(e.target.value)} />
          <input type="date" className="erp-input" value={endDate} onChange={(e) => setEndDate(e.target.value)} />
          <input type="number" step="0.5" min="0.5" className="erp-input" value={daysCount} onChange={(e) => setDaysCount(Number(e.target.value))} />
          <input className="erp-input" placeholder="Reason" value={reason} onChange={(e) => setReason(e.target.value)} />
          <button type="submit" className="erp-btn">Apply Leave</button>
        </form>

        <div className="erp-table-wrap">
          <table className="erp-table">
            <thead><tr><th>Employee</th><th>Type</th><th>Dates</th><th>Days</th><th>Reason</th><th>Status</th><th>Actions</th></tr></thead>
            <tbody>
              {leaves.length === 0 ? (
                <tr><td colSpan={7} className="erp-empty">No leave requests.</td></tr>
              ) : (
                leaves.map((l) => (
                  <tr key={l.id}>
                    <td>{l.employeeName}</td>
                    <td>{l.leaveTypeName}</td>
                    <td>{l.startDate} → {l.endDate}</td>
                    <td>{l.daysCount}</td>
                    <td>{l.reason || '—'}</td>
                    <td><span className={`erp-badge erp-badge-${l.status === 'approved' ? 'ok' : l.status === 'rejected' ? 'danger' : 'warn'}`}>{l.status}</span></td>
                    <td className="hrms-actions-cell">
                      {l.status === 'pending' && (
                        <>
                          <button type="button" className="erp-btn-secondary" onClick={() => reviewLeave(l.id, 'approved')}>Approve</button>
                          <button type="button" className="erp-btn-danger" onClick={() => reviewLeave(l.id, 'rejected')}>Reject</button>
                        </>
                      )}
                      {l.status !== 'cancelled' && (
                        <button type="button" className="erp-btn-secondary" onClick={() => reviewLeave(l.id, 'cancelled')}>Cancel</button>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="card hrms-card">
        <h3>Compensatory Off Requests</h3>
        <form className="hrms-inline-form" onSubmit={submitCompOff}>
          <select className="erp-select" value={coEmpId || employees[0]?.id || ''} onChange={(e) => setCoEmpId(e.target.value)}>
            {employees.map((e) => <option key={e.id} value={e.id}>{e.fullName}</option>)}
          </select>
          <input type="date" className="erp-input" value={coDate} onChange={(e) => setCoDate(e.target.value)} />
          <input type="number" step="0.5" min="0.5" className="erp-input" value={coDays} onChange={(e) => setCoDays(Number(e.target.value))} />
          <input className="erp-input" placeholder="Worked holiday/weekend reason" value={coReason} onChange={(e) => setCoReason(e.target.value)} />
          <button type="submit" className="erp-btn">Request Comp-Off</button>
        </form>
        <div className="erp-table-wrap">
          <table className="erp-table">
            <thead><tr><th>Employee</th><th>Worked Date</th><th>Days</th><th>Reason</th><th>Status</th><th>Actions</th></tr></thead>
            <tbody>
              {compOffs.length === 0 ? (
                <tr><td colSpan={6} className="erp-empty">No comp-off requests.</td></tr>
              ) : (
                compOffs.map((c) => (
                  <tr key={c.id}>
                    <td>{c.employeeName}</td>
                    <td>{c.workedDate}</td>
                    <td>{c.daysCount}</td>
                    <td>{c.reason || '—'}</td>
                    <td><span className={`erp-badge erp-badge-${c.status === 'approved' ? 'ok' : c.status === 'rejected' ? 'danger' : 'warn'}`}>{c.status}</span></td>
                    <td className="hrms-actions-cell">
                      {c.status === 'pending' && (
                        <>
                          <button type="button" className="erp-btn-secondary" onClick={async () => { await hrmsFetch(`/comp-off/${c.id}/review`, { method: 'POST', body: JSON.stringify({ status: 'approved' }) }); await onRefresh(); }}>Approve</button>
                          <button type="button" className="erp-btn-danger" onClick={async () => { await hrmsFetch(`/comp-off/${c.id}/review`, { method: 'POST', body: JSON.stringify({ status: 'rejected' }) }); await onRefresh(); }}>Reject</button>
                        </>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="card hrms-card">
        <h3>Leave Types & Employee Balances</h3>
        <form className="hrms-inline-form" onSubmit={addLeaveType}>
          <input required className="erp-input" placeholder="Code (CL/SL/EL)" value={ltCode} onChange={(e) => setLtCode(e.target.value)} />
          <input required className="erp-input" placeholder="Leave Type Name" value={ltName} onChange={(e) => setLtName(e.target.value)} />
          <input type="number" className="erp-input" placeholder="Annual Quota" value={ltQuota} onChange={(e) => setLtQuota(Number(e.target.value))} />
          <button type="submit" className="erp-btn">Add Leave Type</button>
        </form>
        <div className="erp-table-wrap">
          <table className="erp-table">
            <thead><tr><th>Code</th><th>Employee</th><th>Leave Type</th><th>Annual Quota</th><th>Used</th><th>Remaining</th></tr></thead>
            <tbody>
              {leaveBalances.slice(0, 30).map((b) => (
                <tr key={`${b.employeeId}-${b.leaveTypeId}`}>
                  <td className="erp-mono">{b.employeeCode}</td>
                  <td>{b.fullName}</td>
                  <td>{b.leaveTypeName} ({b.leaveTypeCode})</td>
                  <td>{b.annualQuota}</td>
                  <td>{b.usedDays}</td>
                  <td><strong>{b.remainingDays}</strong></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
