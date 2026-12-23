import { formatIndianRupees, fromWire, parseRupeesToWire, toRupeeString } from '@cog/money';

export interface Department {
  id: string;
  code: string;
  name: string;
  headEmployeeId: string | null;
}

export interface Employee {
  id: string;
  employeeCode: string;
  principalId: string | null;
  fullName: string;
  workEmail: string;
  phone: string;
  designation: string;
  departmentId: string | null;
  departmentName: string | null;
  reportingManagerId: string | null;
  reportingManagerName: string | null;
  shiftId: string | null;
  shiftName: string | null;
  dateOfJoining: string | null;
  dateOfExit: string | null;
  employmentStatus: string;
  onboardingStatus: string;
  emergencyContact: string;
  pan: string;
  uan: string;
  aadhaarMasked: string;
  bankAccountMasked: string;
  ifscCode: string;
  bankName: string;
  esicNumber: string;
  location: string;
  workMode: string;
  employmentType: string;
  noticePeriodDays: number;
  gender: string;
  dateOfBirth: string | null;
  exitReason: string;
}

export interface DashboardKpis {
  date: string;
  employees: {
    total: number;
    active: number;
    onboarding: number;
    onNotice: number;
    separated: number;
  };
  attendanceToday: {
    present: number;
    absent: number;
    halfDay: number;
    onLeave: number;
    unmarked: number;
  };
  approvals: {
    pendingLeaves: number;
    pendingCompOffs: number;
    pendingExpenses: number;
    pendingExpensePaise: string;
    pendingLoans: number;
  };
  operations: {
    openTickets: number;
    unverifiedDocs: number;
  };
}

export interface AbsentRow {
  employeeId: string;
  employeeCode: string;
  fullName: string;
  designation: string;
  departmentName: string;
  attendanceStatus: string;
  remarks: string;
  hasApprovedLeave: boolean;
}

export interface OnboardingTask {
  id: string;
  employeeId: string;
  employeeName: string;
  employeeCode: string;
  phase: 'onboarding' | 'exit';
  title: string;
  category: string;
  assignedTo: string;
  dueDate: string | null;
  status: 'pending' | 'in_progress' | 'completed';
  completedAt: string | null;
  notes: string;
}

export interface EmployeeDoc {
  id: string;
  employeeId: string;
  employeeName: string;
  employeeCode: string;
  docType: string;
  title: string;
  fileUrl: string;
  verified: boolean;
  uploadedAt: string;
}

export interface HrLetter {
  id: string;
  employeeId: string;
  employeeName: string;
  employeeCode: string;
  designation: string;
  letterType: string;
  referenceNo: string;
  subject: string;
  bodyMarkdown: string;
  issuedDate: string;
  createdAt: string;
}

export interface ShiftItem {
  id: string;
  name: string;
  startTime: string;
  endTime: string;
  graceMinutes: number;
  weeklyOffDays: string[];
}

export interface HolidayItem {
  id: string;
  holidayDate: string;
  name: string;
  isOptional: boolean;
}

export interface LeaveType {
  id: string;
  code: string;
  name: string;
  annualQuota: number;
  isPaid: boolean;
}

export interface LeaveBalance {
  employeeId: string;
  employeeCode: string;
  fullName: string;
  leaveTypeId: string;
  leaveTypeCode: string;
  leaveTypeName: string;
  annualQuota: number;
  usedDays: string;
  remainingDays: string;
}

export interface LeaveReq {
  id: string;
  employeeId: string;
  employeeName: string;
  employeeCode: string;
  leaveTypeId: string;
  leaveTypeName: string;
  leaveTypeCode: string;
  startDate: string;
  endDate: string;
  daysCount: string;
  reason: string;
  status: string;
}

export interface CompOffReq {
  id: string;
  employeeId: string;
  employeeName: string;
  employeeCode: string;
  workedDate: string;
  daysCount: string;
  reason: string;
  status: string;
}

export interface AttendanceRow {
  id: string;
  employeeId: string;
  employeeName: string;
  employeeCode: string;
  workDate: string;
  status: string;
  remarks: string;
  checkInAt?: string | null;
  checkOutAt?: string | null;
  workMinutes?: number;
  checkInLat?: number | null;
  checkInLng?: number | null;
  checkInAccuracyM?: number | null;
  checkInLocation?: string;
  checkInPhoto?: string | null;
  checkOutLat?: number | null;
  checkOutLng?: number | null;
  checkOutAccuracyM?: number | null;
  checkOutLocation?: string;
  checkOutPhoto?: string | null;
}

export interface MonthlyAttendanceData {
  periodYm: string;
  locked: boolean;
  lock: { periodYm: string; lockedAt: string; notes: string } | null;
  rows: Array<{
    employeeId: string;
    employeeCode: string;
    fullName: string;
    departmentName: string;
    presentDays: number;
    halfDays: number;
    absentDays: number;
    leaveDays: number;
    holidayWeekOffDays: number;
  }>;
}

