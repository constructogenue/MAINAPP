'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  AssetsAndHelpdeskSection,
  AnnouncementsAndSettingsSection,
  ExpensesAndLoansSection,
  PayrollSection,
  PmsSection,
  TaxAndFnfSection,
} from './components/PayrollAndOps';
import {
  DirectorySection,
  DocumentsSection,
  HrmsDashboardSection,
  LettersSection,
  OnboardingSection,
  OrgChartSection,
} from './components/OverviewAndPeople';
import {
  AttendanceSection,
  LeavesAndCompOffSection,
  ShiftsAndHolidaysSection,
} from './components/TimeAndLeave';
import {
  hrmsFetch,
  type AbsentRow,
  type AnnouncementItem,
  type AppraisalCycle,
  type AppraisalGoal,
  type AppraisalRow,
  type AssetItem,
  type AttendanceRow,
  type CompOffReq,
  type DashboardKpis,
  type Department,
  type Employee,
  type EmployeeDoc,
  type ExpenseClaim,
  type FnfSettlement,
  type HelpdeskTicket,
  type HolidayItem,
  type HrLetter,
  type HrmsSettings,
  type HrmsTab,
  type LeaveBalance,
  type LeaveReq,
  type LeaveType,
  type LoanAdvance,
  type MonthlyAttendanceData,
  type OnboardingTask,
  type PayrollAdjustment,
  type PayslipRow,
  type PerfRow,
  type SalaryStructure,
  type ShiftItem,
  type TaxDeclaration,
} from './types';

const NAV_GROUPS: Array<{ label: string; items: Array<{ id: HrmsTab; label: string }> }> = [
  {
    label: 'Overview',
    items: [{ id: 'dashboard', label: 'HRMS Dashboard' }],
  },
  {
    label: 'People & Lifecycle',
    items: [
      { id: 'directory', label: 'Directory & Depts' },
      { id: 'org_chart', label: 'Org Chart' },
      { id: 'onboarding', label: 'Onboarding & Exit' },
      { id: 'documents', label: 'Documents & KYC' },
      { id: 'letters', label: 'HR Letters' },
    ],
  },
  {
    label: 'Time & Leave',
    items: [
      { id: 'attendance', label: 'Attendance & Register' },
      { id: 'shifts_holidays', label: 'Shifts & Holidays' },
      { id: 'leaves', label: 'Leaves & Comp-Off' },
    ],
  },
  {
    label: 'Payroll & Statutory',
    items: [
      { id: 'payroll', label: 'Salary & Payslips' },
      { id: 'tax_fnf', label: 'Tax, PF ECR & F&F' },
      { id: 'expenses_loans', label: 'Expenses & Loans' },
    ],
  },
  {
    label: 'Performance & Ops',
    items: [
      { id: 'pms', label: 'Performance & OKRs' },
      { id: 'assets', label: 'Company Assets' },
      { id: 'helpdesk', label: 'HR Helpdesk' },
    ],
  },
  {
    label: 'Configuration',
    items: [
      { id: 'announcements', label: 'Notices & Policies' },
      { id: 'settings', label: 'HRMS Settings' },
    ],
  },
];

