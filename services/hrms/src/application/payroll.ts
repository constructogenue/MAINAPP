import { randomUUID } from 'node:crypto';
import type { TenantContext } from '@cog/contracts';
import type { TxLike } from './employees.js';

function parsePaise(val: string | number | bigint | undefined | null): bigint {
  if (val === undefined || val === null || val === '') return 0n;
  if (typeof val === 'bigint') return val;
  if (typeof val === 'number') return BigInt(Math.trunc(val));
  return BigInt(String(val).trim());
}

export async function listSalaryStructures(tx: TxLike, employeeId?: string) {
  return tx.query(
    `SELECT s.id, s.employee_id AS "employeeId", e.employee_code AS "employeeCode", e.full_name AS "fullName",
            e.designation, COALESCE(d.name, '') AS "departmentName",
            s.effective_from::text AS "effectiveFrom",
            s.basic_paise::text AS "basicPaise",
            s.hra_paise::text AS "hraPaise",
            s.allowances_paise::text AS "allowancesPaise",
            s.special_allowance_paise::text AS "specialAllowancePaise",
            s.conveyance_paise::text AS "conveyancePaise",
            s.medical_paise::text AS "medicalPaise",
            s.pf_deduction_paise::text AS "pfDeductionPaise",
            s.tds_deduction_paise::text AS "tdsDeductionPaise",
            s.pt_deduction_paise::text AS "ptDeductionPaise",
            s.esic_deduction_paise::text AS "esicDeductionPaise",
            s.employer_pf_paise::text AS "employerPfPaise",
            s.ctc_monthly_paise::text AS "ctcMonthlyPaise",
            s.tax_regime AS "taxRegime"
       FROM hrms.salary_structures s
       JOIN hrms.employees e ON e.tenant_id = s.tenant_id AND e.id = s.employee_id
       LEFT JOIN hrms.departments d ON d.tenant_id = e.tenant_id AND d.id = e.department_id
      WHERE ($1::uuid IS NULL OR s.employee_id = $1)
      ORDER BY e.full_name ASC, s.effective_from DESC`,
    [employeeId ?? null],
  );
}

export async function saveSalaryStructure(
  tx: TxLike,
  ctx: TenantContext,
  input: {
    id?: string;
    employeeId: string;
    effectiveFrom: string;
    basicPaise: string;
    hraPaise?: string;
    allowancesPaise?: string;
    specialAllowancePaise?: string;
    conveyancePaise?: string;
    medicalPaise?: string;
    pfDeductionPaise?: string;
    tdsDeductionPaise?: string;
    ptDeductionPaise?: string;
    esicDeductionPaise?: string;
    employerPfPaise?: string;
    taxRegime?: string;
  },
) {
  const basic = parsePaise(input.basicPaise);
  const hra = parsePaise(input.hraPaise);
  const allow = parsePaise(input.allowancesPaise);
  const special = parsePaise(input.specialAllowancePaise);
  const conv = parsePaise(input.conveyancePaise);
  const med = parsePaise(input.medicalPaise);
  const empPf = parsePaise(input.employerPfPaise);
  const ctc = basic + hra + allow + special + conv + med + empPf;

  if (input.id) {
    const rows = await tx.query(
      `UPDATE hrms.salary_structures
          SET effective_from = $2,
              basic_paise = $3::bigint,
              hra_paise = $4::bigint,
              allowances_paise = $5::bigint,
              special_allowance_paise = $6::bigint,
              conveyance_paise = $7::bigint,
              medical_paise = $8::bigint,
              pf_deduction_paise = $9::bigint,
              tds_deduction_paise = $10::bigint,
              pt_deduction_paise = $11::bigint,
              esic_deduction_paise = $12::bigint,
              employer_pf_paise = $13::bigint,
              ctc_monthly_paise = $14::bigint,
              tax_regime = $15
        WHERE id = $1
        RETURNING id, employee_id AS "employeeId", ctc_monthly_paise::text AS "ctcMonthlyPaise"`,
      [
        input.id,
        input.effectiveFrom,
        basic.toString(),
        hra.toString(),
        allow.toString(),
        special.toString(),
        conv.toString(),
        med.toString(),
        parsePaise(input.pfDeductionPaise).toString(),
        parsePaise(input.tdsDeductionPaise).toString(),
        parsePaise(input.ptDeductionPaise).toString(),
        parsePaise(input.esicDeductionPaise).toString(),
        empPf.toString(),
        ctc.toString(),
        input.taxRegime || 'new',
      ],
    );
    return rows[0];
  }

  const id = randomUUID();
  const rows = await tx.query(
    `INSERT INTO hrms.salary_structures
       (tenant_id, id, employee_id, effective_from, basic_paise, hra_paise, allowances_paise,
        special_allowance_paise, conveyance_paise, medical_paise, pf_deduction_paise,
        tds_deduction_paise, pt_deduction_paise, esic_deduction_paise, employer_pf_paise,
        ctc_monthly_paise, tax_regime)
     VALUES ($1, $2, $3, $4, $5::bigint, $6::bigint, $7::bigint, $8::bigint, $9::bigint, $10::bigint,
             $11::bigint, $12::bigint, $13::bigint, $14::bigint, $15::bigint, $16::bigint, $17)
     RETURNING id, employee_id AS "employeeId", ctc_monthly_paise::text AS "ctcMonthlyPaise"`,
    [
      ctx.tenantId,
      id,
      input.employeeId,
      input.effectiveFrom,
      basic.toString(),
      hra.toString(),
      allow.toString(),
      special.toString(),
      conv.toString(),
      med.toString(),
      parsePaise(input.pfDeductionPaise).toString(),
      parsePaise(input.tdsDeductionPaise).toString(),
      parsePaise(input.ptDeductionPaise).toString(),
      parsePaise(input.esicDeductionPaise).toString(),
      empPf.toString(),
      ctc.toString(),
      input.taxRegime || 'new',
    ],
  );
  return rows[0];
}

