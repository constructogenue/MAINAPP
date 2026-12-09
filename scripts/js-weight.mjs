#!/usr/bin/env node
// What JavaScript a staff page makes the browser download, gzipped, and
// whether any of it carries zod (later-list item 15).
//
//   node scripts/js-weight.mjs          # against http://localhost:3000, the running web app
//
// Loads four staff screens signed in as the seeded admin and records every
// script each one fetched. "Shared" is what all four load (Next and React's
// runtime, the shell); each page's own chunks are the rest. Sizes are the
// scripts' bytes gzipped here at level 9, so the figure does not depend on
// what the server chose to compress. Prints no login.

import { gzipSync } from 'node:zlib';
import { chromium } from '@playwright/test';
import { DEMO_TENANTS } from './demo-principals.mjs';

const WEB = process.env['E2E_WEB_URL'] ?? 'http://localhost:3000';
const API = process.env['E2E_API_URL'] ?? 'http://localhost:4000';
const tenant = DEMO_TENANTS[0];
if (tenant === undefined) throw new Error('scripts/demo-principals.mjs names no demo tenant');
const login = tenant.admin.email;

const projects = await (await fetch(`${API}/api/v1/projects?limit=1`, { headers: { authorization: `Bearer ${login}` } })).json();
const projectId = /** @type {{ items: Array<{ id: string }> }} */ (projects).items[0]?.id ?? '';
const PAGES = ['/', '/purchase-orders', `/projects/${projectId}/boq`, '/money/bills'];

// what a sign-in leaves in a browser: a session, asked for as the sign-in form does
const opened = await fetch(`${API}/session/v1`, { method: 'POST', headers: { authorization: `Bearer ${login}` } });
if (opened.status !== 201) throw new Error(`no session for ${login}: ${String(opened.status)}`);
const { token: session } = /** @type {{ token: string }} */ (await opened.json());

const browser = await chromium.launch();
/** @type {Map<string, Buffer>} */
const bodies = new Map();
/** @type {Map<string, Set<string>>} */
const loadedBy = new Map();
for (const path of PAGES) {
  const context = await browser.newContext();
  await context.addCookies([{ name: '__Host-cog_session', value: session, domain: new URL(WEB).hostname, path: '/', httpOnly: true, secure: true, sameSite: 'Strict' }]);
  const page = await context.newPage();
  /** @type {Set<string>} */
  const scripts = new Set();
  page.on('response', async (res) => {
    if (res.request().resourceType() !== 'script') return;
    const url = new URL(res.url()).pathname;
    scripts.add(url);
    if (!bodies.has(url)) bodies.set(url, await res.body().catch(() => Buffer.alloc(0)));
  });
  await page.goto(`${WEB}${path}`, { waitUntil: 'networkidle' });
  loadedBy.set(path, scripts);
  await context.close();
}
await browser.close();

const gz = (/** @type {string} */ url) => gzipSync(bodies.get(url) ?? Buffer.alloc(0), { level: 9 }).length;
const hasZod = (/** @type {string} */ url) => /ZodError|\$ZodType|zod\/v4/.test((bodies.get(url) ?? Buffer.alloc(0)).toString('utf8'));
const sets = [...loadedBy.values()];
const shared = [...(sets[0] ?? new Set())].filter((u) => sets.every((s) => s.has(u)));
const kb = (/** @type {number} */ n) => `${(n / 1024).toFixed(1)} KB`;

const sharedBytes = shared.reduce((sum, u) => sum + gz(u), 0);
console.log(`shared by all four pages: ${String(shared.length)} scripts, ${kb(sharedBytes)} gzipped`);
for (const u of shared.sort((a, b) => gz(b) - gz(a))) console.log(`  ${kb(gz(u)).padStart(9)}  ${u}${hasZod(u) ? '   <- zod' : ''}`);
for (const [path, scripts] of loadedBy) {
  const own = [...scripts].filter((u) => !shared.includes(u));
  const total = [...scripts].reduce((sum, u) => sum + gz(u), 0);
  const zod = [...scripts].filter(hasZod);
  console.log(`${path.replace(projectId, ':projectId')}: ${kb(total)} in all, ${kb(own.reduce((s, u) => s + gz(u), 0))} its own; zod in ${String(zod.length)} script(s)`);
}
