#!/usr/bin/env node
// The renderer: Typst with no network (§12 row 37, ADR-0013 note of 2026-09-28).
//
//   RENDER_SPOOL=/renders node render-sandbox.mjs
//
// Runs in its own container with `network_mode: none` — no interface but
// loopback, no DNS — so nothing it runs can reach anything. The worker hands
// it work through one shared volume, and that volume is the only thing the two
// have in common:
//
//   <id>.tmp/   the worker writes main.typ (the template) and inputs.json …
//   <id>.job/   … and renames it here: ready, and never half-written
//   <id>.work/  this takes it by renaming it — only one taker, and a crash
//               leaves it visibly taken, never rendered twice
//   <id>.done/  out.pdf, or `error` with Typst's own words; the worker reads
//               it and removes the directory
//
// The confinement inside is what `typst.ts` already did: the job's directory
// is Typst's --root, packages point at an empty directory, system fonts are
// ignored, and the creation date is fixed. Without a network, an
// `#import "@preview/…"` cannot fetch a thing either.
//
// Plain node, no dependencies: nothing here needs the workspace, so the
// container mounts this file and the volume and nothing else.

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const SPOOL = process.env['RENDER_SPOOL'] ?? '/renders';
const TYPST = process.env['TYPST'] ?? 'typst';
const TIMEOUT_MS = 30_000;
const POLL_MS = 150;
const KEY = /^[a-zA-Z][a-zA-Z0-9_]*$/;
const ID = /^[0-9a-f-]{36}$/;

mkdirSync(SPOOL, { recursive: true });

/**
 * @param {string} dir
 * @returns {Promise<void>}
 */
function render(dir) {
  /** @type {Record<string, string>} */
  const inputs = JSON.parse(readFileSync(join(dir, 'inputs.json'), 'utf8'));
  const empty = join(dir, 'none');
  mkdirSync(empty, { recursive: true });
  const args = [
    'compile',
    '--root', dir,
    '--ignore-system-fonts',
    '--package-path', empty,
    '--package-cache-path', empty,
    '--creation-timestamp', '0',
    '--diagnostic-format', 'short',
  ];
  for (const [key, value] of Object.entries(inputs)) {
    // bound and escaped by the worker; checked again, because this is a boundary
    if (!KEY.test(key) || typeof value !== 'string') throw new Error(`unsafe input: ${key}`);
    args.push('--input', `${key}=${value}`);
  }
  args.push(join(dir, 'main.typ'), join(dir, 'out.pdf'));
  return new Promise((resolve, reject) => {
    execFile(TYPST, args, { timeout: TIMEOUT_MS, cwd: dir, env: { PATH: process.env['PATH'] ?? '' }, maxBuffer: 1 << 20 }, (err, _out, stderr) => {
      if (err === null) resolve();
      else reject(new Error(`typst failed: ${String(stderr).trim().slice(0, 400) || err.message}`));
    });
  });
}

async function once() {
  for (const name of readdirSync(SPOOL)) {
    if (!name.endsWith('.job')) continue;
    const id = name.slice(0, -'.job'.length);
    if (!ID.test(id)) continue;
    const work = join(SPOOL, `${id}.work`);
    try {
      renameSync(join(SPOOL, name), work);
    } catch {
      continue; // taken by another renderer
    }
    try {
      await render(work);
    } catch (err) {
      writeFileSync(join(work, 'error'), err instanceof Error ? err.message : String(err));
    }
    const done = join(SPOOL, `${id}.done`);
    if (existsSync(done)) rmSync(done, { recursive: true, force: true });
    renameSync(work, done);
  }
}

console.log(JSON.stringify({ level: 'info', msg: 'renderer started', spool: SPOOL }));
for (;;) {
  await once().catch((/** @type {unknown} */ err) => {
    console.log(JSON.stringify({ level: 'error', msg: 'renderer pass failed', err: err instanceof Error ? err.message : String(err) }));
  });
  await new Promise((resolve) => setTimeout(resolve, POLL_MS));
}
