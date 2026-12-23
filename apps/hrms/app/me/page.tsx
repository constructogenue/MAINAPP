'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { hrmsFetch } from '../admin/types';

type EssTab = 'attendance' | 'expenses' | 'documents' | 'salary' | 'notices';

interface SelfEmployee {
  id: string;
  employeeCode: string;
  fullName: string;
  workEmail: string;
  designation: string;
  departmentName: string;
  shiftName: string;
  shiftStartTime: string;
  shiftEndTime: string;
  dateOfJoining: string | null;
  pan: string;
  uan: string;
  bankName: string;
  bankAccountMasked: string;
  ifscCode: string;
}

interface AttLog {
  id: string;
  workDate: string;
  status: string;
  checkInAt: string | null;
  checkOutAt: string | null;
  workMinutes: number;
  checkInLocation: string;
  checkOutLocation: string;
  remarks: string;
}

interface RegReq {
  id: string;
  workDate: string;
  requestedStatus: string;
  requestedCheckIn: string | null;
  requestedCheckOut: string | null;
  reason: string;
  status: string;
  reviewNote: string;
}

interface ExpenseRow {
  id: string;
  claimDate: string;
  category: string;
  amountPaise: string;
  description: string;
  receiptUrl: string;
  status: string;
}

interface DocRow {
  id: string;
  docType: string;
  title: string;
  fileUrl: string;
  verified: boolean;
  uploadedAt: string;
}

interface SalaryRow {
  effectiveFrom: string;
  basicPaise: string;
  hraPaise: string;
  allowancesPaise: string;
  specialAllowancePaise: string;
  conveyancePaise: string;
  medicalPaise: string;
  pfDeductionPaise: string;
  tdsDeductionPaise: string;
  ptDeductionPaise: string;
  esicDeductionPaise: string;
  employerPfPaise: string;
  ctcMonthlyPaise: string;
  taxRegime: string;
}

interface PayslipRow {
  id: string;
  periodYm: string;
  payableDays: number;
  basicPaise: string;
  hraPaise: string;
  allowancesPaise: string;
  grossPaise: string;
  pfDeductionPaise: string;
  tdsDeductionPaise: string;
  ptDeductionPaise: string;
  otherDeductionsPaise: string;
  adjustmentsPaise: string;
  deductionsPaise: string;
  netPaise: string;
  status: string;
  paidAt: string | null;
}

interface AnnouncementRow {
  id: string;
  title: string;
  category: string;
  priority: string;
  body: string;
  isPinned: boolean;
  createdAt: string;
}

function fmtInr(paiseStr: string | number | null | undefined): string {
  const n = BigInt(String(paiseStr ?? '0').replace(/[^0-9-]/g, '') || '0');
  const neg = n < 0n;
  const abs = neg ? -n : n;
  const rupees = abs / 100n;
  const paise = abs % 100n;
  const rsStr = rupees.toLocaleString('en-IN');
  const psStr = paise.toString().padStart(2, '0');
  return `${neg ? '-' : ''}₹${rsStr}.${psStr}`;
}

function fmtTime(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' });
}

function fmtHrs(minutes: number): string {
  const h = (minutes / 60) | 0;
  const m = minutes % 60;
  return `${h}h ${m}m`;
}

