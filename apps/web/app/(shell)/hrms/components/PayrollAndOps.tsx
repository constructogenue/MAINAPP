'use client';

import { useState } from 'react';
import { ZERO, add, fromWire, parseWholeNumber, toRupeeString, toWire } from '@cog/money';
import {
  formatInrPaise,
  hrmsFetch,
  rupeesToPaise,
  type AnnouncementItem,
  type AppraisalCycle,
  type AppraisalGoal,
  type AppraisalRow,
  type AssetItem,
  type Employee,
  type ExpenseClaim,
  type FnfSettlement,
  type HelpdeskTicket,
  type HrmsSettings,
  type LoanAdvance,
  type PayrollAdjustment,
  type PayslipRow,
  type PerfRow,
  type SalaryStructure,
  type TaxDeclaration,
} from '../types';

export function PayrollSection({
  employees,
  salaryStructures,
  adjustments,
  payslips,
  periodYm,
  onPeriodYmChange,
  onRefresh,
  onMessage,
}: {
  employees: Employee[];
  salaryStructures: SalaryStructure[];
  adjustments: PayrollAdjustment[];
  payslips: PayslipRow[];
  periodYm: string;
  onPeriodYmChange: (ym: string) => void;
  onRefresh: () => Promise<void>;
  onMessage: (m: string) => void;
}) {
  const [empId, setEmpId] = useState(employees[0]?.id ?? '');
  const [effectiveFrom, setEffectiveFrom] = useState(new Date().toISOString().slice(0, 10));
  const [basic, setBasic] = useState('35000');
  const [hra, setHra] = useState('17500');
  const [special, setSpecial] = useState('12500');
  const [pfEmp, setPfEmp] = useState('1800');
  const [pfEr, setPfEr] = useState('1800');
  const [pt, setPt] = useState('200');
  const [tds, setTds] = useState('0');
  const [regime, setRegime] = useState<'new' | 'old'>('new');
  const [showSalForm, setShowSalForm] = useState(salaryStructures.length === 0);

  const [adjEmpId, setAdjEmpId] = useState(employees[0]?.id ?? '');
  const [adjKind, setAdjKind] = useState('bonus');
  const [adjTitle, setAdjTitle] = useState('');
  const [adjRupees, setAdjRupees] = useState('0');

  const [previewSlip, setPreviewSlip] = useState<PayslipRow | null>(null);

  let totalGross = ZERO;
  let totalDed = ZERO;
  let totalNet = ZERO;
  for (const p of payslips) {
    totalGross = add(totalGross, fromWire(p.grossPaise || '0'));
    totalDed = add(totalDed, fromWire(p.deductionsPaise || '0'));
    totalNet = add(totalNet, fromWire(p.netPaise || '0'));
  }
  const totalGrossPaise = toWire(totalGross);
  const totalDedPaise = toWire(totalDed);
  const totalNetPaise = toWire(totalNet);
  const paidCount = payslips.filter((p) => p.status === 'paid').length;

  async function saveStructure(ev: React.FormEvent) {
    ev.preventDefault();
    try {
      await hrmsFetch('/salary-structures', {
        method: 'POST',
        body: JSON.stringify({
          employeeId: empId || employees[0]?.id,
          effectiveFrom,
          basicPaise: rupeesToPaise(basic),
          hraPaise: rupeesToPaise(hra),
          specialAllowancePaise: rupeesToPaise(special),
          pfDeductionPaise: rupeesToPaise(pfEmp),
          employerPfPaise: rupeesToPaise(pfEr),
          ptDeductionPaise: rupeesToPaise(pt),
          tdsDeductionPaise: rupeesToPaise(tds),
          taxRegime: regime,
        }),
      });
      setShowSalForm(false);
      onMessage('Salary structure saved');
      await onRefresh();
    } catch (err) {
      onMessage((err as Error).message);
    }
  }

  async function addAdjustment(ev: React.FormEvent) {
    ev.preventDefault();
    try {
      await hrmsFetch('/payroll-adjustments', {
        method: 'POST',
        body: JSON.stringify({
          employeeId: adjEmpId || employees[0]?.id,
          periodYm,
          kind: adjKind,
          title: adjTitle,
          amountPaise: rupeesToPaise(adjRupees),
        }),
      });
      setAdjTitle('');
      onMessage('Payroll adjustment added');
      await onRefresh();
    } catch (err) {
      onMessage((err as Error).message);
    }
  }

  async function generatePayslips() {
    try {
      const res = await hrmsFetch<{ count: number }>('/payslips/generate', {
        method: 'POST',
        body: JSON.stringify({ periodYm }),
      });
      onMessage(`Generated/updated ${res.count} draft payslips for ${periodYm}`);
      await onRefresh();
    } catch (err) {
      onMessage((err as Error).message);
    }
  }

  return (
    <div className="hrms-stack">
      <div className="hrms-kpi-grid">
        <div className="hrms-kpi-card hrms-kpi-brand">
          <span className="hrms-kpi-label">Monthly Gross ({periodYm})</span>
          <strong className="hrms-kpi-value">{formatInrPaise(totalGrossPaise)}</strong>
          <span className="hrms-kpi-sub">{payslips.length} employees in run</span>
        </div>
        <div className="hrms-kpi-card hrms-kpi-warn">
          <span className="hrms-kpi-label">Total Deductions</span>
          <strong className="hrms-kpi-value">{formatInrPaise(totalDedPaise)}</strong>
          <span className="hrms-kpi-sub">PF, PT, TDS & recoveries</span>
        </div>
        <div className="hrms-kpi-card hrms-kpi-ok">
          <span className="hrms-kpi-label">Net Payable</span>
          <strong className="hrms-kpi-value">{formatInrPaise(totalNetPaise)}</strong>
          <span className="hrms-kpi-sub">{paidCount} / {payslips.length} marked paid</span>
        </div>
      </div>

      <section className="erp-card">
        <div className="erp-card-head">
          <div>
            <span>Monthly Payroll & Payslips ({periodYm})</span>
            <span className="erp-sub" style={{ marginLeft: 10 }}>Generated from active salary structures & adjustments</span>
          </div>
          <div className="hrms-inline-actions">
            <input type="month" className="erp-input" style={{ width: 'auto' }} value={periodYm} onChange={(e) => onPeriodYmChange(e.target.value)} />
            <button type="button" className="erp-btn erp-btn-primary erp-btn-sm" onClick={generatePayslips}>Generate Monthly Payslips</button>
          </div>
        </div>

        <div className="erp-table-wrap">
          <table className="erp-table">
            <thead>
              <tr><th>Code</th><th>Employee</th><th>Gross</th><th>Deductions</th><th>Net Pay</th><th>Status</th><th>Actions</th></tr>
            </thead>
            <tbody>
              {payslips.length === 0 ? (
                <tr><td colSpan={7} style={{ textAlign: 'center', padding: 24, color: 'var(--neutral-600)' }}>No payslips generated for {periodYm}. Configure salary structures below and click Generate.</td></tr>
              ) : (
                payslips.map((p) => (
                  <tr key={p.id}>
                    <td className="erp-mono">{p.employeeCode}</td>
                    <td><strong>{p.fullName}</strong><div className="erp-sub" style={{ margin: 0 }}>{p.designation || 'Staff'}</div></td>
                    <td>{formatInrPaise(p.grossPaise)}</td>
                    <td>{formatInrPaise(p.deductionsPaise)}</td>
                    <td><strong>{formatInrPaise(p.netPaise)}</strong></td>
                    <td><span className={`erp-badge ${p.status === 'paid' ? 'erp-badge-green' : p.status === 'approved' ? 'erp-badge-blue' : 'erp-badge-amber'}`}>{p.status}</span></td>
                    <td className="hrms-actions-cell">
                      <button type="button" className="erp-btn erp-btn-sm" onClick={() => setPreviewSlip(p)}>Payslip</button>
                      {p.status === 'draft' && (
                        <button type="button" className="erp-btn erp-btn-sm" onClick={async () => { await hrmsFetch(`/payslips/${p.id}/status`, { method: 'POST', body: JSON.stringify({ status: 'approved' }) }); await onRefresh(); }}>Approve</button>
                      )}
                      {p.status !== 'paid' && (
                        <button type="button" className="erp-btn erp-btn-success erp-btn-sm" onClick={async () => { await hrmsFetch(`/payslips/${p.id}/status`, { method: 'POST', body: JSON.stringify({ status: 'paid' }) }); await onRefresh(); }}>Mark Paid</button>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="erp-card">
        <div className="erp-card-head">
          <span>Salary Structures ({salaryStructures.length})</span>
          <button type="button" className="erp-btn erp-btn-primary erp-btn-sm" onClick={() => setShowSalForm((v) => !v)}>
            {showSalForm ? 'Hide Form' : '+ Configure Salary'}
          </button>
        </div>
        <div className="erp-card-body hrms-stack">
          {showSalForm && (
            <form className="hrms-form-panel" onSubmit={saveStructure}>
              <div className="hrms-form-grid">
                <label>
                  <span>Employee</span>
                  <select className="erp-select" value={empId || employees[0]?.id || ''} onChange={(e) => setEmpId(e.target.value)}>
                    {employees.map((e) => <option key={e.id} value={e.id}>{e.fullName} ({e.employeeCode})</option>)}
                  </select>
                </label>
                <label><span>Effective From</span><input type="date" className="erp-input" value={effectiveFrom} onChange={(e) => setEffectiveFrom(e.target.value)} /></label>
                <label><span>Basic (INR/mo)</span><input type="number" className="erp-input" value={basic} onChange={(e) => setBasic(e.target.value)} /></label>
                <label><span>HRA (INR/mo)</span><input type="number" className="erp-input" value={hra} onChange={(e) => setHra(e.target.value)} /></label>
                <label><span>Special Allowance (INR)</span><input type="number" className="erp-input" value={special} onChange={(e) => setSpecial(e.target.value)} /></label>
                <label><span>Employee PF (INR)</span><input type="number" className="erp-input" value={pfEmp} onChange={(e) => setPfEmp(e.target.value)} /></label>
                <label><span>Employer PF (INR)</span><input type="number" className="erp-input" value={pfEr} onChange={(e) => setPfEr(e.target.value)} /></label>
                <label><span>Prof. Tax (INR)</span><input type="number" className="erp-input" value={pt} onChange={(e) => setPt(e.target.value)} /></label>
                <label><span>Monthly TDS (INR)</span><input type="number" className="erp-input" value={tds} onChange={(e) => setTds(e.target.value)} /></label>
                <label>
                  <span>Tax Regime</span>
                  <select className="erp-select" value={regime} onChange={(e) => setRegime(e.target.value as 'new' | 'old')}>
                    <option value="new">New Regime</option>
                    <option value="old">Old Regime</option>
                  </select>
                </label>
              </div>
              <div className="hrms-form-actions"><button type="submit" className="erp-btn erp-btn-primary">Save Salary Structure</button></div>
            </form>
          )}
          <div className="erp-table-wrap">
            <table className="erp-table">
              <thead><tr><th>Employee</th><th>Effective</th><th>Basic</th><th>HRA</th><th>PF (Emp)</th><th>Monthly CTC</th><th>Regime</th></tr></thead>
              <tbody>
                {salaryStructures.length === 0 ? (
                  <tr><td colSpan={7} style={{ textAlign: 'center', padding: 20, color: 'var(--neutral-600)' }}>No salary structures configured yet.</td></tr>
                ) : (
                  salaryStructures.map((s) => (
                    <tr key={s.id}>
                      <td><strong>{s.fullName}</strong> <span className="erp-mono">({s.employeeCode})</span></td>
                      <td>{s.effectiveFrom}</td>
                      <td>{formatInrPaise(s.basicPaise)}</td>
                      <td>{formatInrPaise(s.hraPaise)}</td>
                      <td>{formatInrPaise(s.pfDeductionPaise)}</td>
                      <td><strong>{formatInrPaise(s.ctcMonthlyPaise)}</strong></td>
                      <td><span className="erp-badge erp-badge-gray">{s.taxRegime.toUpperCase()}</span></td>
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
          <span>Monthly Adjustments — Bonuses & Recoveries ({adjustments.length})</span>
        </div>
        <div className="erp-card-body hrms-stack">
          <form className="hrms-inline-form" onSubmit={addAdjustment}>
            <select className="erp-select" value={adjEmpId || employees[0]?.id || ''} onChange={(e) => setAdjEmpId(e.target.value)}>
              {employees.map((e) => <option key={e.id} value={e.id}>{e.fullName}</option>)}
            </select>
            <select className="erp-select" value={adjKind} onChange={(e) => setAdjKind(e.target.value)}>
              <option value="bonus">Bonus (+)</option>
              <option value="reimbursement">Reimbursement (+)</option>
              <option value="deduction">Deduction (-)</option>
              <option value="advance_recovery">Advance Recovery (-)</option>
            </select>
            <input required className="erp-input" placeholder="Description" value={adjTitle} onChange={(e) => setAdjTitle(e.target.value)} />
            <input required type="number" className="erp-input" placeholder="Amount (INR)" value={adjRupees} onChange={(e) => setAdjRupees(e.target.value)} />
            <button type="submit" className="erp-btn erp-btn-primary">Add Adjustment</button>
          </form>
          <div className="erp-table-wrap">
            <table className="erp-table">
              <thead><tr><th>Period</th><th>Employee</th><th>Type</th><th>Title</th><th>Amount</th><th>Actions</th></tr></thead>
              <tbody>
                {adjustments.map((a) => (
                  <tr key={a.id}>
                    <td className="erp-mono">{a.periodYm}</td>
                    <td><strong>{a.fullName}</strong></td>
                    <td><span className={`erp-badge ${a.kind === 'bonus' || a.kind === 'reimbursement' ? 'erp-badge-green' : 'erp-badge-red'}`}>{a.kind.replace('_', ' ')}</span></td>
                    <td>{a.title}</td>
                    <td>{formatInrPaise(a.amountPaise)}</td>
                    <td><button type="button" className="erp-btn erp-btn-danger erp-btn-sm" onClick={async () => { await hrmsFetch(`/payroll-adjustments/${a.id}`, { method: 'DELETE' }); await onRefresh(); }}>Delete</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      {previewSlip && (
        <div className="hrms-modal-backdrop" onClick={() => setPreviewSlip(null)}>
          <div className="hrms-modal" onClick={(e) => e.stopPropagation()}>
            <div className="hrms-section-head">
              <div>
                <strong>Salary Slip</strong>
                <div className="erp-sub" style={{ margin: 0 }}>Payslip for {previewSlip.periodYm}</div>
              </div>
              <div className="hrms-inline-actions">
                <button type="button" className="erp-btn erp-btn-primary erp-btn-sm" onClick={() => window.print()}>Print Payslip</button>
                <button type="button" className="erp-btn erp-btn-sm" onClick={() => setPreviewSlip(null)}>Close</button>
              </div>
            </div>
            <div className="hrms-slip-meta">
              <div><strong>Employee:</strong> {previewSlip.fullName} ({previewSlip.employeeCode})</div>
              <div><strong>Designation:</strong> {previewSlip.designation || '—'}</div>
              <div><strong>PAN / UAN:</strong> {previewSlip.pan || '—'} / {previewSlip.uan || '—'}</div>
              <div><strong>Bank:</strong> {previewSlip.bankName || '—'} {previewSlip.bankAccountMasked || ''}</div>
            </div>
            <table className="erp-table">
              <thead><tr><th>Earnings</th><th>Amount</th><th>Deductions</th><th>Amount</th></tr></thead>
              <tbody>
                <tr><td>Basic</td><td>{formatInrPaise(previewSlip.basicPaise)}</td><td>PF (Employee)</td><td>{formatInrPaise(previewSlip.pfDeductionPaise)}</td></tr>
                <tr><td>HRA</td><td>{formatInrPaise(previewSlip.hraPaise)}</td><td>TDS</td><td>{formatInrPaise(previewSlip.tdsDeductionPaise)}</td></tr>
                <tr><td>Allowances</td><td>{formatInrPaise(previewSlip.allowancesPaise)}</td><td>Prof. Tax</td><td>{formatInrPaise(previewSlip.ptDeductionPaise)}</td></tr>
                <tr><td>Adjustments</td><td>{formatInrPaise(previewSlip.adjustmentsPaise)}</td><td>Other</td><td>{formatInrPaise(previewSlip.otherDeductionsPaise)}</td></tr>
                <tr><th>Gross Earnings</th><th>{formatInrPaise(previewSlip.grossPaise)}</th><th>Total Deductions</th><th>{formatInrPaise(previewSlip.deductionsPaise)}</th></tr>
              </tbody>
            </table>
            <div className="hrms-net-banner">Net Payable: <strong>{formatInrPaise(previewSlip.netPaise)}</strong></div>
          </div>
        </div>
      )}
    </div>
  );
}

export function TaxAndFnfSection({
  employees,
  taxDeclarations,
  fnfList,
  periodYm,
  onRefresh,
  onMessage,
}: {
  employees: Employee[];
  taxDeclarations: TaxDeclaration[];
  fnfList: FnfSettlement[];
  periodYm: string;
  onRefresh: () => Promise<void>;
  onMessage: (m: string) => void;
}) {
  const [empId, setEmpId] = useState(employees[0]?.id ?? '');
  const [fy, setFy] = useState('2026-27');
  const [regime, setRegime] = useState<'new' | 'old'>('new');
  const [sec80c, setSec80c] = useState('150000');
  const [sec80d, setSec80d] = useState('25000');
  const [hraRent, setHraRent] = useState('0');

  const [fnfEmpId, setFnfEmpId] = useState(employees[0]?.id ?? '');
  const [resDate, setResDate] = useState(new Date().toISOString().slice(0, 10));
  const [lwd, setLwd] = useState(new Date().toISOString().slice(0, 10));
  const [encash, setEncash] = useState('0');
  const [recov, setRecov] = useState('0');

  async function saveTax(ev: React.FormEvent) {
    ev.preventDefault();
    try {
      await hrmsFetch('/tax-declarations', {
        method: 'POST',
        body: JSON.stringify({
          employeeId: empId || employees[0]?.id,
          financialYear: fy,
          regime,
          sec80cPaise: rupeesToPaise(sec80c),
          sec80dPaise: rupeesToPaise(sec80d),
          hraRentPaise: rupeesToPaise(hraRent),
          status: 'submitted',
        }),
      });
      onMessage('Tax declaration saved');
      await onRefresh();
    } catch (err) {
      onMessage((err as Error).message);
    }
  }

  async function downloadPfEcr() {
    try {
      const res = await hrmsFetch<{
        periodYm: string;
        items: Array<{ uan: string; memberName: string; grossWagesPaise: string; epfWagesPaise: string; eeSharePaise: string }>;
      }>(`/pf-ecr?periodYm=${encodeURIComponent(periodYm)}`);
      const header = 'UAN,Member Name,Gross Wages (INR),EPF Wages (INR),EE Share (INR)';
      const lines = res.items.map(
        (r) =>
          `${r.uan || 'NA'},"${r.memberName}",${toRupeeString(fromWire(r.grossWagesPaise || '0'))},${toRupeeString(fromWire(r.epfWagesPaise || '0'))},${toRupeeString(fromWire(r.eeSharePaise || '0'))}`,
      );
      const blob = new Blob([[header, ...lines].join('\n')], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `PF-ECR-${res.periodYm}.csv`;
      a.click();
      URL.revokeObjectURL(url);
      onMessage(`Downloaded PF ECR for ${res.periodYm}`);
    } catch (err) {
      onMessage((err as Error).message);
    }
  }

  async function saveFnf(ev: React.FormEvent) {
    ev.preventDefault();
    try {
      await hrmsFetch('/fnf-settlements', {
        method: 'POST',
        body: JSON.stringify({
          employeeId: fnfEmpId || employees[0]?.id,
          resignationDate: resDate,
          lastWorkingDay: lwd,
          leaveEncashmentPaise: rupeesToPaise(encash),
          recoveriesPaise: rupeesToPaise(recov),
          clearanceStatus: 'pending',
        }),
      });
      onMessage('F&F settlement saved');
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
            <span>Tax Declarations & PF ECR Statutory</span>
            <span className="erp-sub" style={{ marginLeft: 10 }}>Chapter VI-A & EPFO ECR for {periodYm}</span>
          </div>
          <button type="button" className="erp-btn erp-btn-primary erp-btn-sm" onClick={downloadPfEcr}>Export PF ECR ({periodYm})</button>
        </div>

        <div className="erp-card-body hrms-stack">
          <form className="hrms-inline-form" onSubmit={saveTax}>
            <select className="erp-select" value={empId || employees[0]?.id || ''} onChange={(e) => setEmpId(e.target.value)}>
              {employees.map((e) => <option key={e.id} value={e.id}>{e.fullName}</option>)}
            </select>
            <input className="erp-input" value={fy} onChange={(e) => setFy(e.target.value)} placeholder="FY (e.g. 2026-27)" />
            <select className="erp-select" value={regime} onChange={(e) => setRegime(e.target.value as 'new' | 'old')}>
              <option value="new">New Regime</option>
              <option value="old">Old Regime</option>
            </select>
            <input type="number" className="erp-input" placeholder="80C (INR)" value={sec80c} onChange={(e) => setSec80c(e.target.value)} />
            <input type="number" className="erp-input" placeholder="80D (INR)" value={sec80d} onChange={(e) => setSec80d(e.target.value)} />
            <input type="number" className="erp-input" placeholder="HRA Rent (INR)" value={hraRent} onChange={(e) => setHraRent(e.target.value)} />
            <button type="submit" className="erp-btn erp-btn-primary">Save Tax Decl</button>
          </form>

          <div className="erp-table-wrap">
            <table className="erp-table">
              <thead><tr><th>Employee</th><th>FY</th><th>Regime</th><th>80C</th><th>80D</th><th>Status</th><th>Actions</th></tr></thead>
              <tbody>
                {taxDeclarations.map((t) => (
                  <tr key={t.id}>
                    <td><strong>{t.fullName}</strong></td>
                    <td>{t.financialYear}</td>
                    <td><span className="erp-badge erp-badge-gray">{t.regime.toUpperCase()}</span></td>
                    <td>{formatInrPaise(t.sec80cPaise)}</td>
                    <td>{formatInrPaise(t.sec80dPaise)}</td>
                    <td><span className={`erp-badge ${t.status === 'verified' ? 'erp-badge-green' : t.status === 'rejected' ? 'erp-badge-red' : 'erp-badge-amber'}`}>{t.status}</span></td>
                    <td className="hrms-actions-cell">
                      <button type="button" className="erp-btn erp-btn-success erp-btn-sm" onClick={async () => { await hrmsFetch(`/tax-declarations/${t.id}/review`, { method: 'POST', body: JSON.stringify({ status: 'verified' }) }); await onRefresh(); }}>Verify</button>
                      <button type="button" className="erp-btn erp-btn-danger erp-btn-sm" onClick={async () => { await hrmsFetch(`/tax-declarations/${t.id}/review`, { method: 'POST', body: JSON.stringify({ status: 'rejected' }) }); await onRefresh(); }}>Reject</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      <section className="erp-card">
        <div className="erp-card-head">
          <span>Full & Final (F&F) Exit Settlements</span>
        </div>
        <div className="erp-card-body hrms-stack">
          <form className="hrms-inline-form" onSubmit={saveFnf}>
            <select className="erp-select" value={fnfEmpId || employees[0]?.id || ''} onChange={(e) => setFnfEmpId(e.target.value)}>
              {employees.map((e) => <option key={e.id} value={e.id}>{e.fullName}</option>)}
            </select>
            <input type="date" className="erp-input" value={resDate} onChange={(e) => setResDate(e.target.value)} />
            <input type="date" className="erp-input" value={lwd} onChange={(e) => setLwd(e.target.value)} />
            <input type="number" className="erp-input" placeholder="Leave Encashment (INR)" value={encash} onChange={(e) => setEncash(e.target.value)} />
            <input type="number" className="erp-input" placeholder="Recoveries (INR)" value={recov} onChange={(e) => setRecov(e.target.value)} />
            <button type="submit" className="erp-btn erp-btn-primary">Save F&F</button>
          </form>
          <div className="erp-table-wrap">
            <table className="erp-table">
              <thead><tr><th>Employee</th><th>Resignation</th><th>LWD</th><th>Encashment</th><th>Recoveries</th><th>Net Settlement</th><th>Status</th></tr></thead>
              <tbody>
                {fnfList.map((f) => (
                  <tr key={f.id}>
                    <td><strong>{f.fullName}</strong></td>
                    <td>{f.resignationDate}</td>
                    <td>{f.lastWorkingDay}</td>
                    <td>{formatInrPaise(f.leaveEncashmentPaise)}</td>
                    <td>{formatInrPaise(f.recoveriesPaise)}</td>
                    <td><strong>{formatInrPaise(f.netSettlementPaise)}</strong></td>
                    <td><span className="erp-badge erp-badge-amber">{f.clearanceStatus}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </section>
    </div>
  );
}

export function ExpensesAndLoansSection({
  employees,
  expenses,
  loans,
  onRefresh,
  onMessage,
}: {
  employees: Employee[];
  expenses: ExpenseClaim[];
  loans: LoanAdvance[];
  onRefresh: () => Promise<void>;
  onMessage: (m: string) => void;
}) {
  const [empId, setEmpId] = useState(employees[0]?.id ?? '');
  const [claimDate, setClaimDate] = useState(new Date().toISOString().slice(0, 10));
  const [category, setCategory] = useState('Site Travel');
  const [amount, setAmount] = useState('');
  const [desc, setDesc] = useState('');

  const [loanEmpId, setLoanEmpId] = useState(employees[0]?.id ?? '');
  const [loanKind, setLoanKind] = useState<'salary_advance' | 'loan'>('salary_advance');
  const [principal, setPrincipal] = useState('');
  const [tenure, setTenure] = useState('3');
  const [loanReason, setLoanReason] = useState('');

  async function submitClaim(ev: React.FormEvent) {
    ev.preventDefault();
    try {
      await hrmsFetch('/expenses', {
        method: 'POST',
        body: JSON.stringify({
          employeeId: empId || employees[0]?.id,
          claimDate,
          category,
          amountPaise: rupeesToPaise(amount),
          description: desc,
        }),
      });
      setAmount('');
      setDesc('');
      onMessage('Expense claim submitted');
      await onRefresh();
    } catch (err) {
      onMessage((err as Error).message);
    }
  }

  async function submitLoan(ev: React.FormEvent) {
    ev.preventDefault();
    try {
      await hrmsFetch('/loans', {
        method: 'POST',
        body: JSON.stringify({
          employeeId: loanEmpId || employees[0]?.id,
          kind: loanKind,
          principalPaise: rupeesToPaise(principal),
          tenureMonths: parseWholeNumber(tenure || '3', 'Tenure'),
          reason: loanReason,
        }),
      });
      setPrincipal('');
      setLoanReason('');
      onMessage('Advance/loan request submitted');
      await onRefresh();
    } catch (err) {
      onMessage((err as Error).message);
    }
  }

  return (
    <div className="hrms-stack">
      <section className="erp-card">
        <div className="erp-card-head">
          <span>Employee Expense Claims ({expenses.length})</span>
        </div>
        <div className="erp-card-body hrms-stack">
          <form className="hrms-inline-form" onSubmit={submitClaim}>
            <select className="erp-select" value={empId || employees[0]?.id || ''} onChange={(e) => setEmpId(e.target.value)}>
              {employees.map((e) => <option key={e.id} value={e.id}>{e.fullName}</option>)}
            </select>
            <input type="date" className="erp-input" value={claimDate} onChange={(e) => setClaimDate(e.target.value)} />
            <input className="erp-input" value={category} onChange={(e) => setCategory(e.target.value)} placeholder="Category" />
            <input required type="number" className="erp-input" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="Amount (INR)" />
            <input className="erp-input" value={desc} onChange={(e) => setDesc(e.target.value)} placeholder="Description" />
            <button type="submit" className="erp-btn erp-btn-primary">Submit Claim</button>
          </form>
          <div className="erp-table-wrap">
            <table className="erp-table">
              <thead><tr><th>Date</th><th>Employee</th><th>Category</th><th>Amount</th><th>Description</th><th>Status</th><th>Actions</th></tr></thead>
              <tbody>
                {expenses.map((x) => (
                  <tr key={x.id}>
                    <td>{x.claimDate}</td>
                    <td><strong>{x.employeeName}</strong></td>
                    <td>{x.category}</td>
                    <td><strong>{formatInrPaise(x.amountPaise)}</strong></td>
                    <td>{x.description || '—'}</td>
                    <td><span className={`erp-badge ${x.status === 'reimbursed' || x.status === 'approved' ? 'erp-badge-green' : x.status === 'rejected' ? 'erp-badge-red' : 'erp-badge-amber'}`}>{x.status}</span></td>
                    <td className="hrms-actions-cell">
                      {x.status === 'submitted' && (
                        <>
                          <button type="button" className="erp-btn erp-btn-success erp-btn-sm" onClick={async () => { await hrmsFetch(`/expenses/${x.id}/review`, { method: 'POST', body: JSON.stringify({ status: 'approved' }) }); await onRefresh(); }}>Approve</button>
                          <button type="button" className="erp-btn erp-btn-danger erp-btn-sm" onClick={async () => { await hrmsFetch(`/expenses/${x.id}/review`, { method: 'POST', body: JSON.stringify({ status: 'rejected' }) }); await onRefresh(); }}>Reject</button>
                        </>
                      )}
                      {x.status === 'approved' && (
                        <button type="button" className="erp-btn erp-btn-primary erp-btn-sm" onClick={async () => { await hrmsFetch(`/expenses/${x.id}/review`, { method: 'POST', body: JSON.stringify({ status: 'reimbursed' }) }); await onRefresh(); }}>Mark Reimbursed</button>
                      )}
                      <button type="button" className="erp-btn erp-btn-danger erp-btn-sm" onClick={async () => { await hrmsFetch(`/expenses/${x.id}`, { method: 'DELETE' }); await onRefresh(); }}>Delete</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      <section className="erp-card">
        <div className="erp-card-head">
          <span>Loans & Salary Advances ({loans.length})</span>
        </div>
        <div className="erp-card-body hrms-stack">
          <form className="hrms-inline-form" onSubmit={submitLoan}>
            <select className="erp-select" value={loanEmpId || employees[0]?.id || ''} onChange={(e) => setLoanEmpId(e.target.value)}>
              {employees.map((e) => <option key={e.id} value={e.id}>{e.fullName}</option>)}
            </select>
            <select className="erp-select" value={loanKind} onChange={(e) => setLoanKind(e.target.value as 'salary_advance' | 'loan')}>
              <option value="salary_advance">Salary Advance</option>
              <option value="loan">Staff Loan</option>
            </select>
            <input required type="number" className="erp-input" value={principal} onChange={(e) => setPrincipal(e.target.value)} placeholder="Principal (INR)" />
            <input type="number" min="1" className="erp-input" value={tenure} onChange={(e) => setTenure(e.target.value)} placeholder="Months" />
            <input className="erp-input" value={loanReason} onChange={(e) => setLoanReason(e.target.value)} placeholder="Reason" />
            <button type="submit" className="erp-btn erp-btn-primary">Apply</button>
          </form>
          <div className="erp-table-wrap">
            <table className="erp-table">
              <thead><tr><th>Employee</th><th>Type</th><th>Principal</th><th>EMI</th><th>Tenure</th><th>Status</th><th>Actions</th></tr></thead>
              <tbody>
                {loans.map((l) => (
                  <tr key={l.id}>
                    <td><strong>{l.fullName}</strong></td>
                    <td>{l.kind.replace('_', ' ')}</td>
                    <td>{formatInrPaise(l.principalPaise)}</td>
                    <td>{formatInrPaise(l.emiPaise)}/mo</td>
                    <td>{l.tenureMonths} mo</td>
                    <td><span className={`erp-badge ${l.status === 'approved' || l.status === 'active' ? 'erp-badge-green' : l.status === 'rejected' ? 'erp-badge-red' : 'erp-badge-amber'}`}>{l.status}</span></td>
                    <td className="hrms-actions-cell">
                      {l.status === 'pending' && (
                        <>
                          <button type="button" className="erp-btn erp-btn-success erp-btn-sm" onClick={async () => { await hrmsFetch(`/loans/${l.id}/review`, { method: 'POST', body: JSON.stringify({ status: 'approved' }) }); await onRefresh(); }}>Approve</button>
                          <button type="button" className="erp-btn erp-btn-danger erp-btn-sm" onClick={async () => { await hrmsFetch(`/loans/${l.id}/review`, { method: 'POST', body: JSON.stringify({ status: 'rejected' }) }); await onRefresh(); }}>Reject</button>
                        </>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </section>
    </div>
  );
}

export function PmsSection({
  employees,
  performance,
  cycles,
  goals,
  appraisals,
  onRefresh,
  onMessage,
}: {
  employees: Employee[];
  performance: PerfRow[];
  cycles: AppraisalCycle[];
  goals: AppraisalGoal[];
  appraisals: AppraisalRow[];
  onRefresh: () => Promise<void>;
  onMessage: (m: string) => void;
}) {
  const [cycleName, setCycleName] = useState('');
  const [cycleStart, setCycleStart] = useState(new Date().toISOString().slice(0, 10));
  const [cycleEnd, setCycleEnd] = useState(new Date().toISOString().slice(0, 10));

  const [goalCycleId, setGoalCycleId] = useState(cycles[0]?.id ?? '');
  const [goalEmpId, setGoalEmpId] = useState(employees[0]?.id ?? '');
  const [goalTitle, setGoalTitle] = useState('');
  const [goalTarget, setGoalTarget] = useState('');

  async function addCycle(ev: React.FormEvent) {
    ev.preventDefault();
    await hrmsFetch('/appraisal-cycles', { method: 'POST', body: JSON.stringify({ name: cycleName, startDate: cycleStart, endDate: cycleEnd }) });
    setCycleName('');
    onMessage('Appraisal cycle created');
    await onRefresh();
  }

  async function addGoal(ev: React.FormEvent) {
    ev.preventDefault();
    const cid = goalCycleId || cycles[0]?.id;
    if (!cid) return onMessage('Create an appraisal cycle first');
    await hrmsFetch('/appraisal-goals', {
      method: 'POST',
      body: JSON.stringify({ cycleId: cid, employeeId: goalEmpId || employees[0]?.id, title: goalTitle, metricTarget: goalTarget }),
    });
    setGoalTitle('');
    setGoalTarget('');
    onMessage('OKR goal added');
    await onRefresh();
  }

  return (
    <div className="hrms-stack">
      <section className="erp-card">
        <div className="erp-card-head">
          <span>Operational Schedule Accountability (From Projects)</span>
        </div>
        <div className="erp-table-wrap">
          <table className="erp-table">
            <thead><tr><th>Code</th><th>Employee</th><th>Dept</th><th>Assigned</th><th>Completed</th><th>Overdue</th><th>Exec Delays</th><th>External Delays</th></tr></thead>
            <tbody>
              {performance.map((p) => (
                <tr key={p.employeeId}>
                  <td className="erp-mono">{p.employeeCode}</td>
                  <td><strong>{p.fullName}</strong></td>
                  <td>{p.departmentName || '—'}</td>
                  <td>{p.activitiesAssigned}</td>
                  <td><span className="erp-badge erp-badge-green">{p.activitiesCompleted}</span></td>
                  <td><span className={`erp-badge ${p.overdueActivities > 0 ? 'erp-badge-red' : 'erp-badge-gray'}`}>{p.overdueActivities}</span></td>
                  <td>{p.employeeAttributedDelays}</td>
                  <td>{p.externalDependencyDelays}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="erp-card">
        <div className="erp-card-head">
          <span>Appraisal Cycles & OKR Goals</span>
        </div>
        <div className="erp-card-body hrms-stack">
          <form className="hrms-inline-form" onSubmit={addCycle}>
            <input required className="erp-input" placeholder="Cycle Name (e.g. FY 2026-27 Mid-Year)" value={cycleName} onChange={(e) => setCycleName(e.target.value)} />
            <input type="date" className="erp-input" value={cycleStart} onChange={(e) => setCycleStart(e.target.value)} />
            <input type="date" className="erp-input" value={cycleEnd} onChange={(e) => setCycleEnd(e.target.value)} />
            <button type="submit" className="erp-btn erp-btn-primary">Create Cycle</button>
          </form>

          <form className="hrms-inline-form" onSubmit={addGoal}>
            <select className="erp-select" value={goalCycleId || cycles[0]?.id || ''} onChange={(e) => setGoalCycleId(e.target.value)}>
              {cycles.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
            <select className="erp-select" value={goalEmpId || employees[0]?.id || ''} onChange={(e) => setGoalEmpId(e.target.value)}>
              {employees.map((e) => <option key={e.id} value={e.id}>{e.fullName}</option>)}
            </select>
            <input required className="erp-input" placeholder="Goal / OKR Title" value={goalTitle} onChange={(e) => setGoalTitle(e.target.value)} />
            <input className="erp-input" placeholder="Metric Target" value={goalTarget} onChange={(e) => setGoalTarget(e.target.value)} />
            <button type="submit" className="erp-btn erp-btn-primary">Add Goal</button>
          </form>

          <div className="erp-table-wrap">
            <table className="erp-table">
              <thead><tr><th>Cycle</th><th>Employee</th><th>Goal</th><th>Target</th><th>Progress</th><th>Status</th></tr></thead>
              <tbody>
                {goals.map((g) => (
                  <tr key={g.id}>
                    <td>{g.cycleName}</td>
                    <td><strong>{g.employeeName}</strong></td>
                    <td>{g.title}</td>
                    <td>{g.metricTarget || '—'}</td>
                    <td style={{ minWidth: 120 }}>
                      <div className="hrms-progress-track"><div className="hrms-progress-fill" style={{ width: `${g.progressPct}%` }} /></div>
                      <div className="erp-sub" style={{ margin: '2px 0 0' }}>{g.progressPct}%</div>
                    </td>
                    <td><span className="erp-badge erp-badge-blue">{g.status.replace('_', ' ')}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {appraisals.length > 0 && (
            <div className="erp-table-wrap">
              <table className="erp-table">
                <thead><tr><th>Cycle</th><th>Employee</th><th>Self Rating</th><th>Manager Rating</th><th>Final</th><th>Increment %</th><th>Status</th></tr></thead>
                <tbody>
                  {appraisals.map((a) => (
                    <tr key={a.id}>
                      <td>{a.cycleName}</td>
                      <td><strong>{a.fullName}</strong></td>
                      <td>{a.selfRating ?? '—'}</td>
                      <td>{a.managerRating ?? '—'}</td>
                      <td>{a.finalRating ?? '—'}</td>
                      <td>{a.incrementPct}%</td>
                      <td><span className="erp-badge erp-badge-green">{a.status}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}

export function AssetsAndHelpdeskSection({
  mode,
  employees,
  assets,
  tickets,
  onRefresh,
  onMessage,
}: {
  mode: 'assets' | 'helpdesk';
  employees: Employee[];
  assets: AssetItem[];
  tickets: HelpdeskTicket[];
  onRefresh: () => Promise<void>;
  onMessage: (m: string) => void;
}) {
  const [tag, setTag] = useState('');
  const [category, setCategory] = useState('Laptop');
  const [name, setName] = useState('');
  const [assignedTo, setAssignedTo] = useState('');

  const [tEmpId, setTEmpId] = useState(employees[0]?.id ?? '');
  const [tCat, setTCat] = useState('Payroll & Payslip');
  const [tPriority, setTPriority] = useState('medium');
  const [tSubject, setTSubject] = useState('');

  if (mode === 'assets') {
    return (
      <section className="erp-card">
        <div className="erp-card-head">
          <span>Company Assets Register ({assets.length})</span>
        </div>
        <div className="erp-card-body hrms-stack">
          <form
            className="hrms-inline-form"
            onSubmit={async (ev) => {
              ev.preventDefault();
              await hrmsFetch('/assets', {
                method: 'POST',
                body: JSON.stringify({ assetTag: tag, category, name, assignedToEmployeeId: assignedTo || null }),
              });
              setTag('');
              setName('');
              onMessage('Asset saved');
              await onRefresh();
            }}
          >
            <input required className="erp-input" placeholder="Tag (e.g. TPS-LAP-01)" value={tag} onChange={(e) => setTag(e.target.value)} />
            <input required className="erp-input" placeholder="Category" value={category} onChange={(e) => setCategory(e.target.value)} />
            <input required className="erp-input" placeholder="Model / Name" value={name} onChange={(e) => setName(e.target.value)} />
            <select className="erp-select" value={assignedTo} onChange={(e) => setAssignedTo(e.target.value)}>
              <option value="">Unassigned (In Store)</option>
              {employees.map((e) => <option key={e.id} value={e.id}>{e.fullName}</option>)}
            </select>
            <button type="submit" className="erp-btn erp-btn-primary">Save Asset</button>
          </form>
          <div className="erp-table-wrap">
            <table className="erp-table">
              <thead><tr><th>Tag</th><th>Category</th><th>Asset Name</th><th>Assigned To</th><th>Status</th><th>Actions</th></tr></thead>
              <tbody>
                {assets.map((a) => (
                  <tr key={a.id}>
                    <td className="erp-mono">{a.assetTag}</td>
                    <td>{a.category}</td>
                    <td><strong>{a.name}</strong></td>
                    <td>{a.assignedToName || 'In Store'}</td>
                    <td><span className={`erp-badge ${a.status === 'assigned' ? 'erp-badge-blue' : 'erp-badge-green'}`}>{a.status}</span></td>
                    <td><button type="button" className="erp-btn erp-btn-danger erp-btn-sm" onClick={async () => { await hrmsFetch(`/assets/${a.id}`, { method: 'DELETE' }); await onRefresh(); }}>Delete</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className="erp-card">
      <div className="erp-card-head">
        <span>HR Helpdesk Tickets ({tickets.length})</span>
      </div>
      <div className="erp-card-body hrms-stack">
        <form
          className="hrms-inline-form"
          onSubmit={async (ev) => {
            ev.preventDefault();
            await hrmsFetch('/helpdesk', {
              method: 'POST',
              body: JSON.stringify({ employeeId: tEmpId || employees[0]?.id, category: tCat, priority: tPriority, subject: tSubject }),
            });
            setTSubject('');
            onMessage('Helpdesk ticket raised');
            await onRefresh();
          }}
        >
          <select className="erp-select" value={tEmpId || employees[0]?.id || ''} onChange={(e) => setTEmpId(e.target.value)}>
            {employees.map((e) => <option key={e.id} value={e.id}>{e.fullName}</option>)}
          </select>
          <input className="erp-input" value={tCat} onChange={(e) => setTCat(e.target.value)} placeholder="Category" />
          <select className="erp-select" value={tPriority} onChange={(e) => setTPriority(e.target.value)}>
            <option value="low">Low</option>
            <option value="medium">Medium</option>
            <option value="high">High</option>
            <option value="urgent">Urgent</option>
          </select>
          <input required className="erp-input" placeholder="Subject" value={tSubject} onChange={(e) => setTSubject(e.target.value)} />
          <button type="submit" className="erp-btn erp-btn-primary">Create Ticket</button>
        </form>
        <div className="erp-table-wrap">
          <table className="erp-table">
            <thead><tr><th>Ticket #</th><th>Employee</th><th>Category</th><th>Subject</th><th>Priority</th><th>Status</th><th>Actions</th></tr></thead>
            <tbody>
              {tickets.map((t) => (
                <tr key={t.id}>
                  <td className="erp-mono">{t.ticketNumber}</td>
                  <td><strong>{t.employeeName}</strong></td>
                  <td>{t.category}</td>
                  <td>{t.subject}</td>
                  <td><span className={`erp-badge ${t.priority === 'urgent' || t.priority === 'high' ? 'erp-badge-red' : 'erp-badge-gray'}`}>{t.priority}</span></td>
                  <td><span className={`erp-badge ${t.status === 'resolved' || t.status === 'closed' ? 'erp-badge-green' : 'erp-badge-amber'}`}>{t.status}</span></td>
                  <td className="hrms-actions-cell">
                    {t.status !== 'resolved' && (
                      <button type="button" className="erp-btn erp-btn-success erp-btn-sm" onClick={async () => { await hrmsFetch(`/helpdesk/${t.id}`, { method: 'PATCH', body: JSON.stringify({ status: 'resolved' }) }); await onRefresh(); }}>Resolve</button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}

export function AnnouncementsAndSettingsSection({
  mode,
  announcements,
  settings,
  onRefresh,
  onMessage,
}: {
  mode: 'announcements' | 'settings';
  announcements: AnnouncementItem[];
  settings: HrmsSettings | null;
  onRefresh: () => Promise<void>;
  onMessage: (m: string) => void;
}) {
  const [title, setTitle] = useState('');
  const [category, setCategory] = useState('notice');
  const [priority, setPriority] = useState('normal');
  const [body, setBody] = useState('');
  const [isPinned, setIsPinned] = useState(false);

  const [companyName, setCompanyName] = useState(settings?.companyDisplayName ?? '');
  const [pfEr, setPfEr] = useState(settings?.pfEmployerPct ?? '12');
  const [pfEe, setPfEe] = useState(settings?.pfEmployeePct ?? '12');
  const [workingDays, setWorkingDays] = useState(String(settings?.workingDaysPerMonth ?? 26));

  if (mode === 'announcements') {
    return (
      <section className="erp-card">
        <div className="erp-card-head">
          <span>Policies, Circulars & Notices ({announcements.length})</span>
        </div>
        <div className="erp-card-body hrms-stack">
          <form
            className="hrms-form-panel"
            onSubmit={async (ev) => {
              ev.preventDefault();
              await hrmsFetch('/announcements', { method: 'POST', body: JSON.stringify({ title, category, priority, body, isPinned }) });
              setTitle('');
              setBody('');
              onMessage('Notice published');
              await onRefresh();
            }}
          >
            <div className="hrms-inline-form" style={{ background: 'transparent', border: 'none', padding: 0 }}>
              <input required className="erp-input" placeholder="Notice title" value={title} onChange={(e) => setTitle(e.target.value)} />
              <select className="erp-select" value={category} onChange={(e) => setCategory(e.target.value)}>
                <option value="notice">Notice</option>
                <option value="policy">Policy</option>
                <option value="circular">Circular</option>
                <option value="event">Event</option>
              </select>
              <select className="erp-select" value={priority} onChange={(e) => setPriority(e.target.value)}>
                <option value="normal">Normal</option>
                <option value="important">Important</option>
                <option value="urgent">Urgent</option>
              </select>
              <label className="hrms-check"><input type="checkbox" checked={isPinned} onChange={(e) => setIsPinned(e.target.checked)} /> Pin</label>
            </div>
            <textarea required className="erp-input" rows={3} placeholder="Notice details..." value={body} onChange={(e) => setBody(e.target.value)} />
            <div className="hrms-form-actions"><button type="submit" className="erp-btn erp-btn-primary">Publish Notice</button></div>
          </form>

          <div className="hrms-notice-list">
            {announcements.map((a) => (
              <div key={a.id} className={`hrms-notice-item ${a.isPinned ? 'is-pinned' : ''}`}>
                <div className="hrms-section-head">
                  <div>
                    <strong>{a.title}</strong>
                    <div className="hrms-inline-actions" style={{ marginTop: 4 }}>
                      <span className="erp-badge erp-badge-blue">{a.category}</span>
                      <span className={`erp-badge ${a.priority === 'urgent' ? 'erp-badge-red' : a.priority === 'important' ? 'erp-badge-amber' : 'erp-badge-gray'}`}>{a.priority}</span>
                      <span className="erp-sub" style={{ margin: 0 }}>{a.createdAt.slice(0, 10)}</span>
                    </div>
                  </div>
                  <button type="button" className="erp-btn erp-btn-danger erp-btn-sm" onClick={async () => { await hrmsFetch(`/announcements/${a.id}`, { method: 'DELETE' }); await onRefresh(); }}>Delete</button>
                </div>
                <p>{a.body}</p>
              </div>
            ))}
          </div>
        </div>
      </section>
    );
  }

  return (
    <div className="hrms-stack">
      <section className="erp-card">
        <div className="erp-card-head">
          <span>HRMS Statutory &amp; Policy Settings</span>
        </div>
        <div className="erp-card-body">
          <form
            className="hrms-form-panel"
            onSubmit={async (ev) => {
              ev.preventDefault();
              try {
                await hrmsFetch('/settings', {
                  method: 'POST',
                  body: JSON.stringify({
                    companyDisplayName: companyName,
                    pfEmployerPct: pfEr,
                    pfEmployeePct: pfEe,
                    workingDaysPerMonth: parseWholeNumber(workingDays || '26', 'Working Days'),
                  }),
                });
                onMessage('HRMS settings saved');
                await onRefresh();
              } catch (err) {
                onMessage((err as Error).message || 'Could not save HRMS settings');
              }
            }}
          >
            <div className="hrms-form-grid">
              <label><span>Company Display Name</span><input className="erp-input" value={companyName} onChange={(e) => setCompanyName(e.target.value)} /></label>
              <label><span>Employer PF %</span><input type="number" step="0.01" className="erp-input" value={pfEr} onChange={(e) => setPfEr(e.target.value)} /></label>
              <label><span>Employee PF %</span><input type="number" step="0.01" className="erp-input" value={pfEe} onChange={(e) => setPfEe(e.target.value)} /></label>
              <label><span>Working Days / Month</span><input type="number" className="erp-input" value={workingDays} onChange={(e) => setWorkingDays(e.target.value)} /></label>
            </div>
            <div className="hrms-form-actions"><button type="submit" className="erp-btn erp-btn-primary">Save Settings</button></div>
          </form>
        </div>
      </section>

      <section className="erp-card">
        <div className="erp-card-head">
          <div>
            <span>Access, Roles &amp; Employee Visibility</span>
            <span className="erp-sub" style={{ marginLeft: 10 }}>Single source of truth synced with Settings → Roles &amp; Permissions</span>
          </div>
          <div className="hrms-inline-actions">
            <a href="/settings/people" className="erp-btn erp-btn-sm">Manage People &amp; Invites</a>
            <a href="/settings/roles" className="erp-btn erp-btn-primary erp-btn-sm">Edit Roles &amp; Permissions</a>
          </div>
        </div>
        <div className="erp-table-wrap">
          <table className="erp-table">
            <thead>
              <tr>
                <th>Role</th>
                <th>What they see by default</th>
                <th>Payroll &amp; Salary PII</th>
                <th>Manage Users &amp; Roles</th>
              </tr>
            </thead>
            <tbody>
              <tr><td><strong>Site Team / Engineer</strong></td><td>Projects, Site Controls, Daily Reports, DPR, Purchase Orders, Documents</td><td><span className="erp-badge erp-badge-gray">Hidden</span></td><td>No</td></tr>
              <tr><td><strong>Designer</strong></td><td>Dashboard, Projects, Design, Drawings, Client Actions, Documents</td><td><span className="erp-badge erp-badge-gray">Hidden</span></td><td>No</td></tr>
              <tr><td><strong>Sales</strong></td><td>Dashboard, CRM Pipeline, Leads, Estimation</td><td><span className="erp-badge erp-badge-gray">Hidden</span></td><td>No</td></tr>
              <tr><td><strong>Project Manager</strong></td><td>Projects, BOQ, Schedule, Site, Purchase Orders, Vendors</td><td><span className="erp-badge erp-badge-gray">Hidden</span></td><td>No</td></tr>
              <tr><td><strong>Procurement</strong></td><td>Projects, Purchase Orders, Vendors, Stock, Payments</td><td><span className="erp-badge erp-badge-gray">Hidden</span></td><td>No</td></tr>
              <tr><td><strong>Finance / Accountant</strong></td><td>Projects, Bills, Payments, Reports, Tax, Client Billing, Payroll</td><td><span className="erp-badge erp-badge-green">Allowed</span></td><td>No</td></tr>
              <tr><td><strong>Administrator</strong></td><td>All modules (Sales, Projects, Procurement, Site, Money, Reports, HRMS, Settings)</td><td><span className="erp-badge erp-badge-amber">Via grant</span></td><td>Yes</td></tr>
              <tr><td><strong>Director</strong></td><td>All modules + Approvals, PO/Payment approval, Client decisions, Payroll</td><td><span className="erp-badge erp-badge-green">Allowed</span></td><td>Yes</td></tr>
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