export async function listPayrollAdjustments(tx: TxLike, periodYm?: string) {
  return tx.query(
    `SELECT a.id, a.employee_id AS "employeeId", e.employee_code AS "employeeCode", e.full_name AS "fullName",
            a.period_ym AS "periodYm", a.kind, a.title, a.amount_paise::text AS "amountPaise", a.remarks
       FROM hrms.payroll_adjustments a
       JOIN hrms.employees e ON e.tenant_id = a.tenant_id AND e.id = a.employee_id
      WHERE ($1::text IS NULL OR a.period_ym = $1)
      ORDER BY a.created_at DESC`,
    [periodYm ?? null],
  );
}

export async function savePayrollAdjustment(
  tx: TxLike,
  ctx: TenantContext,
  input: { employeeId: string; periodYm: string; kind: string; title: string; amountPaise: string; remarks?: string },
) {
  const id = randomUUID();
  const rows = await tx.query(
    `INSERT INTO hrms.payroll_adjustments (tenant_id, id, employee_id, period_ym, kind, title, amount_paise, remarks)
     VALUES ($1, $2, $3, $4, $5, $6, $7::bigint, $8)
     RETURNING id, employee_id AS "employeeId", period_ym AS "periodYm", kind, title, amount_paise::text AS "amountPaise"`,
    [
      ctx.tenantId,
      id,
      input.employeeId,
      input.periodYm.trim(),
      input.kind,
      input.title.trim(),
      parsePaise(input.amountPaise).toString(),
      input.remarks?.trim() ?? '',
    ],
  );
  return rows[0];
}

export async function deletePayrollAdjustment(tx: TxLike, id: string): Promise<boolean> {
  const rows = await tx.query<{ id: string }>(`DELETE FROM hrms.payroll_adjustments WHERE id = $1 RETURNING id`, [id]);
  return rows.length > 0;
}

export async function listPayslips(tx: TxLike, opts: { periodYm?: string; employeeId?: string } = {}) {
  return tx.query(
    `SELECT p.id, p.period_ym AS "periodYm", p.employee_id AS "employeeId",
            e.employee_code AS "employeeCode", e.full_name AS "fullName", e.designation,
            COALESCE(d.name, '') AS "departmentName",
            e.pan, e.uan, e.bank_account_masked AS "bankAccountMasked", e.bank_name AS "bankName",
            p.payable_days::text AS "payableDays",
            p.basic_paise::text AS "basicPaise",
            p.hra_paise::text AS "hraPaise",
            p.allowances_paise::text AS "allowancesPaise",
            p.adjustments_paise::text AS "adjustmentsPaise",
            p.gross_paise::text AS "grossPaise",
            p.pf_deduction_paise::text AS "pfDeductionPaise",
            p.tds_deduction_paise::text AS "tdsDeductionPaise",
            p.pt_deduction_paise::text AS "ptDeductionPaise",
            p.other_deductions_paise::text AS "otherDeductionsPaise",
            p.deductions_paise::text AS "deductionsPaise",
            p.net_paise::text AS "netPaise",
            p.status,
            p.is_locked AS "isLocked",
            p.paid_at::text AS "paidAt"
       FROM hrms.payroll_runs p
       JOIN hrms.employees e ON e.tenant_id = p.tenant_id AND e.id = p.employee_id
       LEFT JOIN hrms.departments d ON d.tenant_id = e.tenant_id AND d.id = e.department_id
      WHERE ($1::text IS NULL OR p.period_ym = $1)
        AND ($2::uuid IS NULL OR p.employee_id = $2)
      ORDER BY p.period_ym DESC, e.full_name ASC`,
    [opts.periodYm ?? null, opts.employeeId ?? null],
  );
}

