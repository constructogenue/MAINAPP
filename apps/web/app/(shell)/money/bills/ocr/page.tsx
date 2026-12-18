'use client';

import { useEffect, useState } from 'react';
import { add, formatIndianRupees, fromWire, parseRupeesToWire, toWire, ZERO } from '@cog/money';

interface OcrQueueItem {
  jobId: string;
  extractionId: string;
  fileName: string;
  ocrEngine: string;
  vendorLegalName: string;
  vendorGstin: string;
  invoiceNumber: string;
  invoiceDate: string | null;
  poReference: string;
  totalPaise: string;
  validationFlags: string[];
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
      if (!parsedRes.ok || !parsed.ok) {
        setMsg(parsed.error || 'Failed to parse invoice file.');
        return;
      }
      const d = parsed.fields ?? {};
      const toWire = (v: unknown) => {
        const str = String(v ?? '').replace(/,/g, '').trim();
        if (!str) return '0';
        try {
          return parseRupeesToWire(str, 'Amount');
        } catch {
          return '0';
        }
      };

      const saveRes = await fetch('/api/erp/finance/ocr-invoices', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          fileName: file.name,
          mimeType: file.type || 'application/pdf',
          fileSizeBytes: file.size,
          ocrEngine: parsed.engine || parsed.source || 'regex-text',
          confidenceBp: typeof parsed.confidenceBp === 'number' ? parsed.confidenceBp : 0,
          vendorLegalName: d.vendorName || '',
          vendorGstin: d.gstin || '',
          invoiceNumber: d.invoiceNumber || '',
          invoiceDate: d.invoiceDate || null,
          poReference: d.poNumber || '',
          taxablePaise: toWire(d.taxableAmount),
          cgstPaise: toWire(d.cgst),
          sgstPaise: toWire(d.sgst),
          igstPaise: toWire(d.igst),
          totalPaise: toWire(d.totalAmount),
          rawExtractedJson: d,
          matchMode,
        }),
      });
      if (saveRes.ok) {
        setMsg('Invoice extracted and queued for finance verification.');
        await load();
      } else {
        const err = await saveRes.json().catch(() => ({}));
        setMsg(err.message || err.error || 'Failed to queue OCR extraction.');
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
    <div className="erp-page">
      <div className="erp-head">
        <div>
          <h1 className="erp-title">Invoice OCR &amp; 2/3-Way PO Matching</h1>
          <p className="erp-sub">
            Upload vendor GST invoices. Extractions remain draft until verified and approved by Finance.
          </p>
        </div>
        <div className="erp-actions">
          <select value={matchMode} onChange={(e) => setMatchMode(e.target.value as 'two_way' | 'three_way')} className="erp-select" style={{ width: '240px' }}>
            <option value="two_way">2-Way Match (PO vs Invoice)</option>
            <option value="three_way">3-Way Match (PO + GRN vs Invoice)</option>
          </select>
          <label className="erp-btn erp-btn-primary">
            {busy ? 'Processing...' : 'Upload Invoice'}
            <input type="file" accept=".pdf,image/*" onChange={handleFileUpload} style={{ display: 'none' }} disabled={busy} />
          </label>
        </div>
      </div>

      {msg && <div className="erp-notice">{msg}</div>}

      <div className="erp-kpis">
        <div className="erp-kpi">
          <div className="erp-kpi-label">Queued Invoices</div>
          <div className="erp-kpi-val">{items.length}</div>
        </div>
        <div className="erp-kpi">
          <div className="erp-kpi-label">Pending Review</div>
          <div className="erp-kpi-val" style={{ color: '#92400e' }}>{items.filter((i) => i.matchStatus !== 'approved' && i.matchStatus !== 'rejected').length}</div>
        </div>
        <div className="erp-kpi">
          <div className="erp-kpi-label">Approved</div>
          <div className="erp-kpi-val" style={{ color: '#166534' }}>{items.filter((i) => i.matchStatus === 'approved').length}</div>
        </div>
        <div className="erp-kpi">
          <div className="erp-kpi-label">Total Extracted</div>
          <div className="erp-kpi-val">
            {formatIndianRupees((() => {
              let sum = ZERO;
              for (const i of items) sum = add(sum, fromWire(i.totalPaise || '0'));
              return toWire(sum);
            })())}
          </div>
        </div>
      </div>

      <div className="erp-dropzone">
        <div>
          <strong style={{ fontSize: 14 }}>Upload Vendor GST Invoice (PDF, PNG, JPG)</strong>
          <div className="erp-sub">AI extracts GSTIN, invoice number, taxable value, CGST, SGST, IGST &amp; matches against PO/GRN.</div>
        </div>
        <label className="erp-btn erp-btn-primary">
          {busy ? 'Extracting...' : 'Select Invoice File'}
          <input type="file" accept=".pdf,image/*" onChange={handleFileUpload} style={{ display: 'none' }} disabled={busy} />
        </label>
      </div>

      <div className="erp-card">
        <div className="erp-table-wrap">
          <table className="erp-table">
            <thead>
              <tr>
                <th>File / Invoice</th>
                <th>Vendor &amp; GSTIN</th>
                <th>PO Ref</th>
                <th>Total (INR)</th>
                <th>Match &amp; Flags</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              {items.length === 0 ? (
                <tr>
                  <td colSpan={6} style={{ textAlign: 'center', color: 'var(--neutral-700)', padding: '24px' }}>
                    No OCR invoices queued yet.
                  </td>
                </tr>
              ) : (
                items.map((item) => (
                  <tr key={item.jobId}>
                    <td>
                      <strong>{item.invoiceNumber || item.fileName}</strong>
                      <div className="erp-sub">{item.invoiceDate || 'No date'} · {item.ocrEngine}</div>
                    </td>
                    <td>
                      <div>{item.vendorLegalName || 'Unknown'}</div>
                      <div className="erp-mono">{item.vendorGstin || 'No GSTIN'}</div>
                    </td>
                    <td className="erp-mono">{item.poReference || '—'}</td>
                    <td><strong>{formatIndianRupees(item.totalPaise || '0')}</strong></td>
                    <td>
                      <span className="erp-badge erp-badge-gray">{item.matchStatus}</span>
                      {item.validationFlags?.length > 0 && (
                        <div className="erp-sub" style={{ color: '#b91c1c' }}>{item.validationFlags.join(', ')}</div>
                      )}
                    </td>
                    <td>
                      {item.matchStatus !== 'approved' && item.matchStatus !== 'rejected' && (
                        <div className="erp-actions">
                          <button onClick={() => handleReview(item.extractionId, 'approve')} className="erp-btn erp-btn-sm erp-btn-success">
                            Approve
                          </button>
                          <button onClick={() => handleReview(item.extractionId, 'reject')} className="erp-btn erp-btn-sm erp-btn-danger">
                            Reject
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
