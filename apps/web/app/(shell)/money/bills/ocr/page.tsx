'use client';

import { useEffect, useState } from 'react';

interface OcrQueueItem {
  jobId: string;
  extractionId: string;
  fileName: string;
  jobStatus: string;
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
  totalPaise: string;
  validationFlags: string[];
  matchMode: 'two_way' | 'three_way';
  matchStatus: string;
}

export default function InvoiceOcrPage() {
  const [items, setItems] = useState<OcrQueueItem[]>([]);
  const [matchMode, setMatchMode] = useState<'two_way' | 'three_way'>('two_way');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');

  async function load() {
    const res = await fetch('/api/erp/finance/ocr-invoices').then((r) => r.json());
    setItems(res.items ?? []);
  }

  useEffect(() => {
    void load();
  }, []);

  async function handleFileUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setBusy(true);
    setMsg('Extracting invoice fields via OCR...');
    try {
      const formData = new FormData();
      formData.append('file', file);
      const parsedRes = await fetch('/api/ai/parse-invoice', { method: 'POST', body: formData });
      const parsed = await parsedRes.json();
      const d = parsed.data ?? {};
      const toPaise = (v: unknown) => String(Math.round((Number(v) || 0) * 100));

      const saveRes = await fetch('/api/erp/finance/ocr-invoices', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          fileName: file.name,
          mimeType: file.type || 'application/pdf',
          fileSizeBytes: file.size,
          ocrEngine: parsed.engine || 'gemini+regex',
          confidenceBp: 8500,
          vendorLegalName: d.vendorName || '',
          vendorGstin: d.gstin || '',
          invoiceNumber: d.invoiceNumber || '',
          invoiceDate: d.invoiceDate || null,
          poReference: d.poNumber || '',
          taxablePaise: toPaise(d.taxableAmount),
          cgstPaise: toPaise(d.cgst),
          sgstPaise: toPaise(d.sgst),
          igstPaise: toPaise(d.igst),
          totalPaise: toPaise(d.totalAmount),
          rawExtractedJson: d,
          matchMode,
        }),
      });
      if (saveRes.ok) {
        setMsg('Invoice extracted and queued for finance verification.');
        await load();
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleReview(extractionId: string, action: 'approve' | 'reject') {
    const res = await fetch(`/api/erp/finance/ocr-invoices/${extractionId}/review`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action }),
    });
    if (res.ok) {
      setMsg(`OCR extraction ${action}d`);
      await load();
    }
  }

  return (
    <div className="space-y-6 p-6">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-stone-200 pb-4">
        <div>
          <h1 className="text-2xl font-semibold text-stone-900">Invoice OCR &amp; 2/3-Way PO Matching</h1>
          <p className="text-sm text-stone-600">
            Upload vendor GST invoices. Extractions remain draft until verified and approved by Finance.
          </p>
        </div>
        <div className="flex items-center gap-3">
          <select
            value={matchMode}
            onChange={(e) => setMatchMode(e.target.value as 'two_way' | 'three_way')}
            className="rounded border border-stone-300 px-3 py-1.5 text-sm"
          >
            <option value="two_way">2-Way Match (PO vs Invoice)</option>
            <option value="three_way">3-Way Match (PO + GRN vs Invoice)</option>
          </select>
          <label className="cursor-pointer rounded bg-stone-900 px-4 py-2 text-sm font-medium text-white">
            {busy ? 'Processing...' : 'Upload Invoice'}
            <input type="file" accept=".pdf,image/*" onChange={handleFileUpload} className="hidden" disabled={busy} />
          </label>
        </div>
      </div>

      {msg && <div className="rounded bg-amber-50 px-3 py-2 text-xs font-medium text-amber-900">{msg}</div>}

      <div className="overflow-x-auto rounded-lg border border-stone-200 bg-white">
        <table className="w-full text-left text-sm">
          <thead className="bg-stone-50 text-xs uppercase text-stone-500">
            <tr>
              <th className="px-4 py-3">File / Invoice</th>
              <th className="px-4 py-3">Vendor &amp; GSTIN</th>
              <th className="px-4 py-3">PO Ref</th>
              <th className="px-4 py-3">Total (INR)</th>
              <th className="px-4 py-3">Match &amp; Flags</th>
              <th className="px-4 py-3">Action</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-stone-100">
            {items.length === 0 ? (
              <tr>
                <td colSpan={6} className="px-4 py-8 text-center text-stone-500">
                  No OCR invoices queued yet.
                </td>
              </tr>
            ) : (
              items.map((item) => (
                <tr key={item.jobId}>
                  <td className="px-4 py-3">
                    <div className="font-medium">{item.invoiceNumber || item.fileName}</div>
                    <div className="text-xs text-stone-500">{item.invoiceDate || 'No date'} · {item.ocrEngine}</div>
                  </td>
                  <td className="px-4 py-3">
                    <div>{item.vendorLegalName || 'Unknown'}</div>
                    <div className="font-mono text-xs text-stone-500">{item.vendorGstin || 'No GSTIN'}</div>
                  </td>
                  <td className="px-4 py-3 font-mono text-xs">{item.poReference || '—'}</td>
                  <td className="px-4 py-3 font-medium">₹{(Number(item.totalPaise) / 100).toLocaleString('en-IN')}</td>
                  <td className="px-4 py-3">
                    <span className="rounded bg-stone-100 px-2 py-0.5 text-xs capitalize">{item.matchStatus}</span>
                    {item.validationFlags?.length > 0 && (
                      <div className="mt-1 text-[11px] text-rose-700">{item.validationFlags.join(', ')}</div>
                    )}
                  </td>
                  <td className="px-4 py-3 space-x-2">
                    {item.matchStatus !== 'approved' && item.matchStatus !== 'rejected' && (
                      <>
                        <button
                          onClick={() => handleReview(item.extractionId, 'approve')}
                          className="rounded bg-emerald-700 px-2.5 py-1 text-xs text-white"
                        >
                          Approve
                        </button>
                        <button
                          onClick={() => handleReview(item.extractionId, 'reject')}
                          className="rounded bg-rose-700 px-2.5 py-1 text-xs text-white"
                        >
                          Reject
                        </button>
                      </>
                    )}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