export default function HrmsPage() {
  const [tab, setTab] = useState<HrmsTab>('dashboard');
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState('');
  const [absentDate, setAbsentDate] = useState(new Date().toISOString().slice(0, 10));
  const [periodYm, setPeriodYm] = useState(new Date().toISOString().slice(0, 7));

  const [kpis, setKpis] = useState<DashboardKpis | null>(null);
  const [absentRows, setAbsentRows] = useState<AbsentRow[]>([]);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [onboardingTasks, setOnboardingTasks] = useState<OnboardingTask[]>([]);
  const [docs, setDocs] = useState<EmployeeDoc[]>([]);
  const [letters, setLetters] = useState<HrLetter[]>([]);
  const [shifts, setShifts] = useState<ShiftItem[]>([]);
  const [holidays, setHolidays] = useState<HolidayItem[]>([]);
  const [leaveTypes, setLeaveTypes] = useState<LeaveType[]>([]);
  const [leaveBalances, setLeaveBalances] = useState<LeaveBalance[]>([]);
  const [leaves, setLeaves] = useState<LeaveReq[]>([]);
  const [compOffs, setCompOffs] = useState<CompOffReq[]>([]);
  const [attendance, setAttendance] = useState<AttendanceRow[]>([]);
  const [monthlyAtt, setMonthlyAtt] = useState<MonthlyAttendanceData | null>(null);
  const [salaryStructures, setSalaryStructures] = useState<SalaryStructure[]>([]);
  const [adjustments, setAdjustments] = useState<PayrollAdjustment[]>([]);
  const [payslips, setPayslips] = useState<PayslipRow[]>([]);
  const [taxDeclarations, setTaxDeclarations] = useState<TaxDeclaration[]>([]);
  const [fnfList, setFnfList] = useState<FnfSettlement[]>([]);
  const [expenses, setExpenses] = useState<ExpenseClaim[]>([]);
  const [loans, setLoans] = useState<LoanAdvance[]>([]);
  const [performance, setPerformance] = useState<PerfRow[]>([]);
  const [cycles, setCycles] = useState<AppraisalCycle[]>([]);
  const [goals, setGoals] = useState<AppraisalGoal[]>([]);
  const [appraisals, setAppraisals] = useState<AppraisalRow[]>([]);
  const [assets, setAssets] = useState<AssetItem[]>([]);
  const [tickets, setTickets] = useState<HelpdeskTicket[]>([]);
  const [announcements, setAnnouncements] = useState<AnnouncementItem[]>([]);
  const [settings, setSettings] = useState<HrmsSettings | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const data = await hrmsFetch<{
        kpis: DashboardKpis;
        absentRows: AbsentRow[];
        departments: Department[];
        employees: Employee[];
        onboardingTasks: OnboardingTask[];
        documents: EmployeeDoc[];
        letters: HrLetter[];
        shifts: ShiftItem[];
        holidays: HolidayItem[];
        leaveTypes: LeaveType[];
        leaveBalances: LeaveBalance[];
        leaves: LeaveReq[];
        compOffs: CompOffReq[];
        attendance: AttendanceRow[];
        monthlyAttendance: MonthlyAttendanceData;
        salaryStructures: SalaryStructure[];
        payrollAdjustments: PayrollAdjustment[];
        payslips: PayslipRow[];
        taxDeclarations: TaxDeclaration[];
        fnfSettlements: FnfSettlement[];
        expenses: ExpenseClaim[];
        loans: LoanAdvance[];
        performance: PerfRow[];
        appraisalCycles: AppraisalCycle[];
        appraisalGoals: AppraisalGoal[];
        appraisals: AppraisalRow[];
        assets: AssetItem[];
        helpdesk: HelpdeskTicket[];
        announcements: AnnouncementItem[];
        settings: HrmsSettings;
      }>(`/bootstrap?date=${encodeURIComponent(absentDate)}&periodYm=${encodeURIComponent(periodYm)}`);

      setKpis(data.kpis);
      setAbsentRows(data.absentRows ?? []);
      setDepartments(data.departments ?? []);
      setEmployees(data.employees ?? []);
      setOnboardingTasks(data.onboardingTasks ?? []);
      setDocs(data.documents ?? []);
      setLetters(data.letters ?? []);
      setShifts(data.shifts ?? []);
      setHolidays(data.holidays ?? []);
      setLeaveTypes(data.leaveTypes ?? []);
      setLeaveBalances(data.leaveBalances ?? []);
      setLeaves(data.leaves ?? []);
      setCompOffs(data.compOffs ?? []);
      setAttendance(data.attendance ?? []);
      setMonthlyAtt(data.monthlyAttendance);
      setSalaryStructures(data.salaryStructures ?? []);
      setAdjustments(data.payrollAdjustments ?? []);
      setPayslips(data.payslips ?? []);
      setTaxDeclarations(data.taxDeclarations ?? []);
      setFnfList(data.fnfSettlements ?? []);
      setExpenses(data.expenses ?? []);
      setLoans(data.loans ?? []);
      setPerformance(data.performance ?? []);
      setCycles(data.appraisalCycles ?? []);
      setGoals(data.appraisalGoals ?? []);
      setAppraisals(data.appraisals ?? []);
      setAssets(data.assets ?? []);
      setTickets(data.helpdesk ?? []);
      setAnnouncements(data.announcements ?? []);
      setSettings(data.settings);
    } catch (err) {
      setMsg((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, [absentDate, periodYm]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  function badgeFor(id: HrmsTab): number {
    if (id === 'leaves') return (kpis?.approvals.pendingLeaves ?? 0) + (kpis?.approvals.pendingCompOffs ?? 0);
    if (id === 'expenses_loans') return (kpis?.approvals.pendingExpenses ?? 0) + (kpis?.approvals.pendingLoans ?? 0);
    if (id === 'documents') return kpis?.operations.unverifiedDocs ?? 0;
    if (id === 'helpdesk') return kpis?.operations.openTickets ?? 0;
    return 0;
  }

  return (
    <div className="erp-page hrms-shell-page">
      <div className="erp-head">
        <div>
          <span className="hrms-eyebrow">People · Time · Payroll · Compliance</span>
          <h1 className="erp-title">HRMS & Workforce Suite</h1>
          <p className="erp-sub">
            {settings?.companyDisplayName || 'The Parallel Space Private Limited'} · {employees.length} employees · {departments.length} departments
          </p>
        </div>
        <div className="erp-actions">
          <button type="button" className="erp-btn" onClick={() => void loadAll()} disabled={loading}>
            {loading ? 'Refreshing...' : 'Refresh'}
          </button>
        </div>
      </div>

      {msg && (
        <div className="erp-notice" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span>{msg}</span>
          <button type="button" className="erp-btn erp-btn-sm" onClick={() => setMsg('')}>Dismiss</button>
        </div>
      )}

      <div className="hrms-layout">
        <aside className="hrms-sidebar" aria-label="HRMS sections">
          {NAV_GROUPS.map((group) => (
            <div key={group.label} className="hrms-nav-group">
              <div className="hrms-nav-group-label">{group.label}</div>
              {group.items.map((item) => {
                const count = badgeFor(item.id);
                return (
                  <button
                    key={item.id}
                    type="button"
                    className={`hrms-nav-item ${tab === item.id ? 'is-active' : ''}`}
                    onClick={() => setTab(item.id)}
                  >
                    <span>{item.label}</span>
                    {count > 0 && <span className="hrms-nav-badge">{count}</span>}
                  </button>
                );
              })}
            </div>
          ))}
        </aside>

        <main className="hrms-main">
          {tab === 'dashboard' && (
            <HrmsDashboardSection
              kpis={kpis}
              absentRows={absentRows}
              absentDate={absentDate}
              onAbsentDateChange={setAbsentDate}
              onNavigate={setTab}
              onRefresh={loadAll}
              onMessage={setMsg}
            />
          )}
          {tab === 'directory' && (
            <DirectorySection
              employees={employees}
              departments={departments}
              shifts={shifts}
              onRefresh={loadAll}
              onMessage={setMsg}
            />
          )}
          {tab === 'org_chart' && <OrgChartSection employees={employees} departments={departments} />}
          {tab === 'onboarding' && (
            <OnboardingSection tasks={onboardingTasks} employees={employees} onRefresh={loadAll} onMessage={setMsg} />
          )}
          {tab === 'documents' && (
            <DocumentsSection docs={docs} employees={employees} onRefresh={loadAll} onMessage={setMsg} />
          )}
          {tab === 'letters' && (
            <LettersSection letters={letters} employees={employees} onRefresh={loadAll} onMessage={setMsg} />
          )}
          {tab === 'attendance' && (
            <AttendanceSection
              employees={employees}
              attendance={attendance}
              monthly={monthlyAtt}
              periodYm={periodYm}
              onPeriodYmChange={setPeriodYm}
              onRefresh={loadAll}
              onMessage={setMsg}
            />
          )}
          {tab === 'shifts_holidays' && (
            <ShiftsAndHolidaysSection shifts={shifts} holidays={holidays} onRefresh={loadAll} onMessage={setMsg} />
          )}
          {tab === 'leaves' && (
            <LeavesAndCompOffSection
              employees={employees}
              leaveTypes={leaveTypes}
              leaveBalances={leaveBalances}
              leaves={leaves}
              compOffs={compOffs}
              onRefresh={loadAll}
              onMessage={setMsg}
            />
          )}
          {tab === 'payroll' && (
            <PayrollSection
              employees={employees}
              salaryStructures={salaryStructures}
              adjustments={adjustments}
              payslips={payslips}
              periodYm={periodYm}
              onPeriodYmChange={setPeriodYm}
              onRefresh={loadAll}
              onMessage={setMsg}
            />
          )}
          {tab === 'tax_fnf' && (
            <TaxAndFnfSection
              employees={employees}
              taxDeclarations={taxDeclarations}
              fnfList={fnfList}
              periodYm={periodYm}
              onRefresh={loadAll}
              onMessage={setMsg}
            />
          )}
          {tab === 'expenses_loans' && (
            <ExpensesAndLoansSection
              employees={employees}
              expenses={expenses}
              loans={loans}
              onRefresh={loadAll}
              onMessage={setMsg}
            />
          )}
          {tab === 'pms' && (
            <PmsSection
              employees={employees}
              performance={performance}
              cycles={cycles}
              goals={goals}
              appraisals={appraisals}
              onRefresh={loadAll}
              onMessage={setMsg}
            />
          )}
          {(tab === 'assets' || tab === 'helpdesk') && (
            <AssetsAndHelpdeskSection
              mode={tab}
              employees={employees}
              assets={assets}
              tickets={tickets}
              onRefresh={loadAll}
              onMessage={setMsg}
            />
          )}
          {(tab === 'announcements' || tab === 'settings') && (
            <AnnouncementsAndSettingsSection
              mode={tab}
              announcements={announcements}
              settings={settings}
              onRefresh={loadAll}
              onMessage={setMsg}
            />
          )}
        </main>
      </div>
    </div>
  );
}
