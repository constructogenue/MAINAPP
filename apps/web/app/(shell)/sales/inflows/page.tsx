'use client';

import { useCallback, useEffect, useState } from 'react';
import { formatIndianRupees, parseRupeesToWire } from '@cog/money';

interface ProjectItem {
  id: string;
  code: string;
  name: string;
  clientName: string;
}

interface InflowItem {
  id: string;
  receivedOn: string;
  amount: string;
  tdsDeducted: string;
  mode: string;
  reference: string;
  notes: string;
}

export default function ClientInflowsPage() {
  const [projects, setProjects] = useState<ProjectItem[]>([]);
  const [projectId, setProjectId] = useState('');
  const [inflows, setInflows] = useState<InflowItem[]>([]);
  const [totalAmount, setTotalAmount] = useState('0');
  const [receivedOn, setReceivedOn] = useState(() => new Date().toISOString().slice(0, 10));
  const [amountRupees, setAmountRupees] = useState('');
  const [tdsRupees, setTdsRupees] = useState('0');
  const [mode, setMode] = useState('NEFT');
  const [reference, setReference] = useState('');
  const [notes, setNotes] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);

  const loadInflows = useCallback(async (pid: string) => {
    if (!pid) return;
    try {
      const res = await fetch(`/api/erp/money/projects/${pid}/inflows`);
      if (res.ok) {
        const data = await res.json();
        setInflows(data.items ?? []);
        setTotalAmount(data.totalAmount ?? '0');
      } else {
        setMsg('Could not load client inflows for this project.');
      }
    } catch {
      setMsg('Network error loading client inflows.');
    }
  }, []);

  useEffect(() => {
    void (async () => {
      try {
        const res = await fetch('/api/erp/projects?limit=100');
        if (res.ok) {
          const data = await res.json();
          const items: ProjectItem[] = data.items ?? [];
          setProjects(items);
          if (items[0]) {
            setProjectId(items[0].id);
            await loadInflows(items[0].id);
          }
        } else {
          setMsg('Could not load projects.');
        }
      } catch {
        setMsg('Network error loading projects.');
      }
    })();
  }, [loadInflows]);

  async function handleRecord(e: React.FormEvent) {
    e.preventDefault();
    if (!projectId) return;
    setBusy(true);
    setMsg('');
    try {
      const amount = parseRupeesToWire(amountRupees || '0', 'Amount');
      const tdsDeducted = parseRupeesToWire(tdsRupees || '0', 'TDS');
      const res = await fetch(`/api/erp/money/projects/${projectId}/inflows`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ receivedOn, amount, tdsDeducted, mode, reference, notes }),
      });
      const out = await res.json();
      if (!res.ok) {
        setMsg(out.message || out.error || 'Could not record inflow');
      } else {
        setMsg('Client inflow recorded.');
        setAmountRupees('');
        setReference('');
        setNotes('');
        await loadInflows(projectId);
      }
    } catch (err) {
      setMsg(err instanceof Error ? err.message : 'Invalid amount');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="erp-page">
      <div className="erp-head">
        <div>
          <h1 className="erp-title">Client Inflows</h1>
          <p className="erp-sub">Advance receipts, milestone collections, and client payment ledger by project.</p>
        </div>
        <select
          className="erp-select"
          value={projectId}
          onChange={(e) => {
            setProjectId(e.target.value);
            void loadInflows(e.target.value);
          }}
        >
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.code} — {p.clientName}
            </option>
          ))}
        </select>
      </div>

      {msg && <div className="erp-notice">{msg}</div>}

      <div className="erp-kpis">
        <div className="erp-kpi">
          <div className="erp-kpi-label">Total Project Inflow</div>
          <div className="erp-kpi-val" style={{ color: '#166534' }}>{formatIndianRupees(totalAmount)}</div>
        </div>
        <div className="erp-kpi">
          <div className="erp-kpi-label">Entries Recorded</div>
          <div className="erp-kpi-val">{inflows.length}</div>
        </div>
      </div>

      <form onSubmit={handleRecord} className="erp-card">
        <div className="erp-card-head">Record Client Inflow / Advance</div>
        <div className="erp-card-body erp-form-row" style={{ alignItems: 'flex-end' }}>
          <label className="erp-field">
            <span>Received Date</span>
            <input type="date" required className="erp-input" value={receivedOn} onChange={(e) => setReceivedOn(e.target.value)} />
          </label>
          <label className="erp-field">
            <span>Amount (INR)</span>
            <input required placeholder="e.g. 250000" className="erp-input" value={amountRupees} onChange={(e) => setAmountRupees(e.target.value)} />
          </label>
          <label className="erp-field">
            <span>TDS Deducted (INR)</span>
            <input placeholder="0" className="erp-input" value={tdsRupees} onChange={(e) => setTdsRupees(e.target.value)} />
          </label>
          <label className="erp-field">
            <span>Mode</span>
            <select className="erp-select" value={mode} onChange={(e) => setMode(e.target.value)}>
              <option value="NEFT">NEFT</option>
              <option value="RTGS">RTGS</option>
              <option value="IMPS">IMPS</option>
              <option value="UPI">UPI</option>
              <option value="Cheque">Cheque</option>
            </select>
          </label>
          <label className="erp-field" style={{ flex: 1 }}>
            <span>UTR / Reference</span>
            <input placeholder="Bank reference" className="erp-input" value={reference} onChange={(e) => setReference(e.target.value)} />
          </label>
          <label className="erp-field" style={{ flex: 1 }}>
            <span>Notes</span>
            <input placeholder="Advance / milestone note" className="erp-input" value={notes} onChange={(e) => setNotes(e.target.value)} />
          </label>
          <button type="submit" disabled={busy} className="erp-btn erp-btn-primary">
            {busy ? 'Saving...' : 'Record Inflow'}
          </button>
        </div>
      </form>

      <div className="erp-card">
        <div className="erp-table-wrap">
          <table className="erp-table">
            <thead>
              <tr>
                <th>Date</th>
                <th>Mode</th>
                <th>Reference</th>
                <th>Notes</th>
                <th>TDS</th>
                <th>Amount</th>
              </tr>
            </thead>
            <tbody>
              {inflows.length === 0 ? (
                <tr>
                  <td colSpan={6} style={{ textAlign: 'center', color: 'var(--neutral-700)', padding: 24 }}>
                    No inflows recorded for this project yet.
                  </td>
                </tr>
              ) : (
                inflows.map((r) => (
                  <tr key={r.id}>
                    <td className="erp-mono">{r.receivedOn}</td>
                    <td>{r.mode}</td>
                    <td className="erp-mono">{r.reference || '—'}</td>
                    <td>{r.notes || '—'}</td>
                    <td className="erp-mono">{formatIndianRupees(r.tdsDeducted)}</td>
                    <td className="erp-mono"><strong>{formatIndianRupees(r.amount)}</strong></td>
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