export async function generateMonthlyPayslips(
  tx: TxLike,
  ctx: TenantContext,
  periodYm: string,
  opts: { allowUnlocked?: boolean } = {},
) {
  const [yrStr, moStr] = periodYm.split('-');
  const year = Number(yrStr);
  const month = Number(moStr);
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
    throw new Error('Invalid periodYm format (expected YYYY-MM).');
  }
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const monthStart = `${periodYm}-01`;
  const monthEnd = `${periodYm}-${String(daysInMonth).padStart(2, '0')}`;

  if (!opts.allowUnlocked) {
    const lockRows = await tx.query<{ id: string }>(
      `SELECT id FROM hrms.monthly_attendance_locks WHERE period_ym = $1 LIMIT 1`,
      [periodYm],
    );
    if (lockRows.length === 0) {
      throw new Error(`Attendance for ${periodYm} must be locked before generating payroll (or pass allowUnlocked).`);
    }
  }

  // Only salary structures effective on or before monthEnd are eligible (future revisions never alter past payroll).
  const structures = await tx.query<{
    employeeId: string;
    dateOfJoining: string | null;
    dateOfExit: string | null;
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
  }>(
    `SELECT DISTINCT ON (s.employee_id)
            s.employee_id AS "employeeId",
            e.date_of_joining::text AS "dateOfJoining",
            e.date_of_exit::text AS "dateOfExit",
            s.basic_paise::text AS "basicPaise",
            s.hra_paise::text AS "hraPaise",
            s.allowances_paise::text AS "allowancesPaise",
            s.special_allowance_paise::text AS "specialAllowancePaise",
            s.conveyance_paise::text AS "conveyancePaise",
            s.medical_paise::text AS "medicalPaise",
            s.pf_deduction_paise::text AS "pfDeductionPaise",
            s.tds_deduction_paise::text AS "tdsDeductionPaise",
            s.pt_deduction_paise::text AS "ptDeductionPaise",
            s.esic_deduction_paise::text AS "esicDeductionPaise"
       FROM hrms.salary_structures s
       JOIN hrms.employees e ON e.tenant_id = s.tenant_id AND e.id = s.employee_id
      WHERE s.effective_from <= $2::date
        AND (e.date_of_joining IS NULL OR e.date_of_joining <= $2::date)
        AND (e.date_of_exit IS NULL OR e.date_of_exit >= $1::date)
        AND e.employment_status IN ('active', 'on_notice', 'separated')
      ORDER BY s.employee_id, s.effective_from DESC`,
    [monthStart, monthEnd],
  );

  const attRows = await tx.query<{
    employeeId: string;
    absentDays: number;
    halfDays: number;
  }>(
    `SELECT employee_id AS "employeeId",
            COUNT(*) FILTER (WHERE status = 'absent')::int AS "absentDays",
            COUNT(*) FILTER (WHERE status = 'half_day')::int AS "halfDays"
       FROM hrms.attendance_logs
      WHERE work_date BETWEEN $1::date AND $2::date
      GROUP BY employee_id`,
    [monthStart, monthEnd],
  );

  const unpaidLeaves = await tx.query<{ employeeId: string; unpaidDays: string }>(
    `SELECT lr.employee_id AS "employeeId",
            COALESCE(SUM(lr.days_count), 0)::text AS "unpaidDays"
       FROM hrms.leave_requests lr
       JOIN hrms.leave_types lt ON lt.tenant_id = lr.tenant_id AND lt.id = lr.leave_type_id
      WHERE lr.status = 'approved'
        AND lt.is_paid = false
        AND lr.start_date <= $2::date
        AND lr.end_date >= $1::date
      GROUP BY lr.employee_id`,
    [monthStart, monthEnd],
  );

  const adjustments = await tx.query<{ employeeId: string; kind: string; amountPaise: string }>(
    `SELECT employee_id AS "employeeId", kind, amount_paise::text AS "amountPaise"
       FROM hrms.payroll_adjustments
      WHERE period_ym = $1`,
    [periodYm],
  );

  const generated: unknown[] = [];
  for (const s of structures) {
    const startDay =
      s.dateOfJoining && s.dateOfJoining > monthStart
        ? Number(s.dateOfJoining.slice(8, 10))
        : 1;
    const endDay =
      s.dateOfExit && s.dateOfExit < monthEnd
        ? Number(s.dateOfExit.slice(8, 10))
        : daysInMonth;
    const employedDays = Math.max(0, endDay - startDay + 1);
    const att = attRows.find((a) => a.employeeId === s.employeeId);
    const lop = unpaidLeaves.find((u) => u.employeeId === s.employeeId);
    const unpaidTenths =
      (att?.absentDays ?? 0) * 10 +
      (att?.halfDays ?? 0) * 5 +
      Math.round(Number(lop?.unpaidDays ?? 0) * 10);
    const payableTenths = Math.max(0, employedDays * 10 - unpaidTenths);
    const payableDaysStr = (payableTenths / 10).toFixed(1);
    const denomTenths = BigInt(daysInMonth * 10);
    const numTenths = BigInt(payableTenths);
    const prorate = (amt: bigint): bigint => (amt * numTenths) / denomTenths;

    const empAdjs = adjustments.filter((a) => a.employeeId === s.employeeId);
    let bonusPaise = 0n;
    let extraDedPaise = 0n;
    for (const a of empAdjs) {
      const amt = parsePaise(a.amountPaise);
      if (a.kind === 'bonus' || a.kind === 'reimbursement') bonusPaise += amt;
      else extraDedPaise += amt;
    }

    const basic = prorate(parsePaise(s.basicPaise));
    const hra = prorate(parsePaise(s.hraPaise));
    const otherAllow = prorate(
      parsePaise(s.allowancesPaise) +
        parsePaise(s.specialAllowancePaise) +
        parsePaise(s.conveyancePaise) +
        parsePaise(s.medicalPaise),
    );
    const gross = basic + hra + otherAllow + bonusPaise;

    const pf = prorate(parsePaise(s.pfDeductionPaise));
    const tds = parsePaise(s.tdsDeductionPaise);
    const pt = payableTenths > 0 ? parsePaise(s.ptDeductionPaise) : 0n;
    const otherDed = prorate(parsePaise(s.esicDeductionPaise)) + extraDedPaise;
    const totalDed = pf + tds + pt + otherDed;
    const net = gross > totalDed ? gross - totalDed : 0n;

    const id = randomUUID();
    const rows = await tx.query(
      `INSERT INTO hrms.payroll_runs
         (tenant_id, id, period_ym, employee_id, payable_days, basic_paise, hra_paise, allowances_paise,
          adjustments_paise, gross_paise, pf_deduction_paise, tds_deduction_paise, pt_deduction_paise,
          other_deductions_paise, deductions_paise, net_paise, status)
       VALUES ($1, $2, $3, $4, $5::numeric, $6::bigint, $7::bigint, $8::bigint, $9::bigint, $10::bigint,
               $11::bigint, $12::bigint, $13::bigint, $14::bigint, $15::bigint, $16::bigint, 'draft')
       ON CONFLICT (tenant_id, period_ym, employee_id)
       DO UPDATE SET
         payable_days = EXCLUDED.payable_days,
         basic_paise = EXCLUDED.basic_paise,
         hra_paise = EXCLUDED.hra_paise,
         allowances_paise = EXCLUDED.allowances_paise,
         adjustments_paise = EXCLUDED.adjustments_paise,
         gross_paise = EXCLUDED.gross_paise,
         pf_deduction_paise = EXCLUDED.pf_deduction_paise,
         tds_deduction_paise = EXCLUDED.tds_deduction_paise,
         pt_deduction_paise = EXCLUDED.pt_deduction_paise,
         other_deductions_paise = EXCLUDED.other_deductions_paise,
         deductions_paise = EXCLUDED.deductions_paise,
         net_paise = EXCLUDED.net_paise
       WHERE hrms.payroll_runs.status = 'draft'
       RETURNING id, employee_id AS "employeeId", period_ym AS "periodYm", payable_days::text AS "payableDays", net_paise::text AS "netPaise", status`,
      [
        ctx.tenantId,
        id,
        periodYm,
        s.employeeId,
        payableDaysStr,
        basic.toString(),
        hra.toString(),
        otherAllow.toString(),
        bonusPaise.toString(),
        gross.toString(),
        pf.toString(),
        tds.toString(),
        pt.toString(),
        otherDed.toString(),
        totalDed.toString(),
        net.toString(),
      ],
    );
    if (rows[0]) generated.push(rows[0]);
  }
  return { periodYm, daysInMonth, count: generated.length, payslips: generated };
}

