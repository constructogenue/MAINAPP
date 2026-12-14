import { randomUUID } from 'node:crypto';
import type { TenantContext } from '@cog/contracts';
import { evaluatePoGrnMatch, isValidGstin, validateInvoiceArithmetic } from '../domain/invoice-match.js';

export interface TxLike {
  query<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]>;
}

export async function listOcrQueue(tx: TxLike) {
  return tx.query(
    `SELECT j.id AS "jobId", j.file_name AS "fileName", j.mime_type AS "mimeType",
            j.status AS "jobStatus", j.ocr_engine AS "ocrEngine", j.confidence_bp AS "confidenceBp",
            j.created_at::text AS "createdAt",
            e.id AS "extractionId", e.vendor_id AS "vendorId", e.purchase_order_id AS "purchaseOrderId",
            e.project_id AS "projectId", e.vendor_legal_name AS "vendorLegalName",
            e.vendor_gstin AS "vendorGstin", e.invoice_number AS "invoiceNumber",
            e.invoice_date::text AS "invoiceDate", e.po_reference AS "poReference",
            e.taxable_paise::text AS "taxablePaise", e.cgst_paise::text AS "cgstPaise",
            e.sgst_paise::text AS "sgstPaise", e.igst_paise::text AS "igstPaise",
            e.total_paise::text AS "totalPaise", e.lines_json AS "linesJson",
            e.validation_flags AS "validationFlags", e.match_mode AS "matchMode",
            e.match_status AS "matchStatus", e.posted_bill_id AS "postedBillId"
       FROM finance.invoice_ocr_jobs j
       LEFT JOIN finance.invoice_extractions e ON e.tenant_id = j.tenant_id AND e.job_id = j.id
      ORDER BY j.created_at DESC
      LIMIT 100`,
  );
}

