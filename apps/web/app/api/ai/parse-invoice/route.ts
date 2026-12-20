import { NextResponse } from 'next/server';
import { currentCredential } from '../../../../lib/session';
import { paise, shareBasisPoints } from '@cog/money';

export const maxDuration = 30;

interface ParsedInvoiceFields {
  readonly invoiceNumber?: string;
  readonly invoiceDate?: string;
  readonly gstin?: string;
  readonly poNumber?: string;
  readonly taxableAmount?: string;
  readonly cgst?: string;
  readonly sgst?: string;
  readonly igst?: string;
  readonly gstAmount?: string;
  readonly totalAmount?: string;
  readonly vendorName?: string;
}

function computeConfidenceBp(fields: ParsedInvoiceFields): number {
  const keys: Array<keyof ParsedInvoiceFields> = [
    'invoiceNumber',
    'invoiceDate',
    'gstin',
    'taxableAmount',
    'totalAmount',
    'vendorName',
  ];
  const present = keys.filter((k) => Boolean(fields[k]?.trim())).length;
  return shareBasisPoints(paise(BigInt(present)), paise(BigInt(keys.length)));
}

function extractTextFallback(buffer: Buffer): ParsedInvoiceFields {
  const raw = buffer.toString('latin1');
  const clean = raw.replace(/[^\x20-\x7E\r\n]/g, ' ');

  const amountAfter = (pattern: RegExp): string | undefined => {
    const match = clean.match(pattern);
    if (!match?.[1]) return undefined;
    const normalized = match[1].replace(/,/g, '').trim();
    return /^\d+(\.\d{1,2})?$/.test(normalized) ? normalized : undefined;
  };

  const taxableAmount = amountAfter(/(?:taxable\s*(?:value|amount)|sub\s+total|subtotal)\s*[:\-]?\s*(?:rs\.?|inr|₹)?\s*([\d,]+\.\d{2}|\d[\d,]*)/i);
  const gstAmount = amountAfter(/(?:total\s+gst|gst\s+amount|igst|cgst\s?\+\s?sgst|tax\s+amount)\s*[:\-]?\s*(?:rs\.?|inr|₹)?\s*([\d,]+\.\d{2}|\d[\d,]*)/i);
  const totalAmount = amountAfter(/(?:grand\s+total|invoice\s+total|total\s+amount|net\s+payable)\s*[:\-]?\s*(?:rs\.?|inr|₹)?\s*([\d,]+\.\d{2}|\d[\d,]*)/i);
  const invMatch = clean.match(/(?:invoice\s*(?:no\.?|number|#)|bill\s*no\.?)\s*[:\-]?\s*([A-Z0-9\/\-]{3,32})/i);
  const dateMatch = clean.match(/(\d{4}-\d{2}-\d{2})/);
  const gstinMatch = clean.match(/\b([0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]Z[0-9A-Z])\b/);
  const poMatch = clean.match(/(?:po\s*(?:no\.?|number|#)|purchase\s*order)\s*[:\-]?\s*([A-Z0-9\/\-]{3,32})/i);

  return {
    ...(invMatch?.[1] ? { invoiceNumber: invMatch[1].trim() } : {}),
    ...(dateMatch?.[1] ? { invoiceDate: dateMatch[1] } : {}),
    ...(gstinMatch?.[1] ? { gstin: gstinMatch[1] } : {}),
    ...(poMatch?.[1] ? { poNumber: poMatch[1].trim() } : {}),
    ...(taxableAmount !== undefined ? { taxableAmount } : {}),
    ...(gstAmount !== undefined ? { gstAmount } : {}),
    ...(totalAmount !== undefined ? { totalAmount } : {}),
  };
}

export async function POST(request: Request): Promise<Response> {
  const credential = await currentCredential();
  if (!credential) {
    return NextResponse.json({ ok: false, error: 'Sign in required.' }, { status: 401 });
  }
  try {
    const formData = await request.formData();
    const file = formData.get('file');
    if (!(file instanceof File)) {
      return NextResponse.json({ ok: false, error: 'Attach a PDF or image file first.' }, { status: 400 });
    }
    if (file.size > 5 * 1024 * 1024) {
      return NextResponse.json({ ok: false, error: 'File must be 5 MB or smaller.' }, { status: 400 });
    }

    const arrayBuffer = await file.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    const apiKey = process.env['GEMINI_API_KEY'];

    if (apiKey) {
      const mimeType = file.type || 'application/pdf';
      const base64 = buffer.toString('base64');
      const prompt =
        'Extract Indian GST tax invoice fields as strict JSON with keys: ' +
        'invoiceNumber (string), invoiceDate (YYYY-MM-DD), gstin (15-char GSTIN), poNumber (string), ' +
        'taxableAmount (numeric string, no commas), cgst (numeric string), sgst (numeric string), igst (numeric string), ' +
        'gstAmount (numeric string, sum of CGST+SGST or IGST, no commas), totalAmount (numeric string, no commas), vendorName (string). ' +
        'Omit any key you cannot read reliably. Return JSON only.';

      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }, { inlineData: { mimeType, data: base64 } }] }],
            generationConfig: { responseMimeType: 'application/json' },
          }),
        },
      );

      if (res.ok) {
        const payload = (await res.json()) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        const text = payload.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
        try {
          const parsed = JSON.parse(text) as ParsedInvoiceFields;
          return NextResponse.json({
            ok: true,
            source: 'gemini',
            engine: 'gemini-2.5-flash',
            confidenceBp: computeConfidenceBp(parsed),
            fields: parsed,
          });
        } catch {
          // Fall through to text fallback if model returned non-JSON.
        }
      }
    }

    const fallback = extractTextFallback(buffer);
    return NextResponse.json({
      ok: true,
      source: 'text',
      engine: 'regex-text',
      confidenceBp: computeConfidenceBp(fallback),
      fields: fallback,
    });
  } catch {
    return NextResponse.json({ ok: false, error: 'Could not read the uploaded invoice.' }, { status: 500 });
  }
}