export async function updatePayslipStatus(tx: TxLike, id: string, status: 'draft' | 'approved' | 'paid') {
  const rows = await tx.query(
    `UPDATE hrms.payroll_runs
        SET status = $2,
            paid_at = CASE WHEN $2 = 'paid' THEN now() ELSE paid_at END,
            is_locked = CASE WHEN $2 IN ('approved', 'paid') THEN true ELSE false END
      WHERE id = $1
      RETURNING id, status, is_locked AS "isLocked", paid_at::text AS "paidAt"`,
    [id, status],
  );
  return rows[0] ?? null;
}

export async function listTaxDeclarations(tx: TxLike, financialYear?: string) {
  return tx.query(
    `SELECT t.id, t.employee_id AS "employeeId", e.employee_code AS "employeeCode", e.full_name AS "fullName",
            t.financial_year AS "financialYear", t.regime,
            t.sec_80c_paise::text AS "sec80cPaise",
            t.sec_80d_paise::text AS "sec80dPaise",
            t.hra_rent_paise::text AS "hraRentPaise",
            t.home_loan_interest_paise::text AS "homeLoanInterestPaise",
            t.nps_80ccd_paise::text AS "nps80ccdPaise",
            t.other_exemptions_paise::text AS "otherExemptionsPaise",
            t.status, t.reviewer_notes AS "reviewerNotes", t.updated_at::text AS "updatedAt"
       FROM hrms.tax_declarations t
       JOIN hrms.employees e ON e.tenant_id = t.tenant_id AND e.id = t.employee_id
      WHERE ($1::text IS NULL OR t.financial_year = $1)
      ORDER BY e.full_name ASC`,
    [financialYear ?? null],
  );
}