export async function recordOcrExtraction(
  tx: TxLike,
  ctx: TenantContext,
  input: {
    fileName: string;
    mimeType: string;
    fileSizeBytes: number;
    ocrEngine: string;
    confidenceBp: number;
    vendorLegalName: string;
    vendorGstin: string;
    invoiceNumber: string;
    invoiceDate: string | null;
    poReference: string;
    taxablePaise: string;
    cgstPaise: string;
    sgstPaise: string;
    igstPaise: string;
    additionalPaise?: string;
    roundOffPaise?: string;
    totalPaise: string;
    linesJson?: unknown[];
    rawExtractedJson?: Record<string, unknown>;
    matchMode?: 'two_way' | 'three_way';
  },
) {
  const jobId = randomUUID();
  const extId = randomUUID();

  // Auto-resolve vendor by GSTIN or name
  const vendorRows = await tx.query<{ id: string }>(
    `SELECT id FROM procurement.vendors
      WHERE (gstin <> '' AND upper(gstin) = upper($1))
         OR lower(legal_name) = lower($2)
      LIMIT 1`,
    [input.vendorGstin.trim(), input.vendorLegalName.trim()],
  );
  const vendorId = vendorRows[0]?.id ?? null;

  // Auto-resolve PO by poReference
  let poId: string | null = null;
  let projectId: string | null = null;
  let poTotalPaise: bigint | null = null;
  let alreadyBilledPaise = 0n;
  let grnReceivedPaise: bigint | null = null;

  if (input.poReference.trim()) {
    const poRows = await tx.query<{ id: string; project_id: string; total_paise: string }>(
      `SELECT po.id, po.project_id,
              COALESCE((SELECT SUM(l.line_total_paise) FROM procurement.po_lines l WHERE l.purchase_order_id = po.id), 0)::text AS total_paise
         FROM procurement.purchase_orders po
        WHERE lower(po.po_number) = lower($1)
        LIMIT 1`,
      [input.poReference.trim()],
    );
    if (poRows.length > 0) {
      poId = poRows[0]!.id;
      projectId = poRows[0]!.project_id;
      poTotalPaise = BigInt(poRows[0]!.total_paise);

      const billedRows = await tx.query<{ billed: string }>(
        `SELECT COALESCE(SUM(total_paise), 0)::text AS billed
           FROM procurement.vendor_bills
          WHERE purchase_order_id = $1 AND status <> 'rejected'`,
        [poId],
      );
      alreadyBilledPaise = BigInt(billedRows[0]?.billed ?? '0');

      const grnRows = await tx.query<{ grn_val: string }>(
        `SELECT COALESCE(SUM(gl.accepted_qty_micros * pl.unit_rate_paise / 1000000), 0)::text AS grn_val
           FROM procurement.grn_lines gl
           JOIN procurement.grns g ON g.tenant_id = gl.tenant_id AND g.id = gl.grn_id
           JOIN procurement.po_lines pl ON pl.tenant_id = gl.tenant_id AND pl.id = gl.po_line_id
          WHERE g.purchase_order_id = $1`,
        [poId],
      );
      if (grnRows.length > 0) {
        grnReceivedPaise = BigInt(grnRows[0]!.grn_val);
      }
    }
  }

  // Duplicate invoice number check
  let isDuplicate = false;
  if (input.invoiceNumber.trim()) {
    const dupRows = await tx.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM finance.invoice_extractions
        WHERE lower(invoice_number) = lower($1)
          AND ($2 = '' OR upper(vendor_gstin) = upper($2))
          AND match_status <> 'rejected'`,
      [input.invoiceNumber.trim(), input.vendorGstin.trim()],
    );
    isDuplicate = (dupRows[0]?.cnt ?? 0) > 0;
  }

  const arithFlags = validateInvoiceArithmetic({
    taxablePaise: BigInt(input.taxablePaise || '0'),
    cgstPaise: BigInt(input.cgstPaise || '0'),
    sgstPaise: BigInt(input.sgstPaise || '0'),
    igstPaise: BigInt(input.igstPaise || '0'),
    additionalPaise: BigInt(input.additionalPaise || '0'),
    roundOffPaise: BigInt(input.roundOffPaise || '0'),
    totalPaise: BigInt(input.totalPaise || '0'),
  });

  const matchMode = input.matchMode ?? 'two_way';
  const match = evaluatePoGrnMatch({
    invoiceTotalPaise: BigInt(input.totalPaise || '0'),
    poTotalPaise,
    alreadyBilledPaise,
    grnReceivedPaise,
    matchMode,
    isDuplicate,
    vendorGstinValid: isValidGstin(input.vendorGstin),
    arithmeticFlags: arithFlags,
  });

  await tx.query(
    `INSERT INTO finance.invoice_ocr_jobs
       (tenant_id, id, file_name, mime_type, file_size_bytes, status, ocr_engine, confidence_bp, uploaded_by, completed_at)
     VALUES ($1,$2,$3,$4,$5,'extracted',$6,$7,$8,now())`,
    [ctx.tenantId, jobId, input.fileName, input.mimeType, input.fileSizeBytes, input.ocrEngine, input.confidenceBp, ctx.principal.id],
  );

  await tx.query(
    `INSERT INTO finance.invoice_extractions
       (tenant_id, id, job_id, vendor_id, purchase_order_id, project_id, vendor_legal_name, vendor_gstin,
        invoice_number, invoice_date, po_reference, taxable_paise, cgst_paise, sgst_paise, igst_paise,
        additional_paise, round_off_paise, total_paise, lines_json, raw_extracted_json, validation_flags,
        match_mode, match_status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::date,$11,$12::bigint,$13::bigint,$14::bigint,$15::bigint,$16::bigint,$17::bigint,$18::bigint,$19::jsonb,$20::jsonb,$21::jsonb,$22,$23)`,
    [
      ctx.tenantId, extId, jobId, vendorId, poId, projectId,
      input.vendorLegalName, input.vendorGstin.toUpperCase(),
      input.invoiceNumber, input.invoiceDate, input.poReference,
      input.taxablePaise || '0', input.cgstPaise || '0', input.sgstPaise || '0', input.igstPaise || '0',
      input.additionalPaise || '0', input.roundOffPaise || '0', input.totalPaise || '0',
      JSON.stringify(input.linesJson ?? []),
      JSON.stringify(input.rawExtractedJson ?? {}),
      JSON.stringify(match.flags),
      matchMode,
      match.matchStatus,
    ],
  );

  return { jobId, extractionId: extId, matchStatus: match.matchStatus, flags: match.flags, vendorId, purchaseOrderId: poId };
}

export async function reviewOcrExtraction(
  tx: TxLike,
  ctx: TenantContext,
  extractionId: string,
  action: 'approve' | 'reject',
  overrides?: {
    vendorId?: string | null;
    purchaseOrderId?: string | null;
    invoiceNumber?: string;
    invoiceDate?: string | null;
    totalPaise?: string;
  },
) {
  const rows = await tx.query<{ id: string; job_id: string; match_status: string }>(
    `SELECT id, job_id, match_status FROM finance.invoice_extractions WHERE id = $1`,
    [extractionId],
  );
  if (rows.length === 0) return null;
  const ext = rows[0]!;

  if (action === 'reject') {
    await tx.query(
      `UPDATE finance.invoice_extractions
          SET match_status = 'rejected', reviewed_by = $2, reviewed_at = now()
        WHERE id = $1`,
      [extractionId, ctx.principal.id],
    );
    await tx.query(`UPDATE finance.invoice_ocr_jobs SET status = 'rejected' WHERE id = $1`, [ext.job_id]);
    return { id: extractionId, status: 'rejected' };
  }

  // Finance-approved gate: marks extraction approved and ready for bill posting
  await tx.query(
    `UPDATE finance.invoice_extractions
        SET match_status = 'approved',
            vendor_id = COALESCE($2::uuid, vendor_id),
            purchase_order_id = COALESCE($3::uuid, purchase_order_id),
            invoice_number = COALESCE($4, invoice_number),
            invoice_date = COALESCE($5::date, invoice_date),
            total_paise = COALESCE($6::bigint, total_paise),
            corrected_json = $7::jsonb,
            reviewed_by = $8,
            reviewed_at = now()
      WHERE id = $1`,
    [
      extractionId,
      overrides?.vendorId ?? null,
      overrides?.purchaseOrderId ?? null,
      overrides?.invoiceNumber ?? null,
      overrides?.invoiceDate ?? null,
      overrides?.totalPaise ?? null,
      JSON.stringify(overrides ?? {}),
      ctx.principal.id,
    ],
  );
  await tx.query(`UPDATE finance.invoice_ocr_jobs SET status = 'approved' WHERE id = $1`, [ext.job_id]);
  return { id: extractionId, status: 'approved' };
}
