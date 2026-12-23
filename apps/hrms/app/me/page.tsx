'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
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
  return `${neg ? '-' : ''}₹${rupees.toLocaleString('en-IN')}.${paise.toString().padStart(2, '0')}`;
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

function pillClass(status: string): string {
  const s = status.toLowerCase();
  if (['present', 'approved', 'paid', 'reimbursed', 'verified'].includes(s)) return 'ess-pill ess-pill-ok';
  if (['pending', 'submitted', 'half_day', 'on_leave', 'important'].includes(s)) return 'ess-pill ess-pill-warn';
  if (['absent', 'rejected', 'urgent'].includes(s)) return 'ess-pill ess-pill-bad';
  return 'ess-pill ess-pill-idle';
}

export default function MyHrmsPage() {
  const todayIst = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
  const [tab, setTab] = useState<EssTab>('attendance');
  const [periodYm, setPeriodYm] = useState(todayIst.slice(0, 7));
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [clockText, setClockText] = useState('');
  const [dateText, setDateText] = useState('');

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
  const [previewDoc, setPreviewDoc] = useState<DocRow | null>(null);

  // Punch & Camera state
  const [punching, setPunching] = useState(false);
  const [punchPhoto, setPunchPhoto] = useState<string | null>(null);
  const [punchRemarks, setPunchRemarks] = useState('');
  const [camOpen, setCamOpen] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);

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

  useEffect(() => {
    const tick = () => {
      const now = new Date();
      setClockText(
        now.toLocaleTimeString('en-IN', {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          timeZone: 'Asia/Kolkata',
        }),
      );
      setDateText(
        now.toLocaleDateString('en-IN', {
          weekday: 'long',
          day: 'numeric',
          month: 'short',
          year: 'numeric',
          timeZone: 'Asia/Kolkata',
        }),
      );
    };
    tick();
    const t = window.setInterval(tick, 1000);
    return () => window.clearInterval(t);
  }, []);

  const stopCamera = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((tr) => tr.stop());
      streamRef.current = null;
    }
    setCamOpen(false);
  }, []);

  useEffect(() => () => stopCamera(), [stopCamera]);

  const startCamera = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user' } });
      streamRef.current = stream;
      setCamOpen(true);
      window.setTimeout(() => {
        if (videoRef.current) videoRef.current.srcObject = stream;
      }, 60);
    } catch {
      flash('', 'Camera access denied. You can attach a selfie photo manually.');
    }
  };

  const captureSelfie = () => {
    const video = videoRef.current;
    if (!video) return;
    const canvas = document.createElement('canvas');
    canvas.width = 480;
    canvas.height = 360;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(video, 0, 0, 480, 360);
    setPunchPhoto(canvas.toDataURL('image/jpeg', 0.72));
    stopCamera();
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
    void loadAttendance();
    void loadExpenses();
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
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px 24px; font-size: 13px; margin-bottom: 20px; padding: 12px; border: 1px solid #ddd; border-radius: 6px; }
  table { width: 100%; border-collapse: collapse; margin-top: 12px; font-size: 13px; }
  th, td { border: 1px solid #ddd; padding: 8px 10px; text-align: left; }
  th { background: #f5f5f5; }
  .num { text-align: right; font-variant-numeric: tabular-nums; }
  .net { margin-top: 20px; padding: 12px 16px; background: #f3f7f4; border: 1px solid #86efac; border-radius: 6px; font-size: 16px; font-weight: bold; display: flex; justify-content: space-between; }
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
  <p style="margin-top:24px;font-size:11px;color:#666;">Computer-generated salary slip — Powered by Construct-O-Genie</p>
</body>
</html>`;
    win.document.open();
    win.document.write(html);
    win.document.close();
    win.focus();
  };

  if (loading) {
    return (
      <div className="ess-wrap">
        <div className="ess-card">Loading your HRMS workspace…</div>
      </div>
    );
  }

  if (!employee) {
    return (
      <div className="ess-wrap">
        <div className="ess-card" style={{ maxWidth: 600, margin: '24px auto' }}>
          <h3>My HRMS</h3>
          <p style={{ fontSize: 13, color: '#52525b' }}>
            Your login is not yet linked to an employee profile. Please ask HR to add your work email in the HRMS Employee Directory.
          </p>
          <Link href="/notifications" className="ess-btn">View my notifications</Link>
        </div>
      </div>
    );
  }

  const presentDays = logs.filter((l) => l.status === 'present').length;
  const totalMinutes = logs.reduce((acc, l) => acc + (l.workMinutes || 0), 0);
  const pendingRegs = regs.filter((r) => r.status === 'pending').length;
  const pendingExp = expenses.filter((x) => x.status === 'submitted').length;
  const totalExpPaise = expenses.reduce((acc, x) => acc + BigInt(x.amountPaise || '0'), 0n);
  const approvedExpPaise = expenses
    .filter((x) => x.status === 'approved' || x.status === 'reimbursed')
    .reduce((acc, x) => acc + BigInt(x.amountPaise || '0'), 0n);

  return (
    <div className="ess-wrap">
      {/* Hero Banner with Live Clock */}
      <section className="ess-hero">
        <div>
          <h1>Hello, {employee.fullName.split(' ')[0]}</h1>
          <div className="ess-hero-meta">
            <span>{employee.employeeCode}</span>
            {employee.designation ? <span>· {employee.designation}</span> : null}
            {employee.departmentName ? <span>· {employee.departmentName}</span> : null}
            <span>· Shift {employee.shiftStartTime} – {employee.shiftEndTime}</span>
          </div>
        </div>
        <div className="ess-clock-box">
          <div className="ess-clock-time">{clockText || '—'}</div>
          <div className="ess-clock-date">{dateText || todayIst}</div>
        </div>
      </section>

      {/* KPI Summary Strip */}
      <section className="ess-kpi-grid">
        <div className="ess-kpi">
          <div className="ess-kpi-label">Today&apos;s Status</div>
          <div className="ess-kpi-val" style={{ fontSize: 18 }}>
            {todayAtt?.checkOutAt ? 'Checked Out' : todayAtt?.checkInAt ? 'Punched In' : 'Not Punched'}
          </div>
          <div className="ess-kpi-sub">
            In {fmtTime(todayAtt?.checkInAt ?? null)} · Out {fmtTime(todayAtt?.checkOutAt ?? null)}
          </div>
        </div>
        <div className="ess-kpi">
          <div className="ess-kpi-label">Present ({periodYm})</div>
          <div className="ess-kpi-val">{presentDays} days</div>
          <div className="ess-kpi-sub">{logs.length} logged days</div>
        </div>
        <div className="ess-kpi">
          <div className="ess-kpi-label">Hours Logged</div>
          <div className="ess-kpi-val">{fmtHrs(totalMinutes)}</div>
          <div className="ess-kpi-sub">Selected month</div>
        </div>
        <div className="ess-kpi">
          <div className="ess-kpi-label">Pending Requests</div>
          <div className="ess-kpi-val">{pendingRegs + pendingExp}</div>
          <div className="ess-kpi-sub">
            {pendingRegs} regularizations · {pendingExp} expenses
          </div>
        </div>
      </section>

      {msg ? <div className="ess-alert-ok">{msg}</div> : null}
      {err ? <div className="ess-alert-bad">{err}</div> : null}

      {/* Section Tabs */}
      <nav className="ess-tabs" aria-label="My HRMS sections">
        {(
          [
            ['attendance', 'Attendance & Punch'],
            ['expenses', 'Expenses'],
            ['documents', 'My Documents'],
            ['salary', 'Salary & Payslips'],
            ['notices', `Notices (${announcements.length})`],
          ] as Array<[EssTab, string]>
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => {
              flash('');
              setTab(id);
            }}
            className={`ess-tab${tab === id ? ' active' : ''}`}
          >
            {label}
          </button>
        ))}
      </nav>

      {/* Attendance Tab */}
      {tab === 'attendance' ? (
        <div style={{ display: 'grid', gap: 16 }}>
          <section className="ess-card" style={{ display: 'grid', gap: 14 }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
              <div>
                <h3 style={{ margin: 0 }}>Punch In / Out ({todayIst})</h3>
                <div style={{ fontSize: 12, color: '#71717a', marginTop: 4 }}>
                  GPS location is captured automatically when you punch.
                </div>
              </div>
              <div style={{ display: 'flex', gap: 10 }}>
                <button type="button" className="ess-btn ess-btn-in" disabled={punching} onClick={() => void handlePunch('in')}>
                  {punching ? 'Saving…' : 'Punch In'}
                </button>
                <button type="button" className="ess-btn ess-btn-out" disabled={punching} onClick={() => void handlePunch('out')}>
                  Punch Out
                </button>
              </div>
            </div>

            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center' }}>
              <button type="button" className="ess-btn" onClick={() => (camOpen ? stopCamera() : void startCamera())}>
                {camOpen ? 'Close Camera' : 'Take Selfie'}
              </button>
              <label className="ess-btn" style={{ cursor: 'pointer' }}>
                Upload Photo
                <input type="file" accept="image/jpeg,image/png,image/webp" capture="user" hidden onChange={(e) => handlePhotoPick(e.target.files?.[0])} />
              </label>
              <input
                className="ess-inp"
                placeholder="Note / site location (optional)"
                value={punchRemarks}
                onChange={(e) => setPunchRemarks(e.target.value)}
                style={{ maxWidth: 280 }}
              />
            </div>

            {camOpen ? (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'center' }}>
                <video ref={videoRef} autoPlay playsInline muted style={{ width: 260, borderRadius: 10, border: '1px solid #d4d4d8' }} />
                <button type="button" className="ess-btn ess-btn-pri" onClick={captureSelfie}>Capture</button>
              </div>
            ) : null}

            {punchPhoto ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                <img src={punchPhoto} alt="Selfie preview" style={{ width: 72, height: 72, objectFit: 'cover', borderRadius: 10, border: '1px solid #d4d4d8' }} />
                <div style={{ fontSize: 12, color: '#166534', fontWeight: 600 }}>Selfie ready — click Punch In / Out</div>
                <button type="button" className="ess-btn" onClick={() => setPunchPhoto(null)}>Clear</button>
              </div>
            ) : null}
          </section>

          <section className="ess-card">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
              <h3 style={{ margin: 0 }}>My Attendance Log</h3>
              <input type="month" className="ess-inp" style={{ width: 165 }} value={periodYm} onChange={(e) => setPeriodYm(e.target.value)} />
            </div>
            <div className="ess-table-wrap">
              <table className="ess-table">
                <thead>
                  <tr><th>Date</th><th>Status</th><th>Check In</th><th>Check Out</th><th>Duration</th><th>Location</th></tr>
                </thead>
                <tbody>
                  {logs.length === 0 ? (
                    <tr><td colSpan={6} style={{ color: '#71717a' }}>No attendance records for {periodYm}.</td></tr>
                  ) : logs.map((r) => (
                    <tr key={r.id}>
                      <td><strong>{r.workDate}</strong></td>
                      <td><span className={pillClass(r.status)}>{r.status.replaceAll('_', ' ')}</span></td>
                      <td>{fmtTime(r.checkInAt)}</td>
                      <td>{fmtTime(r.checkOutAt)}</td>
                      <td>{fmtHrs(r.workMinutes)}</td>
                      <td style={{ color: '#52525b', fontSize: 12 }}>{r.checkInLocation || r.checkOutLocation || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section className="ess-card" style={{ display: 'grid', gap: 14 }}>
            <h3 style={{ margin: 0 }}>Regularize Attendance</h3>
            <form onSubmit={handleRegularize} className="ess-form-grid">
              <label className="ess-field"><span className="ess-lbl">Date</span><input type="date" className="ess-inp" required value={regDate} onChange={(e) => setRegDate(e.target.value)} /></label>
              <label className="ess-field">
                <span className="ess-lbl">Requested Status</span>
                <select className="ess-inp" value={regStatus} onChange={(e) => setRegStatus(e.target.value as 'present' | 'half_day' | 'on_leave')}>
                  <option value="present">Present</option>
                  <option value="half_day">Half Day</option>
                  <option value="on_leave">On Leave</option>
                </select>
              </label>
              <label className="ess-field"><span className="ess-lbl">Check-in</span><input type="time" className="ess-inp" value={regIn} onChange={(e) => setRegIn(e.target.value)} /></label>
              <label className="ess-field"><span className="ess-lbl">Check-out</span><input type="time" className="ess-inp" value={regOut} onChange={(e) => setRegOut(e.target.value)} /></label>
              <label className="ess-field" style={{ gridColumn: '1 / -1' }}><span className="ess-lbl">Reason</span><input className="ess-inp" required placeholder="e.g. Missed punch due to client site visit" value={regReason} onChange={(e) => setRegReason(e.target.value)} /></label>
              <div><button type="submit" className="ess-btn ess-btn-pri">Submit Request</button></div>
            </form>

            {regs.length > 0 ? (
              <div className="ess-table-wrap">
                <table className="ess-table">
                  <thead><tr><th>Date</th><th>Requested</th><th>Reason</th><th>Status</th><th>HR Note</th></tr></thead>
                  <tbody>
                    {regs.map((r) => (
                      <tr key={r.id}>
                        <td><strong>{r.workDate}</strong></td>
                        <td>{r.requestedStatus.replaceAll('_', ' ')} ({r.requestedCheckIn ?? '—'}–{r.requestedCheckOut ?? '—'})</td>
                        <td>{r.reason}</td>
                        <td><span className={pillClass(r.status)}>{r.status}</span></td>
                        <td>{r.reviewNote || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
          </section>
        </div>
      ) : null}

      {/* Expenses Tab */}
      {tab === 'expenses' ? (
        <div style={{ display: 'grid', gap: 16 }}>
          <div className="ess-kpi-grid">
            <div className="ess-kpi"><div className="ess-kpi-label">Total Claimed</div><div className="ess-kpi-val">{fmtInr(String(totalExpPaise))}</div></div>
            <div className="ess-kpi"><div className="ess-kpi-label">Approved / Paid</div><div className="ess-kpi-val" style={{ color: '#15803d' }}>{fmtInr(String(approvedExpPaise))}</div></div>
            <div className="ess-kpi"><div className="ess-kpi-label">Pending Claims</div><div className="ess-kpi-val">{pendingExp}</div></div>
          </div>

          <section className="ess-card">
            <h3>Submit Expense Claim</h3>
            <form onSubmit={handleExpense} className="ess-form-grid">
              <label className="ess-field"><span className="ess-lbl">Date</span><input type="date" className="ess-inp" required value={expDate} onChange={(e) => setExpDate(e.target.value)} /></label>
              <label className="ess-field"><span className="ess-lbl">Category</span><input className="ess-inp" required value={expCategory} onChange={(e) => setExpCategory(e.target.value)} placeholder="Travel / Food / Site" /></label>
              <label className="ess-field"><span className="ess-lbl">Amount (₹)</span><input className="ess-inp" required inputMode="decimal" value={expAmount} onChange={(e) => setExpAmount(e.target.value)} placeholder="e.g. 450.00" /></label>
              <label className="ess-field"><span className="ess-lbl">Receipt Link (optional)</span><input className="ess-inp" value={expReceipt} onChange={(e) => setExpReceipt(e.target.value)} placeholder="https://..." /></label>
              <label className="ess-field" style={{ gridColumn: '1 / -1' }}><span className="ess-lbl">Description</span><input className="ess-inp" value={expDesc} onChange={(e) => setExpDesc(e.target.value)} placeholder="Purpose of expense" /></label>
              <div><button type="submit" className="ess-btn ess-btn-pri">Submit Claim</button></div>
            </form>
          </section>

          <section className="ess-card">
            <h3>My Expense Claims</h3>
            <div className="ess-table-wrap">
              <table className="ess-table">
                <thead><tr><th>Date</th><th>Category</th><th>Amount</th><th>Description</th><th>Status</th></tr></thead>
                <tbody>
                  {expenses.length === 0 ? (
                    <tr><td colSpan={5} style={{ color: '#71717a' }}>No expense claims yet.</td></tr>
                  ) : expenses.map((x) => (
                    <tr key={x.id}>
                      <td>{x.claimDate}</td>
                      <td>{x.category}</td>
                      <td><strong>{fmtInr(x.amountPaise)}</strong></td>
                      <td>{x.description || '—'}</td>
                      <td><span className={pillClass(x.status)}>{x.status}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      ) : null}

      {/* Documents Tab */}
      {tab === 'documents' ? (
        <div style={{ display: 'grid', gap: 16 }}>
          <section className="ess-card">
            <h3>Upload My Document</h3>
            <form onSubmit={handleDocSubmit} className="ess-form-grid">
              <label className="ess-field">
                <span className="ess-lbl">Document Type</span>
                <select className="ess-inp" value={docType} onChange={(e) => setDocType(e.target.value)}>
                  <option>Aadhaar Card</option>
                  <option>PAN Card</option>
                  <option>Cancelled Cheque</option>
                  <option>Passport / ID</option>
                  <option>Education Certificate</option>
                  <option>Experience Letter</option>
                  <option>Other</option>
                </select>
              </label>
              <label className="ess-field"><span className="ess-lbl">Title</span><input className="ess-inp" required value={docTitle} onChange={(e) => setDocTitle(e.target.value)} placeholder="e.g. PAN Card - Front" /></label>
              <label className="ess-field"><span className="ess-lbl">File (PDF / Image ≤1.5 MB)</span><input type="file" className="ess-inp" accept="application/pdf,image/jpeg,image/png,image/webp" onChange={(e) => handleDocFilePick(e.target.files?.[0])} /></label>
              <label className="ess-field" style={{ gridColumn: '1 / -1' }}><span className="ess-lbl">Or HTTPS Link</span><input className="ess-inp" value={docUrl.startsWith('data:') ? '' : docUrl} onChange={(e) => setDocUrl(e.target.value)} placeholder={docUrl.startsWith('data:') ? 'File attached — click Upload Document' : 'https://...'} /></label>
              <div><button type="submit" className="ess-btn ess-btn-pri">Upload Document</button></div>
            </form>
          </section>

          <section className="ess-card">
            <h3>My Documents ({docs.length})</h3>
            {docs.length === 0 ? (
              <p style={{ fontSize: 13, color: '#71717a', margin: 0 }}>No documents uploaded yet.</p>
            ) : (
              <div className="ess-doc-grid">
                {docs.map((d) => (
                  <div key={d.id} className="ess-doc-card">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <span className="ess-pill ess-pill-info">{d.docType}</span>
                      <span className={d.verified ? 'ess-pill ess-pill-ok' : 'ess-pill ess-pill-warn'}>
                        {d.verified ? 'Verified' : 'Pending'}
                      </span>
                    </div>
                    <div style={{ fontWeight: 600, fontSize: 14 }}>{d.title}</div>
                    <div style={{ fontSize: 11, color: '#71717a' }}>
                      {d.uploadedAt ? new Date(d.uploadedAt).toLocaleDateString('en-IN') : ''}
                    </div>
                    {d.fileUrl ? (
                      <button type="button" className="ess-btn" style={{ marginTop: 4 }} onClick={() => setPreviewDoc(d)}>
                        Preview
                      </button>
                    ) : null}
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      ) : null}

      {/* Salary Tab */}
      {tab === 'salary' ? (
        <div style={{ display: 'grid', gap: 16 }}>
          <section className="ess-card">
            <h3>My Salary Structure</h3>
            {!salary ? (
              <p style={{ color: '#71717a', fontSize: 13, margin: 0 }}>No salary structure published for your account yet.</p>
            ) : (
              <div className="ess-salary-grid">
                <div>
                  <div style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase', color: '#15803d', marginBottom: 6 }}>Earnings</div>
                  <div className="ess-kv-row"><span>Basic</span><strong>{fmtInr(salary.basicPaise)}</strong></div>
                  <div className="ess-kv-row"><span>HRA</span><strong>{fmtInr(salary.hraPaise)}</strong></div>
                  <div className="ess-kv-row"><span>Allowances</span><strong>{fmtInr(salary.allowancesPaise)}</strong></div>
                  <div className="ess-kv-row"><span>Special Allowance</span><strong>{fmtInr(salary.specialAllowancePaise)}</strong></div>
                  <div className="ess-kv-row"><span>Conveyance</span><strong>{fmtInr(salary.conveyancePaise)}</strong></div>
                </div>
                <div>
                  <div style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase', color: '#b91c1c', marginBottom: 6 }}>Deductions &amp; CTC</div>
                  <div className="ess-kv-row"><span>PF (Employee)</span><strong>{fmtInr(salary.pfDeductionPaise)}</strong></div>
                  <div className="ess-kv-row"><span>TDS</span><strong>{fmtInr(salary.tdsDeductionPaise)}</strong></div>
                  <div className="ess-kv-row"><span>Professional Tax</span><strong>{fmtInr(salary.ptDeductionPaise)}</strong></div>
                  <div className="ess-kv-row"><span>Monthly CTC</span><strong style={{ fontSize: 15 }}>{fmtInr(salary.ctcMonthlyPaise)}</strong></div>
                  <div className="ess-kv-row"><span>Tax Regime</span><strong>{salary.taxRegime.toUpperCase()}</strong></div>
                </div>
              </div>
            )}
          </section>

          <section className="ess-card">
            <h3>My Salary Slips</h3>
            <div className="ess-table-wrap">
              <table className="ess-table">
                <thead><tr><th>Month</th><th>Days</th><th>Gross</th><th>Deductions</th><th>Net Pay</th><th>Status</th><th>Slip</th></tr></thead>
                <tbody>
                  {payslips.length === 0 ? (
                    <tr><td colSpan={7} style={{ color: '#71717a' }}>No approved salary slips available yet.</td></tr>
                  ) : payslips.map((s) => (
                    <tr key={s.id}>
                      <td><strong>{s.periodYm}</strong></td>
                      <td>{s.payableDays}</td>
                      <td>{fmtInr(s.grossPaise)}</td>
                      <td>{fmtInr(s.deductionsPaise)}</td>
                      <td><strong style={{ color: '#15803d' }}>{fmtInr(s.netPaise)}</strong></td>
                      <td><span className={pillClass(s.status)}>{s.status}</span></td>
                      <td><button type="button" className="ess-btn" onClick={() => downloadPayslip(s)}>Download PDF</button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      ) : null}

      {/* Notices Tab */}
      {tab === 'notices' ? (
        <section className="ess-card" style={{ display: 'grid', gap: 12 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <h3 style={{ margin: 0 }}>Company Notices &amp; Policies</h3>
            <Link href="/notifications" className="ess-btn">Personal Notifications</Link>
          </div>
          {announcements.length === 0 ? (
            <p style={{ color: '#71717a', fontSize: 13, margin: 0 }}>No announcements posted yet.</p>
          ) : announcements.map((a) => (
            <div key={a.id} style={{ padding: 14, border: '1px solid #e4e4e7', borderRadius: 10, background: '#fafafa' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <strong style={{ fontSize: 14 }}>{a.title}</strong>
                <span className={pillClass(a.priority)}>{a.priority}</span>
              </div>
              <div style={{ fontSize: 11, color: '#71717a', marginTop: 2 }}>{a.category}</div>
              <div style={{ fontSize: 13, marginTop: 8, whiteSpace: 'pre-wrap', color: '#27272a' }}>{a.body}</div>
            </div>
          ))}
        </section>
      ) : null}

      {/* Document Inline Preview Modal */}
      {previewDoc ? (
        <div
          role="dialog"
          aria-modal="true"
          onClick={(e) => { if (e.target === e.currentTarget) setPreviewDoc(null); }}
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(0,0,0,0.65)',
            display: 'grid',
            placeItems: 'center',
            zIndex: 100,
            padding: 16,
          }}
        >
          <div style={{ background: '#fff', borderRadius: 12, width: 'min(920px, 96vw)', maxHeight: '90vh', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
            <div style={{ padding: '12px 16px', borderBottom: '1px solid #e4e4e7', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <strong>{previewDoc.title}</strong>
              <div style={{ display: 'flex', gap: 8 }}>
                <a href={previewDoc.fileUrl} target="_blank" rel="noreferrer" className="ess-btn">Open Tab</a>
                <button type="button" className="ess-btn" onClick={() => setPreviewDoc(null)}>Close</button>
              </div>
            </div>
            <div style={{ padding: 12, overflow: 'auto', flex: 1, background: '#f4f4f5', textAlign: 'center' }}>
              {/^data:image\/|^https?:\/\/.*\.(png|jpe?g|webp|gif)(\?|$)/i.test(previewDoc.fileUrl) ? (
                <img src={previewDoc.fileUrl} alt={previewDoc.title} style={{ maxWidth: '100%', maxHeight: '72vh', borderRadius: 8 }} />
              ) : (
                <iframe src={previewDoc.fileUrl} title={previewDoc.title} style={{ width: '100%', height: '72vh', border: 'none', borderRadius: 8, background: '#fff' }} />
              )}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
