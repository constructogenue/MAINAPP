import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { tenantOf, txOf } from '@cog/service-kit';
import { listOcrQueue, recordOcrExtraction, reviewOcrExtraction, type TxLike } from '../application/ocr-bills.js';

const db = (c: Context): TxLike => txOf(c) as unknown as TxLike;

export function ocrBillRoutes(): Hono {
  const app = new Hono();

  app.get('/ocr-invoices', async (c) => {
    return c.json({ items: await listOcrQueue(db(c)) });
  });

  app.post('/ocr-invoices', async (c) => {
    const body = z
      .object({
        fileName: z.string().min(1),
        mimeType: z.string().min(1).default('application/pdf'),
        fileSizeBytes: z.number().int().min(0).default(0),
        ocrEngine: z.string().default('gemini+regex'),
        confidenceBp: z.number().int().min(0).max(10000).default(8500),
        vendorLegalName: z.string().default(''),
        vendorGstin: z.string().default(''),
        invoiceNumber: z.string().default(''),
        invoiceDate: z.string().nullable().default(null),
        poReference: z.string().default(''),
        taxablePaise: z.string().regex(/^\d+$/).default('0'),
        cgstPaise: z.string().regex(/^\d+$/).default('0'),
        sgstPaise: z.string().regex(/^\d+$/).default('0'),
        igstPaise: z.string().regex(/^\d+$/).default('0'),
        additionalPaise: z.string().regex(/^\d+$/).default('0'),
        roundOffPaise: z.string().regex(/^-?\d+$/).default('0'),
        totalPaise: z.string().regex(/^\d+$/).default('0'),
        linesJson: z.array(z.unknown()).optional(),
        rawExtractedJson: z.record(z.string(), z.unknown()).optional(),
        matchMode: z.enum(['two_way', 'three_way']).default('two_way'),
      })
      .parse(await c.req.json());

    const res = await recordOcrExtraction(db(c), tenantOf(c), {
      fileName: body.fileName,
      mimeType: body.mimeType,
      fileSizeBytes: body.fileSizeBytes,
      ocrEngine: body.ocrEngine,
      confidenceBp: body.confidenceBp,
      vendorLegalName: body.vendorLegalName,
      vendorGstin: body.vendorGstin,
      invoiceNumber: body.invoiceNumber,
      invoiceDate: body.invoiceDate,
      poReference: body.poReference,
      taxablePaise: body.taxablePaise,
      cgstPaise: body.cgstPaise,
      sgstPaise: body.sgstPaise,
      igstPaise: body.igstPaise,
      additionalPaise: body.additionalPaise,
      roundOffPaise: body.roundOffPaise,
      totalPaise: body.totalPaise,
      matchMode: body.matchMode,
      ...(body.linesJson !== undefined ? { linesJson: body.linesJson } : {}),
      ...(body.rawExtractedJson !== undefined ? { rawExtractedJson: body.rawExtractedJson } : {}),
    });
    return c.json(res, 201);
  });

  app.post('/ocr-invoices/:id/review', async (c) => {
    const body = z
      .object({
        action: z.enum(['approve', 'reject']),
        vendorId: z.string().uuid().nullable().optional(),
        purchaseOrderId: z.string().uuid().nullable().optional(),
        invoiceNumber: z.string().optional(),
        invoiceDate: z.string().nullable().optional(),
        totalPaise: z.string().regex(/^\d+$/).optional(),
      })
      .parse(await c.req.json());

    const res = await reviewOcrExtraction(db(c), tenantOf(c), c.req.param('id'), body.action, {
      ...(body.vendorId !== undefined ? { vendorId: body.vendorId } : {}),
      ...(body.purchaseOrderId !== undefined ? { purchaseOrderId: body.purchaseOrderId } : {}),
      ...(body.invoiceNumber !== undefined ? { invoiceNumber: body.invoiceNumber } : {}),
      ...(body.invoiceDate !== undefined ? { invoiceDate: body.invoiceDate } : {}),
      ...(body.totalPaise !== undefined ? { totalPaise: body.totalPaise } : {}),
    });
    return res ? c.json(res) : c.json({ error: 'Not found' }, 404);
  });

  return app;
}