function escHtml(v: string): string {
  return v
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function rupeesToPaise(val: string): string | null {
  const cleaned = val.trim();
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return null;
  const [rs, ps = ''] = cleaned.split('.');
  return String(BigInt(rs ?? '0') * 100n + BigInt(ps.padEnd(2, '0')));
}

export default function MyHrmsPage() {
  const todayIst = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
  const [tab, setTab] = useState<EssTab>('attendance');
  const [periodYm, setPeriodYm] = useState(todayIst.slice(0, 7));
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');

  const [employee, setEmployee] = useState<SelfEmployee | null>(null);
  const [companyName, setCompanyName] = useState('Company');
  const [todayAtt, setTodayAtt] = useState<AttLog | null>(null);
  const [logs, setLogs] = useState<AttLog[]>([]);
  const [regs, setRegs] = useState<RegReq[]>([]);
  const [expenses, setExpenses] = useState<ExpenseRow[]>([]);
  const [docs, setDocs] = useState<DocRow[]>([]);
  const [salary, setSalary] = useState<SalaryRow | null>(null);
  const [payslips, setPayslips] = useState<PayslipRow[]>([]);
  const [announcements, setAnnouncements] = useState<AnnouncementRow[]>([]);

  // Punch state
  const [punching, setPunching] = useState(false);
  const [punchPhoto, setPunchPhoto] = useState<string | null>(null);
  const [punchRemarks, setPunchRemarks] = useState('');

  // Regularization form
  const [regDate, setRegDate] = useState(todayIst);
  const [regStatus, setRegStatus] = useState<'present' | 'half_day' | 'on_leave'>('present');
  const [regIn, setRegIn] = useState('09:30');
  const [regOut, setRegOut] = useState('18:30');
  const [regReason, setRegReason] = useState('');

  // Expense form
  const [expDate, setExpDate] = useState(todayIst);
  const [expCategory, setExpCategory] = useState('Travel');
  const [expAmount, setExpAmount] = useState('');
  const [expDesc, setExpDesc] = useState('');
  const [expReceipt, setExpReceipt] = useState('');

  // Document form
  const [docType, setDocType] = useState('Aadhaar Card');
  const [docTitle, setDocTitle] = useState('');
  const [docUrl, setDocUrl] = useState('');

  const flash = (ok: string, error = '') => {
    setMsg(ok);
    setErr(error);
  };

  const loadBootstrap = useCallback(async () => {
    setLoading(true);
    try {
      const b = await hrmsFetch<{
        employee: SelfEmployee | null;
        today: AttLog | null;
        announcements: AnnouncementRow[];
        settings?: { companyDisplayName?: string } | null;
      }>(`/me/bootstrap?periodYm=${encodeURIComponent(periodYm)}`);
      setEmployee(b.employee);
      setTodayAtt(b.today);
      setAnnouncements(b.announcements ?? []);
      if (b.settings?.companyDisplayName) setCompanyName(b.settings.companyDisplayName);
    } catch (e) {
      flash('', e instanceof Error ? e.message : 'Could not load My HRMS.');
    } finally {
      setLoading(false);
    }
  }, [periodYm]);

  const loadAttendance = useCallback(async () => {
    try {
      const a = await hrmsFetch<{ logs: AttLog[]; regularizations: RegReq[] }>(
        `/me/attendance?periodYm=${encodeURIComponent(periodYm)}`,
      );
      setLogs(a.logs ?? []);
      setRegs(a.regularizations ?? []);
    } catch (e) {
      flash('', e instanceof Error ? e.message : 'Could not load attendance.');
    }
  }, [periodYm]);

  const loadExpenses = useCallback(async () => {
    try {
      const res = await hrmsFetch<{ items: ExpenseRow[] }>('/me/expenses');
      setExpenses(res.items ?? []);
    } catch (e) {
      flash('', e instanceof Error ? e.message : 'Could not load expenses.');
    }
  }, []);

  const loadDocs = useCallback(async () => {
    try {
      const res = await hrmsFetch<{ items: DocRow[] }>('/me/documents');
      setDocs(res.items ?? []);
    } catch (e) {
      flash('', e instanceof Error ? e.message : 'Could not load documents.');
    }
  }, []);

  const loadSalary = useCallback(async () => {
    try {
      const res = await hrmsFetch<{ salary: SalaryRow | null; payslips: PayslipRow[] }>('/me/salary');
      setSalary(res.salary ?? null);
      setPayslips(res.payslips ?? []);
    } catch (e) {
      flash('', e instanceof Error ? e.message : 'Could not load salary details.');
    }
  }, []);

  useEffect(() => {
    void loadBootstrap();
  }, [loadBootstrap]);

  useEffect(() => {
    if (!employee) return;
    if (tab === 'attendance') void loadAttendance();
    if (tab === 'expenses') void loadExpenses();
    if (tab === 'documents') void loadDocs();
    if (tab === 'salary') void loadSalary();
  }, [employee, tab, loadAttendance, loadExpenses, loadDocs, loadSalary]);

  const handlePunch = async (action: 'in' | 'out') => {
    setPunching(true);
    flash('');
    try {
      let lat: number | null = null;
      let lng: number | null = null;
      let accuracyM: number | null = null;
      if (typeof navigator !== 'undefined' && navigator.geolocation) {
        const pos = await new Promise<GeolocationPosition | null>((resolve) => {
          navigator.geolocation.getCurrentPosition(
            (p) => resolve(p),
            () => resolve(null),
            { enableHighAccuracy: true, timeout: 8000 },
          );
        });
        if (pos) {
          lat = pos.coords.latitude;
          lng = pos.coords.longitude;
          accuracyM = pos.coords.accuracy;
        }
      }
      const res = await hrmsFetch<AttLog>('/me/attendance/punch', {
        method: 'POST',
        body: JSON.stringify({
          action,
          lat,
          lng,
          accuracyM,
          photo: punchPhoto,
          remarks: punchRemarks,
        }),
      });
      setTodayAtt(res);
      setPunchPhoto(null);
      setPunchRemarks('');
      flash(action === 'in' ? 'Punched IN successfully.' : 'Punched OUT successfully.');
      await loadAttendance();
    } catch (e) {
      flash('', e instanceof Error ? e.message : 'Punch failed.');
    } finally {
      setPunching(false);
    }
  };

  const handlePhotoPick = (file: File | undefined) => {
    if (!file) return;
    if (file.size > 1_200_000) {
      flash('', 'Selfie image must be under 1.2 MB.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => setPunchPhoto(typeof reader.result === 'string' ? reader.result : null);
    reader.readAsDataURL(file);
  };

  const handleDocFilePick = (file: File | undefined) => {
    if (!file) return;
    if (file.size > 1_500_000) {
      flash('', 'Document file must be under 1.5 MB. For larger files, paste an HTTPS link.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => setDocUrl(typeof reader.result === 'string' ? reader.result : '');
    reader.readAsDataURL(file);
  };

  const handleRegularize = async (e: React.FormEvent) => {
    e.preventDefault();
    flash('');
    try {
      await hrmsFetch('/me/attendance/regularize', {
        method: 'POST',
        body: JSON.stringify({
          workDate: regDate,
          requestedStatus: regStatus,
          requestedCheckIn: regIn || null,
          requestedCheckOut: regOut || null,
          reason: regReason,
        }),
      });
      setRegReason('');
      flash('Regularization request submitted for HR approval.');
      await loadAttendance();
    } catch (ex) {
      flash('', ex instanceof Error ? ex.message : 'Could not submit regularization.');
    }
  };

  const handleExpense = async (e: React.FormEvent) => {
    e.preventDefault();
    flash('');
    const amountPaise = rupeesToPaise(expAmount);
    if (!amountPaise || BigInt(amountPaise) <= 0n) {
      flash('', 'Enter a valid amount in rupees.');
      return;
    }
    try {
      await hrmsFetch('/me/expenses', {
        method: 'POST',
        body: JSON.stringify({
          claimDate: expDate,
          category: expCategory,
          amountPaise,
          description: expDesc,
          receiptUrl: expReceipt,
        }),
      });
      setExpAmount('');
      setExpDesc('');
      setExpReceipt('');
      flash('Expense claim submitted.');
      await loadExpenses();
    } catch (ex) {
      flash('', ex instanceof Error ? ex.message : 'Could not submit expense claim.');
    }
  };

  const handleDocSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    flash('');
    if (!docTitle.trim() || !docUrl.trim()) {
      flash('', 'Enter a document title and upload a file or paste an HTTPS link.');
      return;
    }
    try {
      await hrmsFetch('/me/documents', {
        method: 'POST',
        body: JSON.stringify({ docType, title: docTitle, fileUrl: docUrl }),
      });
      setDocTitle('');
      setDocUrl('');
      flash('Document uploaded for HR verification.');
      await loadDocs();
    } catch (ex) {
      flash('', ex instanceof Error ? ex.message : 'Could not upload document.');
    }
  };

  const downloadPayslip = (slip: PayslipRow) => {
    if (!employee) return;
    const win = window.open('', '_blank', 'width=840,height=960');
    if (!win) {
      flash('', 'Allow pop-ups to download/print your salary slip.');
      return;
    }
    const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<title>Payslip ${escHtml(slip.periodYm)} - ${escHtml(employee.employeeCode)}</title>
<style>
  body { font-family: Arial, sans-serif; color: #111; margin: 32px; }
  h1 { margin: 0 0 4px; font-size: 20px; }
  .sub { color: #555; font-size: 13px; margin-bottom: 20px; }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px 24px; font-size: 13px; margin-bottom: 20px; padding: 12px; border: 1px solid #ddd; }
  table { width: 100%; border-collapse: collapse; margin-top: 12px; font-size: 13px; }
  th, td { border: 1px solid #ddd; padding: 8px 10px; text-align: left; }
  th { background: #f5f5f5; }
  .num { text-align: right; font-variant-numeric: tabular-nums; }
  .net { margin-top: 20px; padding: 12px; background: #f3f7f4; border: 1px solid #b7d7be; font-size: 16px; font-weight: bold; display: flex; justify-content: space-between; }
  @media print { button { display: none; } body { margin: 16px; } }
</style>
</head>
<body>
  <div style="display:flex;justify-content:space-between;align-items:center;">
    <div>
      <h1>${escHtml(companyName)}</h1>
      <div class="sub">Salary Slip for <strong>${escHtml(slip.periodYm)}</strong></div>
    </div>
    <button onclick="window.print()" style="padding:8px 14px;cursor:pointer;">Print / Save PDF</button>
  </div>
  <div class="grid">
    <div><strong>Employee:</strong> ${escHtml(employee.fullName)} (${escHtml(employee.employeeCode)})</div>
    <div><strong>Designation:</strong> ${escHtml(employee.designation || '—')}</div>
    <div><strong>Department:</strong> ${escHtml(employee.departmentName || '—')}</div>
    <div><strong>Payable Days:</strong> ${escHtml(String(slip.payableDays))}</div>
    <div><strong>PAN:</strong> ${escHtml(employee.pan || '—')}</div>
    <div><strong>UAN:</strong> ${escHtml(employee.uan || '—')}</div>
    <div><strong>Bank:</strong> ${escHtml(employee.bankName || '—')} ${escHtml(employee.bankAccountMasked || '')}</div>
    <div><strong>Status:</strong> ${escHtml(slip.status.toUpperCase())}</div>
  </div>
  <table>
    <thead><tr><th>Earnings</th><th class="num">Amount</th><th>Deductions</th><th class="num">Amount</th></tr></thead>
    <tbody>
      <tr><td>Basic</td><td class="num">${escHtml(fmtInr(slip.basicPaise))}</td><td>PF</td><td class="num">${escHtml(fmtInr(slip.pfDeductionPaise))}</td></tr>
      <tr><td>HRA</td><td class="num">${escHtml(fmtInr(slip.hraPaise))}</td><td>TDS</td><td class="num">${escHtml(fmtInr(slip.tdsDeductionPaise))}</td></tr>
      <tr><td>Allowances</td><td class="num">${escHtml(fmtInr(slip.allowancesPaise))}</td><td>Professional Tax</td><td class="num">${escHtml(fmtInr(slip.ptDeductionPaise))}</td></tr>
      <tr><td>Adjustments</td><td class="num">${escHtml(fmtInr(slip.adjustmentsPaise))}</td><td>Other Deductions</td><td class="num">${escHtml(fmtInr(slip.otherDeductionsPaise))}</td></tr>
      <tr><th>Gross Earnings</th><th class="num">${escHtml(fmtInr(slip.grossPaise))}</th><th>Total Deductions</th><th class="num">${escHtml(fmtInr(slip.deductionsPaise))}</th></tr>
    </tbody>
  </table>
  <div class="net"><span>Net Payable</span><span>${escHtml(fmtInr(slip.netPaise))}</span></div>
  <p style="margin-top:24px;font-size:11px;color:#666;">This is a computer-generated salary slip and does not require a physical signature.</p>
</body>
</html>`;
    win.document.open();
    win.document.write(html);
    win.document.close();
    win.focus();
  };

  if (loading) {
    return <div style={{ padding: 24 }}>Loading My HRMS…</div>;
  }

  if (!employee) {
    return (
      <div className="card" style={{ maxWidth: 640, margin: '24px auto', padding: 24 }}>
        <h2 style={{ marginTop: 0 }}>My HRMS</h2>
        <p>Your login is not yet linked to an employee profile. Please ask HR to add your work email in the HRMS Employee Directory.</p>
        <Link href="/notifications" className="btn">View my notifications</Link>
      </div>
    );
  }

  return (
    <div style={{ maxWidth: 1080, margin: '0 auto', padding: '16px 20px', display: 'grid', gap: 16 }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
        <div>
          <h1 style={{ margin: 0, fontSize: 22 }}>My HRMS</h1>
          <p className="muted" style={{ margin: '4px 0 0', fontSize: 13 }}>
            {employee.fullName} · {employee.employeeCode}
            {employee.designation ? ` · ${employee.designation}` : ''}
            {employee.departmentName ? ` · ${employee.departmentName}` : ''}
          </p>
        </div>
        <Link href="/notifications" className="btn">Company Notifications</Link>
      </div>

      {msg ? <div style={{ padding: '10px 14px', borderRadius: 8, background: '#ecf7ee', color: '#1b5e20', fontSize: 13 }}>{msg}</div> : null}
      {err ? <div style={{ padding: '10px 14px', borderRadius: 8, background: '#fdecea', color: '#b71c1c', fontSize: 13 }}>{err}</div> : null}

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        {(
          [
            ['attendance', 'Attendance'],
            ['expenses', 'Expenses'],
            ['documents', 'My Documents'],
            ['salary', 'Salary & Payslips'],
            ['notices', 'Notices'],
          ] as Array<[EssTab, string]>
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => {
              flash('');
              setTab(id);
            }}
            className={tab === id ? 'btn pri' : 'btn'}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === 'attendance' ? (
        <div style={{ display: 'grid', gap: 16 }}>
          <div className="card" style={{ padding: 16, display: 'grid', gap: 12 }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
              <div>
                <h3 style={{ margin: 0 }}>Today&apos;s Attendance ({todayIst})</h3>
                <p className="muted" style={{ margin: '4px 0 0', fontSize: 13 }}>
                  Shift: {employee.shiftStartTime} – {employee.shiftEndTime} · Check-in: <strong>{fmtTime(todayAtt?.checkInAt ?? null)}</strong> · Check-out: <strong>{fmtTime(todayAtt?.checkOutAt ?? null)}</strong>
                </p>
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button type="button" className="btn pri" disabled={punching} onClick={() => void handlePunch('in')}>
                  {punching ? 'Saving…' : 'Punch In'}
                </button>
                <button type="button" className="btn" disabled={punching} onClick={() => void handlePunch('out')}>
                  Punch Out
                </button>
              </div>
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'center' }}>
              <label style={{ fontSize: 12 }}>
                Selfie (optional):{' '}
                <input type="file" accept="image/jpeg,image/png,image/webp" capture="user" onChange={(e) => handlePhotoPick(e.target.files?.[0])} />
              </label>
              <input
                className="inp"
                placeholder="Note / site location (optional)"
                value={punchRemarks}
                onChange={(e) => setPunchRemarks(e.target.value)}
                style={{ minWidth: 220 }}
              />
            </div>
          </div>

          <div className="card" style={{ padding: 16 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
              <h3 style={{ margin: 0 }}>My Attendance Log</h3>
              <input type="month" className="inp" value={periodYm} onChange={(e) => setPeriodYm(e.target.value)} />
            </div>
            <div className="tbl-wrap">
              <table className="tbl">
                <thead>
                  <tr><th>Date</th><th>Status</th><th>In</th><th>Out</th><th>Duration</th><th>Location</th></tr>
                </thead>
                <tbody>
                  {logs.length === 0 ? (
                    <tr><td colSpan={6} className="muted">No attendance records for {periodYm}.</td></tr>
                  ) : logs.map((r) => (
                    <tr key={r.id}>
                      <td>{r.workDate}</td>
                      <td>{r.status}</td>
                      <td>{fmtTime(r.checkInAt)}</td>
                      <td>{fmtTime(r.checkOutAt)}</td>
                      <td>{fmtHrs(r.workMinutes)}</td>
                      <td>{r.checkInLocation || r.checkOutLocation || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="card" style={{ padding: 16, display: 'grid', gap: 12 }}>
            <h3 style={{ margin: 0 }}>Regularize Attendance</h3>
            <form onSubmit={handleRegularize} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10, alignItems: 'end' }}>
              <label className="field"><span className="lbl">Date</span><input type="date" className="inp" required value={regDate} onChange={(e) => setRegDate(e.target.value)} /></label>
              <label className="field">
                <span className="lbl">Requested Status</span>
                <select className="inp" value={regStatus} onChange={(e) => setRegStatus(e.target.value as 'present' | 'half_day' | 'on_leave')}>
                  <option value="present">Present</option>
                  <option value="half_day">Half Day</option>
                  <option value="on_leave">On Leave</option>
                </select>
              </label>
              <label className="field"><span className="lbl">Check-in</span><input type="time" className="inp" value={regIn} onChange={(e) => setRegIn(e.target.value)} /></label>
              <label className="field"><span className="lbl">Check-out</span><input type="time" className="inp" value={regOut} onChange={(e) => setRegOut(e.target.value)} /></label>
              <label className="field" style={{ gridColumn: '1 / -1' }}><span className="lbl">Reason</span><input className="inp" required placeholder="e.g. Missed punch due to client site visit" value={regReason} onChange={(e) => setRegReason(e.target.value)} /></label>
              <div><button type="submit" className="btn pri">Submit Request</button></div>
            </form>

            {regs.length > 0 ? (
              <div className="tbl-wrap">
                <table className="tbl">
                  <thead><tr><th>Date</th><th>Requested</th><th>Reason</th><th>Status</th><th>Note</th></tr></thead>
                  <tbody>
                    {regs.map((r) => (
                      <tr key={r.id}>
                        <td>{r.workDate}</td>
                        <td>{r.requestedStatus} ({r.requestedCheckIn ?? '—'}–{r.requestedCheckOut ?? '—'})</td>
                        <td>{r.reason}</td>
                        <td>{r.status}</td>
                        <td>{r.reviewNote || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {tab === 'expenses' ? (
        <div style={{ display: 'grid', gap: 16 }}>
          <div className="card" style={{ padding: 16 }}>
            <h3 style={{ marginTop: 0 }}>Submit Expense Claim</h3>
            <form onSubmit={handleExpense} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 10, alignItems: 'end' }}>
              <label className="field"><span className="lbl">Date</span><input type="date" className="inp" required value={expDate} onChange={(e) => setExpDate(e.target.value)} /></label>
              <label className="field"><span className="lbl">Category</span><input className="inp" required value={expCategory} onChange={(e) => setExpCategory(e.target.value)} placeholder="Travel / Food / Site" /></label>
              <label className="field"><span className="lbl">Amount (₹)</span><input className="inp" required inputMode="decimal" value={expAmount} onChange={(e) => setExpAmount(e.target.value)} placeholder="e.g. 450.00" /></label>
              <label className="field"><span className="lbl">Receipt URL (optional)</span><input className="inp" value={expReceipt} onChange={(e) => setExpReceipt(e.target.value)} placeholder="https://..." /></label>
              <label className="field" style={{ gridColumn: '1 / -1' }}><span className="lbl">Description</span><input className="inp" value={expDesc} onChange={(e) => setExpDesc(e.target.value)} placeholder="Purpose of expense" /></label>
              <div><button type="submit" className="btn pri">Submit Claim</button></div>
            </form>
          </div>
          <div className="card" style={{ padding: 16 }}>
            <h3 style={{ marginTop: 0 }}>My Expense Claims</h3>
            <div className="tbl-wrap">
              <table className="tbl">
                <thead><tr><th>Date</th><th>Category</th><th>Amount</th><th>Description</th><th>Status</th></tr></thead>
                <tbody>
                  {expenses.length === 0 ? (
                    <tr><td colSpan={5} className="muted">No expense claims yet.</td></tr>
                  ) : expenses.map((x) => (
                    <tr key={x.id}>
                      <td>{x.claimDate}</td>
                      <td>{x.category}</td>
                      <td>{fmtInr(x.amountPaise)}</td>
                      <td>{x.description || '—'}</td>
                      <td>{x.status}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      ) : null}

      {tab === 'documents' ? (
        <div style={{ display: 'grid', gap: 16 }}>
          <div className="card" style={{ padding: 16 }}>
            <h3 style={{ marginTop: 0 }}>Upload My Document</h3>
            <form onSubmit={handleDocSubmit} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 10, alignItems: 'end' }}>
              <label className="field">
                <span className="lbl">Type</span>
                <select className="inp" value={docType} onChange={(e) => setDocType(e.target.value)}>
                  <option>Aadhaar Card</option>
                  <option>PAN Card</option>
                  <option>Cancelled Cheque</option>
                  <option>Passport / ID</option>
                  <option>Education Certificate</option>
                  <option>Experience Letter</option>
                  <option>Other</option>
                </select>
              </label>
              <label className="field"><span className="lbl">Title</span><input className="inp" required value={docTitle} onChange={(e) => setDocTitle(e.target.value)} placeholder="e.g. PAN Card - Front" /></label>
              <label className="field"><span className="lbl">Upload PDF / Image (≤1.5 MB)</span><input type="file" accept="application/pdf,image/jpeg,image/png,image/webp" onChange={(e) => handleDocFilePick(e.target.files?.[0])} /></label>
              <label className="field" style={{ gridColumn: '1 / -1' }}><span className="lbl">Or paste HTTPS link</span><input className="inp" value={docUrl.startsWith('data:') ? '' : docUrl} onChange={(e) => setDocUrl(e.target.value)} placeholder={docUrl.startsWith('data:') ? 'File attached and ready to upload' : 'https://...'} /></label>
              <div><button type="submit" className="btn pri">Upload Document</button></div>
            </form>
          </div>
          <div className="card" style={{ padding: 16 }}>
            <h3 style={{ marginTop: 0 }}>My Documents</h3>
            <div className="tbl-wrap">
              <table className="tbl">
                <thead><tr><th>Type</th><th>Title</th><th>Status</th><th>View</th></tr></thead>
                <tbody>
                  {docs.length === 0 ? (
                    <tr><td colSpan={4} className="muted">No documents uploaded yet.</td></tr>
                  ) : docs.map((d) => (
                    <tr key={d.id}>
                      <td>{d.docType}</td>
                      <td>{d.title}</td>
                      <td>{d.verified ? 'Verified' : 'Pending review'}</td>
                      <td>{d.fileUrl ? <a href={d.fileUrl} target="_blank" rel="noreferrer">Open</a> : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      ) : null}

      {tab === 'salary' ? (
        <div style={{ display: 'grid', gap: 16 }}>
          <div className="card" style={{ padding: 16 }}>
            <h3 style={{ marginTop: 0 }}>My Current Salary Structure</h3>
            {!salary ? (
              <p className="muted">No salary structure has been published for your account yet.</p>
            ) : (
              <dl className="kv">
                <dt>Effective From</dt><dd>{salary.effectiveFrom}</dd>
                <dt>Basic</dt><dd>{fmtInr(salary.basicPaise)}</dd>
                <dt>HRA</dt><dd>{fmtInr(salary.hraPaise)}</dd>
                <dt>Allowances</dt><dd>{fmtInr(salary.allowancesPaise)}</dd>
                <dt>PF Deduction</dt><dd>{fmtInr(salary.pfDeductionPaise)}</dd>
                <dt>TDS Deduction</dt><dd>{fmtInr(salary.tdsDeductionPaise)}</dd>
                <dt>Professional Tax</dt><dd>{fmtInr(salary.ptDeductionPaise)}</dd>
                <dt>Monthly CTC</dt><dd><strong>{fmtInr(salary.ctcMonthlyPaise)}</strong></dd>
                <dt>Tax Regime</dt><dd>{salary.taxRegime.toUpperCase()}</dd>
              </dl>
            )}
          </div>
          <div className="card" style={{ padding: 16 }}>
            <h3 style={{ marginTop: 0 }}>My Salary Slips</h3>
            <div className="tbl-wrap">
              <table className="tbl">
                <thead><tr><th>Month</th><th>Days</th><th>Gross</th><th>Deductions</th><th>Net Pay</th><th>Status</th><th>Slip</th></tr></thead>
                <tbody>
                  {payslips.length === 0 ? (
                    <tr><td colSpan={7} className="muted">No approved salary slips available yet.</td></tr>
                  ) : payslips.map((s) => (
                    <tr key={s.id}>
                      <td>{s.periodYm}</td>
                      <td>{s.payableDays}</td>
                      <td>{fmtInr(s.grossPaise)}</td>
                      <td>{fmtInr(s.deductionsPaise)}</td>
                      <td><strong>{fmtInr(s.netPaise)}</strong></td>
                      <td>{s.status}</td>
                      <td><button type="button" className="btn" onClick={() => downloadPayslip(s)}>Download / Print</button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      ) : null}

      {tab === 'notices' ? (
        <div className="card" style={{ padding: 16, display: 'grid', gap: 12 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <h3 style={{ margin: 0 }}>Company Notices & Policies</h3>
            <Link href="/notifications" className="btn">Open Personal Notifications</Link>
          </div>
          {announcements.length === 0 ? (
            <p className="muted">No announcements posted yet.</p>
          ) : announcements.map((a) => (
            <div key={a.id} style={{ padding: 12, border: '1px solid #e5e5e5', borderRadius: 8 }}>
              <div style={{ fontWeight: 600 }}>{a.title}</div>
              <div className="muted" style={{ fontSize: 12, margin: '2px 0 6px' }}>{a.category} · {a.priority}</div>
              <div style={{ fontSize: 13, whiteSpace: 'pre-wrap' }}>{a.body}</div>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
