'use client';

import { useState, useTransition, type ReactNode } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import type { PaymentRequestRecord } from '@cog/contracts';
import { formatIndianRupees } from '@cog/money';
import { DayDate, MoneyExact, Pill } from '@cog/design-system';
import { batchApprovePaymentRequestsAction } from './actions';
import { RequestDecisionButtons } from './remit-button';

export interface PrRowContext {
  request: PaymentRequestRecord;
  poPaid: string | null;
  poBalance: string | null;
  projectInflow: string | null;
  projectOutflow: string | null;
  projectCollectionPct: number | null;
  projectContractValue: string | null;
  projectCommitted: string | null;
  projectNetCash: string | null;
  projectHealth: string | null;
}

const PENDING_STAGES = new Set(['procurement', 'finance', 'director']);

export function PaymentRequestsTable({ rows }: { rows: readonly PrRowContext[] }): ReactNode {
  const router = useRouter();
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [isPending, startTransition] = useTransition();
  const [resultMsg, setResultMsg] = useState('');

  const pendingRows = rows.filter((r) => PENDING_STAGES.has(r.request.stage));
  const selectedSet = new Set(selectedIds);
  const selectedRows = rows.filter((r) => selectedSet.has(r.request.id));

  const allPendingSelected = pendingRows.length > 0 && pendingRows.every((r) => selectedSet.has(r.request.id));

  const toggleAll = () => {
    if (allPendingSelected) setSelectedIds([]);
    else setSelectedIds(pendingRows.map((r) => r.request.id));
  };

  const toggleOne = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  // Unique project health cards for the selected payment requests (just like PTS)
  const selectedProjects = (() => {
    const map = new Map<
      string,
      {
        projectId: string;
        projectName: string;
        health: string;
        contractValue: string | null;
        inflow: string | null;
        collectionPct: number | null;
        committed: string | null;
        outflow: string | null;
        netCash: string | null;
        selectedNetTotal: bigint;
        count: number;
      }
    >();
    for (const r of selectedRows) {
      const pid = r.request.projectId || 'general';
      const existing = map.get(pid);
      const amt = BigInt(r.request.netAmount || '0');
      if (existing) {
        existing.selectedNetTotal += amt;
        existing.count += 1;
      } else {
        map.set(pid, {
          projectId: pid,
          projectName: r.request.projectName || 'General / Unlinked',
          health: r.projectHealth ?? 'on_track',
          contractValue: r.projectContractValue,
          inflow: r.projectInflow,
          collectionPct: r.projectCollectionPct,
          committed: r.projectCommitted,
          outflow: r.projectOutflow,
          netCash: r.projectNetCash,
          selectedNetTotal: amt,
          count: 1,
        });
      }
    }
    return [...map.values()];
  })();

  const totalSelectedNet = selectedRows.reduce((acc, r) => acc + BigInt(r.request.netAmount || '0'), 0n);

  const handleBatchApprove = () => {
    if (selectedRows.length === 0) return;
    setResultMsg('');
    startTransition(async () => {
      const res = await batchApprovePaymentRequestsAction(
        selectedRows.map((r) => ({
          id: r.request.id,
          stage: r.request.stage,
          requestedAmount: r.request.requestedAmount,
          tdsAmount: r.request.tdsAmount,
        })),
      );
      setResultMsg(res.message);
      setSelectedIds([]);
      router.refresh();
    });
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
      {resultMsg ? <div className="erp-notice">{resultMsg}</div> : null}

      {selectedRows.length > 0 ? (
        <div className="erp-card" style={{ borderColor: '#8a4b08', background: '#fdf8f3' }}>
          <div className="erp-card-head" style={{ background: '#faefe2' }}>
            <span>
              Selected {selectedRows.length} payment{selectedRows.length === 1 ? '' : 's'} · Total Net Payable:{' '}
              <strong>{formatIndianRupees(totalSelectedNet.toString())}</strong>
            </span>
            <div className="erp-actions">
              <button type="button" className="erp-btn erp-btn-sm" onClick={() => setSelectedIds([])} disabled={isPending}>
                Clear
              </button>
              <button
                type="button"
                className="erp-btn erp-btn-sm erp-btn-primary"
                onClick={handleBatchApprove}
                disabled={isPending}
              >
                {isPending ? 'Approving...' : `Approve Selected (${selectedRows.length})`}
              </button>
            </div>
          </div>
          <div className="erp-card-body">
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '10px' }}>
              {selectedProjects.map((p) => (
                <div key={p.projectId} className="erp-kpi" style={{ padding: '10px 12px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                    <strong style={{ fontSize: '13px' }}>{p.projectName}</strong>
                    <span
                      className={`erp-badge ${
                        p.health === 'over_budget' || p.health === 'delayed'
                          ? 'erp-badge-red'
                          : p.health === 'at_risk'
                            ? 'erp-badge-amber'
                            : 'erp-badge-green'
                      }`}
                    >
                      {p.health.replace('_', ' ')}
                    </span>
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '4px', fontSize: '12px', color: 'var(--neutral-800)' }}>
                    <span>Contract: {p.contractValue ? formatIndianRupees(p.contractValue) : '—'}</span>
                    <span>Inflow: {p.inflow ? formatIndianRupees(p.inflow) : '—'} {p.collectionPct !== null ? `(${p.collectionPct}%)` : ''}</span>
                    <span>Committed: {p.committed ? formatIndianRupees(p.committed) : '—'}</span>
                    <span>Paid Out: {p.outflow ? formatIndianRupees(p.outflow) : '—'}</span>
                    <span>Net Cash: {p.netCash ? formatIndianRupees(p.netCash) : '—'}</span>
                    <span><strong>Batch ({p.count}): {formatIndianRupees(p.selectedNetTotal.toString())}</strong></span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      ) : null}

      <div className="tbl-wrap">
        <table className="tbl" data-stack="fields">
          <thead>
            <tr>
              <th style={{ width: '32px' }}>
                <input
                  type="checkbox"
                  aria-label="Select all pending payment requests"
                  checked={allPendingSelected}
                  disabled={pendingRows.length === 0}
                  onChange={toggleAll}
                />
              </th>
              <th>ID</th>
              <th>Vendor / Project</th>
              <th>Mode</th>
              <th className="num">P.O Value</th>
              <th className="num">Paid</th>
              <th className="num">Requested / TDS</th>
              <th className="num">Net payable</th>
              <th className="num">Current PO balance</th>
              <th>Status</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ request: req, poPaid, poBalance, projectInflow, projectOutflow, projectCollectionPct }) => {
              const isPendingRow = PENDING_STAGES.has(req.stage);
              const checked = selectedSet.has(req.id);
              return (
                <tr key={req.id}>
                  <td>
                    <input
                      type="checkbox"
                      aria-label={`Select ${req.requestNo}`}
                      checked={checked}
                      disabled={!isPendingRow}
                      onChange={() => toggleOne(req.id)}
                    />
                  </td>
                  <td data-label="Request">
                    <strong>{req.requestNo}</strong>
                    <div className="sub"><DayDate iso={req.createdAt} /></div>
                  </td>
                  <td data-label="Vendor / Project">
                    <strong>{req.vendorName}</strong>
                    <div className="sub">
                      {req.projectName || 'General'}
                      {req.poNumber ? ` · ${req.poNumber}` : ''}
                    </div>
                  </td>
                  <td data-label="Mode"><Pill tone="idle">{req.paymentMode}</Pill></td>
                  <td data-label="PO value" className="num"><MoneyExact wire={req.poValue} /></td>
                  <td data-label="Paid" className="num">{!req.purchaseOrderId ? 'No PO' : poPaid !== null ? <MoneyExact wire={poPaid} /> : 'Unavailable'}</td>
                  <td data-label="Requested / TDS" className="num">
                    <MoneyExact wire={req.requestedAmount} />
                    <div className="muted">TDS <MoneyExact wire={req.tdsAmount} /></div>
                  </td>
                  <td data-label="Net payable" className="num"><strong><MoneyExact wire={req.netAmount} /></strong></td>
                  <td data-label="Current PO balance" className="num">{!req.purchaseOrderId ? 'No PO' : poBalance !== null ? <MoneyExact wire={poBalance} /> : 'Unavailable'}</td>
                  <td data-label="Stage">
                    <Pill
                      tone={
                        req.stage === 'remitted' || req.stage === 'approved'
                          ? 'ok'
                          : req.stage === 'rejected'
                            ? 'bad'
                            : 'waiting'
                      }
                    >
                      {req.stage}
                    </Pill>
                  </td>
                  <td data-label="Action">
                    {req.stage === 'rejected' || isPendingRow ? (
                      <RequestDecisionButtons
                        request={req}
                        poPaid={poPaid}
                        poBalance={poBalance}
                        projectInflow={projectInflow}
                        projectOutflow={projectOutflow}
                        projectCollectionPct={projectCollectionPct}
                      />
                    ) : req.stage === 'approved' ? (
                      <Link className="btn sm" href="/reports">
                        Remit in Reports
                      </Link>
                    ) : req.stage === 'remitted' ? (
                      <span className="muted">UTR: {req.utrReference}</span>
                    ) : (
                      <span className="muted">—</span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