export async function saveTaxDeclaration(
  tx: TxLike,
  ctx: TenantContext,
  input: {
    employeeId: string;
    financialYear: string;
    regime?: string;
    sec80cPaise?: string;
    sec80dPaise?: string;
    hraRentPaise?: string;
    homeLoanInterestPaise?: string;
    nps80ccdPaise?: string;
    otherExemptionsPaise?: string;
    status?: string;
  },
) {
  const id = randomUUID();
  const rows = await tx.query(
    `INSERT INTO hrms.tax_declarations
       (tenant_id, id, employee_id, financial_year, regime, sec_80c_paise, sec_80d_paise,
        hra_rent_paise, home_loan_interest_paise, nps_80ccd_paise, other_exemptions_paise, status)
     VALUES ($1, $2, $3, $4, $5, $6::bigint, $7::bigint, $8::bigint, $9::bigint, $10::bigint, $11::bigint, $12)
     ON CONFLICT (tenant_id, employee_id, financial_year)
     DO UPDATE SET
       regime = EXCLUDED.regime,
       sec_80c_paise = EXCLUDED.sec_80c_paise,
       sec_80d_paise = EXCLUDED.sec_80d_paise,
       hra_rent_paise = EXCLUDED.hra_rent_paise,
       home_loan_interest_paise = EXCLUDED.home_loan_interest_paise,
       nps_80ccd_paise = EXCLUDED.nps_80ccd_paise,
       other_exemptions_paise = EXCLUDED.other_exemptions_paise,
       status = EXCLUDED.status,
       updated_at = now()
     RETURNING id, employee_id AS "employeeId", financial_year AS "financialYear", regime, status`,
    [
      ctx.tenantId,
      id,
      input.employeeId,
      input.financialYear,
      input.regime === 'old' ? 'old' : 'new',
      parsePaise(input.sec80cPaise).toString(),
      parsePaise(input.sec80dPaise).toString(),
      parsePaise(input.hraRentPaise).toString(),
      parsePaise(input.homeLoanInterestPaise).toString(),
      parsePaise(input.nps80ccdPaise).toString(),
      parsePaise(input.otherExemptionsPaise).toString(),
      input.status || 'submitted',
    ],
  );
  return rows[0];
}

