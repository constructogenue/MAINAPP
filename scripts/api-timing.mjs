#!/usr/bin/env node
// How fast the API answers the reads `docs/ARCHITECTURE.md` §9 names, as the
// seeded tenant's admin, from the caller's side.
//
//   node scripts/api-timing.mjs            # against http://localhost:4000 (E2E_API_URL to change)
//
// One caller: each read 30 times in turn, median and p95. Then 20 callers at
// once: 200 calls of each heavy read, median, p95 and requests a second. A
// first call to each read is made and thrown away, so the numbers are a warm
// server's. Prints no login.

import { DEMO_TENANTS } from './demo-principals.mjs';

const API = process.env['E2E_API_URL'] ?? 'http://localhost:4000';
const tenant = DEMO_TENANTS[0];
if (tenant === undefined) throw new Error('scripts/demo-principals.mjs names no demo tenant');
const headers = { authorization: `Bearer ${tenant.admin.email}` };

/**
 * @param {string} path
 * @returns {Promise<any>}
 */
async function get(path) {
  const res = await fetch(`${API}${path}`, { headers });
  if (!res.ok) throw new Error(`GET ${path} → ${String(res.status)}`);
  return res.json();
}

/** @param {number[]} xs @param {number} q */
function quantile(xs, q) {
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
}

/** @param {string} path */
async function timed(path) {
  const began = performance.now();
  const res = await fetch(`${API}${path}`, { headers });
  await res.arrayBuffer();
  if (!res.ok) throw new Error(`GET ${path} → ${String(res.status)}`);
  return performance.now() - began;
}

const projectId = (await get('/api/v1/projects?limit=1')).items[0]?.id;
if (projectId === undefined) throw new Error('the seed produced no project');

/** @type {ReadonlyArray<readonly [string, string]>} */
const READS = [
  ['projects', '/api/v1/projects'],
  ['purchase orders', '/api/v1/purchase-orders'],
  ['vendors', '/api/v1/purchase-orders/vendors'],
  ['bills', '/api/v1/purchase-orders/bills'],
  ['payments', '/api/v1/money/payments'],
  ['client invoices', '/api/v1/money/client-invoices'],
  ['stock', '/api/v1/purchase-orders/stock'],
  ['documents', '/api/v1/workflow/documents'],
  ['tasks', '/api/v1/workflow/tasks'],
  ['BOQ', `/api/v1/projects/${projectId}/boq`],
  ["Today's hero", '/api/v1/today/hero'],
  ['blocked approvals', '/api/v1/today/blocked-approvals'],
  ['sidebar counts', '/api/v1/shell/counts'],
  ['search', '/api/v1/shell/search?q=pa'],
  ['money by month', '/api/v1/money/by-month'],
  ['spend by trade', '/api/v1/today/spend-by-trade'],
];
const HEAVY = [1, 10, 12].map((i) => READS[i]).filter((r) => r !== undefined);

console.log(`one caller, 30 calls per read, ${String(READS.length)} reads`);
/** @type {number[]} */
const medians = [];
/** @type {number[]} */
const p95s = [];
for (const [name, path] of READS) {
  await timed(path);
  /** @type {number[]} */
  const ms = [];
  for (let i = 0; i < 30; i += 1) ms.push(await timed(path));
  medians.push(quantile(ms, 0.5));
  p95s.push(quantile(ms, 0.95));
  console.log(`  ${name.padEnd(18)} median ${quantile(ms, 0.5).toFixed(1).padStart(6)} ms   p95 ${quantile(ms, 0.95).toFixed(1).padStart(6)} ms   max ${Math.max(...ms).toFixed(1).padStart(6)} ms`);
}
console.log(`  across the reads: median ${Math.min(...medians).toFixed(0)}–${Math.max(...medians).toFixed(0)} ms, p95 ${Math.min(...p95s).toFixed(0)}–${Math.max(...p95s).toFixed(0)} ms`);

console.log('\n20 callers at once, 200 calls per read');
for (const [name, path] of HEAVY) {
  /** @type {number[]} */
  const ms = [];
  let next = 0;
  const began = performance.now();
  await Promise.all(
    Array.from({ length: 20 }, async () => {
      while (next < 200) {
        next += 1;
        ms.push(await timed(path));
      }
    }),
  );
  const seconds = (performance.now() - began) / 1000;
  console.log(`  ${name.padEnd(18)} median ${quantile(ms, 0.5).toFixed(1).padStart(6)} ms   p95 ${quantile(ms, 0.95).toFixed(1).padStart(6)} ms   ${(ms.length / seconds).toFixed(0)} requests/s`);
}
