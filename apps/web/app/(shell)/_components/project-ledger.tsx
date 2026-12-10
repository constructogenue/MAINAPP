'use client';

import { useMemo, useState, type ReactNode } from 'react';
import Link from 'next/link';
import type { ProjectRollupItem } from '@cog/contracts';
import { MoneyExact, Pill, Progress } from '@cog/design-system';
import { healthLabel, healthTone } from '../projects/vocabulary';

type LedgerTab = 'overview' | 'cashflow' | 'financial';

export function ProjectLedger({
  items,
}: {
  items: readonly ProjectRollupItem[];
}): ReactNode {
  const [tab, setTab] = useState<LedgerTab>('overview');
  const [q, setQ] = useState('');

  const filtered = useMemo(() => {
    const query = q.trim().toLowerCase();
    if (!query) return items;
    return items.filter(
      (p) =>
        p.code.toLowerCase().includes(query) ||
        p.name.toLowerCase().includes(query),
    );
  }, [items, q]);

  return (
    <div className="card c12 project-ledger">
      <div className="card-h">
        <span className="ct">Project performance</span>
        <div className="row-action act">
          <button
            type="button"
            className={tab === 'overview' ? 'btn primary sm' : 'btn sm'}
            aria-pressed={tab === 'overview'} onClick={() => setTab('overview')}
          >
            Overview
          </button>
          <button
            type="button"
            className={tab === 'cashflow' ? 'btn primary sm' : 'btn sm'}
            aria-pressed={tab === 'cashflow'} onClick={() => setTab('cashflow')}
          >
            Cashflow
          </button>
          <button
            type="button"
            className={tab === 'financial' ? 'btn primary sm' : 'btn sm'}
            aria-pressed={tab === 'financial'} onClick={() => setTab('financial')}
          >
            Margins
          </button>
          <input
            type="search"
            placeholder="Filter projects…"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            aria-label="Filter projects"
          />
        </div>
      </div>

      <div className="tbl-wrap ledger-desktop">
        <table className="tbl">
          <thead>
            {tab === 'overview' ? (
              <tr>
                <th>Project</th>
                <th>Health</th>
                <th className="num">Contract Value</th>
                <th className="num">Inflow</th>
                <th className="num">PO Committed</th>
                <th className="num">Outflow (Paid)</th>
                <th className="num">Pending Out</th>
                <th className="num">Net Cash</th>
                <th className="num">Actual GM</th>
              </tr>
            ) : tab === 'cashflow' ? (
              <tr>
                <th>Project</th>
                <th className="num">Contract Value</th>
                <th className="num">Billed</th>
                <th className="num">Inflow Received</th>
                <th className="num">Pending Collection</th>
                <th>Collection %</th>
                <th className="num">Outflow (Paid)</th>
                <th className="num">Net Cash</th>
              </tr>
            ) : (
              <tr>
                <th>Project</th>
                <th className="num">Contract Value</th>
                <th className="num">Cost Budget (BOQ)</th>
                <th className="num">Planned GM</th>
                <th className="num">PO Committed</th>
                <th className="num">Actual GM</th>
                <th>Budget Utilized</th>
                <th>Health</th>
              </tr>
            )}
          </thead>
          <tbody>
            {filtered.map((p) => (
              <tr key={p.id}>
                <td>
                  <Link href={`/projects/${p.id}`}>
                    <strong>{p.code}</strong>
                  </Link>
                  <div className="sub">{p.name}</div>
                </td>

                {tab === 'overview' ? (
                  <>
                    <td><Pill tone={healthTone(p.health)}>{healthLabel(p.health)}</Pill></td>
                    <td className="num">{p.contractValue === null ? '—' : <MoneyExact wire={p.contractValue} />}</td>
                    <td className="num"><MoneyExact wire={p.inflow} /></td>
                    <td className="num"><MoneyExact wire={p.committed} /></td>
                    <td className="num"><MoneyExact wire={p.outflow} /></td>
                    <td className="num"><MoneyExact wire={p.pendingOutflow ?? '0'} /></td>
                    <td className="num"><strong><MoneyExact wire={p.netCash ?? '0'} /></strong></td>
                    <td className="num">
                      {p.actualGm === null || p.actualGm === undefined ? '—' : (
                        <>
                          <MoneyExact wire={p.actualGm} />
                          {p.actualGmPct !== null && p.actualGmPct !== undefined ? (
                            <div className="sub">{p.actualGmPct}%</div>
                          ) : null}
                        </>
                      )}
                    </td>
                  </>
                ) : tab === 'cashflow' ? (
                  <>
                    <td className="num">{p.contractValue === null ? '—' : <MoneyExact wire={p.contractValue} />}</td>
                    <td className="num"><MoneyExact wire={p.billed} /></td>
                    <td className="num"><strong><MoneyExact wire={p.inflow} /></strong></td>
                    <td className="num"><MoneyExact wire={p.pendingInflow ?? '0'} /></td>
                    <td>
                      {p.collectionPct === null || p.collectionPct === undefined ? '—' : (
                        <span className="prog-cell">
                          <Progress pct={p.collectionPct} />
                          <small>{p.collectionPct}%</small>
                        </span>
                      )}
                    </td>
                    <td className="num"><MoneyExact wire={p.outflow} /></td>
                    <td className="num"><strong><MoneyExact wire={p.netCash ?? '0'} /></strong></td>
                  </>
                ) : (
                  <>
                    <td className="num">{p.contractValue === null ? '—' : <MoneyExact wire={p.contractValue} />}</td>
                    <td className="num">{p.costBudget === null || p.costBudget === undefined ? '—' : <MoneyExact wire={p.costBudget} />}</td>
                    <td className="num">
                      {p.plannedGm === null || p.plannedGm === undefined ? '—' : (
                        <>
                          <MoneyExact wire={p.plannedGm} />
                          {p.plannedGmPct !== null && p.plannedGmPct !== undefined ? (
                            <div className="sub">{p.plannedGmPct}%</div>
                          ) : null}
                        </>
                      )}
                    </td>
                    <td className="num"><MoneyExact wire={p.committed} /></td>
                    <td className="num">
                      {p.actualGm === null || p.actualGm === undefined ? '—' : (
                        <>
                          <strong><MoneyExact wire={p.actualGm} /></strong>
                          {p.actualGmPct !== null && p.actualGmPct !== undefined ? (
                            <div className="sub">{p.actualGmPct}%</div>
                          ) : null}
                        </>
                      )}
                    </td>
                    <td>
                      {p.orderedPct === null ? '—' : (
                        <span className="prog-cell">
                          <Progress pct={p.orderedPct} low={p.orderedPct > 100} />
                          <small>{p.orderedPct}%</small>
                        </span>
                      )}
                    </td>
                    <td><Pill tone={healthTone(p.health)}>{healthLabel(p.health)}</Pill></td>
                  </>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="ledger-mobile">
        {filtered.map((p) => (
          <div key={p.id} className="ledger-mcard">
            <div className="ledger-mcard-head">
              <div>
                <Link href={`/projects/${p.id}`}>
                  <strong>{p.code}</strong>
                </Link>
                <div className="sub">{p.name}</div>
              </div>
              <Pill tone={healthTone(p.health)}>{healthLabel(p.health)}</Pill>
            </div>
            <dl className="ledger-mgrid">
              <div>
                <dt>Contract</dt>
                <dd>{p.contractValue === null ? '—' : <MoneyExact wire={p.contractValue} />}</dd>
              </div>
              {tab === 'overview' ? (
                <>
                  <div><dt>Inflow</dt><dd><MoneyExact wire={p.inflow} /></dd></div>
                  <div><dt>PO Committed</dt><dd><MoneyExact wire={p.committed} /></dd></div>
                  <div><dt>Paid Out</dt><dd><MoneyExact wire={p.outflow} /></dd></div>
                  <div><dt>Net Cash</dt><dd><MoneyExact wire={p.netCash ?? '0'} /></dd></div>
                  <div>
                    <dt>Actual GM</dt>
                    <dd>
                      {p.actualGm === null || p.actualGm === undefined ? '—' : (
                        <>
                          <MoneyExact wire={p.actualGm} />
                          {p.actualGmPct !== null && p.actualGmPct !== undefined ? ` (${p.actualGmPct}%)` : ''}
                        </>
                      )}
                    </dd>
                  </div>
                </>
              ) : tab === 'cashflow' ? (
                <>
                  <div><dt>Billed</dt><dd><MoneyExact wire={p.billed} /></dd></div>
                  <div><dt>Inflow</dt><dd><MoneyExact wire={p.inflow} /></dd></div>
                  <div><dt>Pending</dt><dd><MoneyExact wire={p.pendingInflow ?? '0'} /></dd></div>
                  <div><dt>Collection</dt><dd>{p.collectionPct ?? 0}%</dd></div>
                  <div><dt>Net Cash</dt><dd><MoneyExact wire={p.netCash ?? '0'} /></dd></div>
                </>
              ) : (
                <>
                  <div><dt>Cost Budget</dt><dd>{p.costBudget === null || p.costBudget === undefined ? '—' : <MoneyExact wire={p.costBudget} />}</dd></div>
                  <div><dt>Planned GM</dt><dd>{p.plannedGm === null || p.plannedGm === undefined ? '—' : <MoneyExact wire={p.plannedGm} />}</dd></div>
                  <div><dt>PO Committed</dt><dd><MoneyExact wire={p.committed} /></dd></div>
                  <div><dt>Actual GM</dt><dd>{p.actualGm === null || p.actualGm === undefined ? '—' : <MoneyExact wire={p.actualGm} />}</dd></div>
                  <div><dt>Budget Used</dt><dd>{p.orderedPct === null ? '—' : `${p.orderedPct}%`}</dd></div>
                </>
              )}
            </dl>
          </div>
        ))}
      </div>
    </div>
  );
}