export async function reviewTaxDeclaration(
  tx: TxLike,
  id: string,
  input: { status: 'verified' | 'rejected'; reviewerNotes?: string },
) {
  const rows = await tx.query(
    `UPDATE hrms.tax_declarations
        SET status = $2, reviewer_notes = COALESCE($3, reviewer_notes), updated_at = now()
      WHERE id = $1
      RETURNING id, status, reviewer_notes AS "reviewerNotes"`,
    [id, input.status, input.reviewerNotes?.trim() ?? null],
  );
  return rows[0] ?? null;
}

export async function exportPfEcrData(tx: TxLike, periodYm: string) {
  return tx.query(
    `SELECT e.uan,
            e.full_name AS "memberName",
            e.employee_code AS "employeeCode",
            p.gross_paise::text AS "grossWagesPaise",
            p.basic_paise::text AS "epfWagesPaise",
            p.pf_deduction_paise::text AS "eeSharePaise",
            p.payable_days::text AS "payableDays"
       FROM hrms.payroll_runs p
       JOIN hrms.employees e ON e.tenant_id = p.tenant_id AND e.id = p.employee_id
      WHERE p.period_ym = $1
      ORDER BY e.full_name ASC`,
    [periodYm],
  );
}

export async function listFnfSettlements(tx: TxLike) {
  return tx.query(
    `SELECT f.id, f.employee_id AS "employeeId", e.employee_code AS "employeeCode", e.full_name AS "fullName",
            e.designation, f.resignation_date::text AS "resignationDate",
            f.last_working_day::text AS "lastWorkingDay",
            f.leave_encashment_paise::text AS "leaveEncashmentPaise",
            f.recoveries_paise::text AS "recoveriesPaise",
            f.net_settlement_paise::text AS "netSettlementPaise",
            f.clearance_status AS "clearanceStatus",
            f.settled_at::text AS "settledAt"
       FROM hrms.exit_settlements f
       JOIN hrms.employees e ON e.tenant_id = f.tenant_id AND e.id = f.employee_id
      ORDER BY f.created_at DESC`,
  );
}

export async function saveFnfSettlement(
  tx: TxLike,
  ctx: TenantContext,
  input: {
    employeeId: string;
    resignationDate: string;
    lastWorkingDay: string;
    leaveEncashmentPaise?: string;
    recoveriesPaise?: string;
    clearanceStatus?: string;
  },
) {
  const encash = parsePaise(input.leaveEncashmentPaise);
  const recov = parsePaise(input.recoveriesPaise);
  const net = encash > recov ? encash - recov : 0n;
  const id = randomUUID();
  const rows = await tx.query(
    `INSERT INTO hrms.exit_settlements
       (tenant_id, id, employee_id, resignation_date, last_working_day,
        leave_encashment_paise, recoveries_paise, net_settlement_paise, clearance_status, settled_at)
     VALUES ($1, $2, $3, $4, $5, $6::bigint, $7::bigint, $8::bigint, $9, CASE WHEN $9 = 'settled' THEN now() ELSE NULL END)
     ON CONFLICT (tenant_id, employee_id)
     DO UPDATE SET
       resignation_date = EXCLUDED.resignation_date,
       last_working_day = EXCLUDED.last_working_day,
       leave_encashment_paise = EXCLUDED.leave_encashment_paise,
       recoveries_paise = EXCLUDED.recoveries_paise,
       net_settlement_paise = EXCLUDED.net_settlement_paise,
       clearance_status = EXCLUDED.clearance_status,
       settled_at = CASE WHEN EXCLUDED.clearance_status = 'settled' THEN COALESCE(hrms.exit_settlements.settled_at, now()) ELSE NULL END
     RETURNING id, employee_id AS "employeeId", net_settlement_paise::text AS "netSettlementPaise", clearance_status AS "clearanceStatus"`,
    [
      ctx.tenantId,
      id,
      input.employeeId,
      input.resignationDate,
      input.lastWorkingDay,
      encash.toString(),
      recov.toString(),
      net.toString(),
      input.clearanceStatus || 'pending',
    ],
  );
  return rows[0];
}