export interface SalaryStructure {
  id: string;
  employeeId: string;
  employeeCode: string;
  fullName: string;
  designation: string;
  departmentName: string;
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

export interface PayrollAdjustment {
  id: string;
  employeeId: string;
  employeeCode: string;
  fullName: string;
  periodYm: string;
  kind: string;
  title: string;
  amountPaise: string;
  remarks: string;
}

export interface PayslipRow {
  id: string;
  periodYm: string;
  employeeId: string;
  employeeCode: string;
  fullName: string;
  designation: string;
  departmentName: string;
  pan: string;
  uan: string;
  bankAccountMasked: string;
  bankName: string;
  payableDays: string;
  basicPaise: string;
  hraPaise: string;
  allowancesPaise: string;
  adjustmentsPaise: string;
  grossPaise: string;
  pfDeductionPaise: string;
  tdsDeductionPaise: string;
  ptDeductionPaise: string;
  otherDeductionsPaise: string;
  deductionsPaise: string;
  netPaise: string;
  status: string;
  isLocked: boolean;
  paidAt: string | null;
}

export interface TaxDeclaration {
  id: string;
  employeeId: string;
  employeeCode: string;
  fullName: string;
  financialYear: string;
  regime: string;
  sec80cPaise: string;
  sec80dPaise: string;
  hraRentPaise: string;
  homeLoanInterestPaise: string;
  nps80ccdPaise: string;
  otherExemptionsPaise: string;
  status: string;
  reviewerNotes: string;
}

export interface FnfSettlement {
  id: string;
  employeeId: string;
  employeeCode: string;
  fullName: string;
  designation: string;
  resignationDate: string;
  lastWorkingDay: string;
  leaveEncashmentPaise: string;
  recoveriesPaise: string;
  netSettlementPaise: string;
  clearanceStatus: string;
  settledAt: string | null;
}

export interface ExpenseClaim {
  id: string;
  employeeId: string;
  employeeName: string;
  employeeCode: string;
  projectId: string | null;
  claimDate: string;
  category: string;
  amountPaise: string;
  description: string;
  receiptUrl: string;
  status: string;
}

export interface LoanAdvance {
  id: string;
  employeeId: string;
  employeeCode: string;
  fullName: string;
  kind: string;
  principalPaise: string;
  emiPaise: string;
  tenureMonths: number;
  remainingPaise: string;
  reason: string;
  status: string;
  createdAt: string;
}

export interface AppraisalCycle {
  id: string;
  name: string;
  periodLabel: string;
  startDate: string;
  endDate: string;
  status: string;
}

export interface AppraisalGoal {
  id: string;
  cycleId: string;
  cycleName: string;
  employeeId: string;
  employeeName: string;
  employeeCode: string;
  title: string;
  metricTarget: string;
  weightage: number;
  progressPct: number;
  status: string;
}

export interface AppraisalRow {
  id: string;
  cycleId: string;
  cycleName: string;
  employeeId: string;
  employeeCode: string;
  fullName: string;
  designation: string;
  selfRating: string | null;
  selfComments: string;
  managerRating: string | null;
  managerComments: string;
  finalRating: string | null;
  incrementPct: string;
  status: string;
}

export interface PerfRow {
  employeeId: string;
  employeeCode: string;
  fullName: string;
  designation: string;
  departmentName: string;
  activitiesAssigned: number;
  activitiesCompleted: number;
  overdueActivities: number;
  employeeAttributedDelays: number;
  externalDependencyDelays: number;
}

export interface AssetItem {
  id: string;
  assetTag: string;
  category: string;
  name: string;
  serialNumber: string;
  assignedToEmployeeId: string | null;
  assignedToName: string;
  assignedDate: string | null;
  condition: string;
  status: string;
  notes: string;
}

export interface HelpdeskTicket {
  id: string;
  ticketNumber: string;
  employeeId: string;
  employeeName: string;
  employeeCode: string;
  category: string;
  priority: string;
  subject: string;
  description: string;
  status: string;
  assignedTo: string;
  resolutionNotes: string;
  createdAt: string;
}

export interface AnnouncementItem {
  id: string;
  title: string;
  category: string;
  priority: string;
  body: string;
  isPinned: boolean;
  expiresAt: string | null;
  createdAt: string;
}

export interface HrmsSettings {
  companyDisplayName: string;
  pfEmployerPct: string;
  pfEmployeePct: string;
  esicEnabled: boolean;
  ptDefaultPaise: string;
  workingDaysPerMonth: number;
  leaveAccrualDay: number;
  autoAbsentCutoffTime: string;
}

export type HrmsTab =
  | 'dashboard'
  | 'directory'
  | 'org_chart'
  | 'onboarding'
  | 'documents'
  | 'letters'
  | 'attendance'
  | 'shifts_holidays'
  | 'leaves'
  | 'payroll'
  | 'tax_fnf'
  | 'expenses_loans'
  | 'pms'
  | 'assets'
  | 'helpdesk'
  | 'announcements'
  | 'settings';

export async function hrmsFetch<T = unknown>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api/erp/hrms${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error((data as { error?: string }).error || `Request failed (${res.status})`);
  }
  return data as T;
}

export function formatInrPaise(paiseStr: string | number | null | undefined): string {
  const s = typeof paiseStr === 'string' && /^\d+$/.test(paiseStr) ? paiseStr : '0';
  return formatIndianRupees(s);
}

export function rupeesToPaise(rupees: string | number): string {
  const str = String(rupees ?? '').trim();
  if (!str) return '0';
  try {
    return parseRupeesToWire(str, 'Amount');
  } catch {
    return '0';
  }
}

export function paiseToRupeesInput(paise: string | null | undefined): string {
  const s = typeof paise === 'string' && /^\d+$/.test(paise) ? paise : '0';
  return toRupeeString(fromWire(s));
}
