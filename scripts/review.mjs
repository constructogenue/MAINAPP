#!/usr/bin/env node
// Review mode: `pnpm review`. The four apps from their production image and the
// API from its runtime image, over the same database, seed and ports as `docker
// compose up` — see `docker-compose.review.yml` for what it overrides and why it
// is a second file rather than a profile. `docker compose up -d` goes back to
// the dev servers.
//
// The images are built one at a time: four `next build`s at once in the compose
// VM is the memory pattern that killed gates (TOOLING-DEFECTS 28). The gate's
// browser step and the regression runner build through the same exports, and
// drop the VM's page cache through `dropVmCache`, as this does once the images
// are built and again once it is up.

import { spawnSync } from 'node:child_process';
import { freemem } from 'node:os';
import { delimiter } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Both compose files, as `COMPOSE_FILE` takes them. Every compose command against review mode needs it. */
export const REVIEW_COMPOSE_FILE = ['docker-compose.yml', 'docker-compose.review.yml'].join(delimiter);

/** The services review mode replaces, in the order they are built. */
export const REVIEW_SERVICES = /** @type {const} */ (['api', 'web', 'admin', 'vendor-portal', 'client-portal']);

/**
 * Build the five review images, one at a time, the Docker VM's page cache dropped before each (`dropVmCache`, below).
 * Without that, each build's reads and writes stayed in the cache on top of the last: 4,011 to 5,634 MiB once five had
 * run, and a gate stopped in its last build, the host 4.6 GB free and refusing to start a process (TOOLING-DEFECTS 28).
 * Each line says what the cache held and what it was dropped to; a drop that fails is said and the build goes on.
 *
 * @param {NodeJS.ProcessEnv} env  must carry `COMPOSE_FILE: REVIEW_COMPOSE_FILE`
 * @returns {{ ok: boolean; seconds: Record<string, number>; failed?: string }}
 */
export function buildReviewImages(env) {
  /** @type {Record<string, number>} */
  const seconds = {};
  for (const service of REVIEW_SERVICES) {
    const d = dropVmCache(env);
    // a Ctrl+C during the drop: no build after it, the build reported failed at this image
    if (d.interrupted) return { ok: false, seconds, failed: service };
    const cache = d.ok ? `the VM's cache ${String(d.cacheBeforeMiB)} to ${String(d.cacheAfterMiB)} MiB` : `the VM's cache not dropped: ${d.error}`;
    process.stdout.write(`\n  building ${service} (review image; ${cache})\n`);
    const began = Date.now();
    const built = spawnSync('docker', ['compose', 'build', service], { stdio: 'inherit', shell: true, env });
    seconds[service] = Math.round((Date.now() - began) / 1000);
    if (built.status !== 0) return { ok: false, seconds, failed: service };
  }
  return { ok: true, seconds };
}

/**
 * The image the VM's cache is dropped from. It runs `--privileged`, so it is pinned by digest, as compose pins every image
 * it runs (RPT-C-26): `alpine:3` as pulled here (its `RepoDigests`), created 2026-06-16 (its `Created`). Renovate does not
 * reach it, as its managers read compose and the Dockerfiles: the digest is bumped by hand.
 */
export const DROP_CACHE_IMAGE = 'alpine:3@sha256:28bd5fe8b56d1bd048e5babf5b10710ebe0bae67db86916198a6eec434943f8b';

/**
 * Drop the Docker VM's page cache: `sync`, then `echo 3 > /proc/sys/vm/drop_caches`, from a privileged container. Only
 * clean pages go (the kernel's vm.rst: non-destructive, a dirty page is not freed, hence `sync` first), so a running
 * container loses nothing it cannot read again from disk. What the VM holds as cache, Windows counts as the VM's, and
 * this machine's WSL gives it back only gradually (`autoMemoryReclaim=gradual`, TOOLING-DEFECTS 28), not while a suite
 * keeps the VM busy. `free -m` before and after, in the same container, reads what was dropped.
 *
 * `ok` only when every step ran (`&&`: a refused write, as under a read-only `/proc/sys`, is a failure with its reason,
 * never a drop reported that did not happen) and both readings parsed.
 *
 * @param {NodeJS.ProcessEnv} env
 * @returns {{ ok: boolean; interrupted: boolean; cacheBeforeMiB: number | null; cacheAfterMiB: number | null; error: string }}
 */
export function dropVmCache(env) {
  const r = spawnSync(
    'docker',
    ['run', '--rm', '--privileged', DROP_CACHE_IMAGE, 'sh', '-c', '"free -m && sync && echo 3 > /proc/sys/vm/drop_caches && free -m"'],
    { encoding: 'utf8', shell: true, env },
  );
  // `free -m`: total, used, free, shared, buff/cache, available
  const caches = [...(r.stdout ?? '').matchAll(/^Mem:\s+\d+\s+\d+\s+\d+\s+\d+\s+(\d+)\s+\d+/gm)].map((m) => Number(m[1]));
  const ran = r.status === 0;
  const read = caches.length === 2;
  return {
    ok: ran && read,
    // a Ctrl+C: a signal, the 130 a POSIX shell reports, or the STATUS_CONTROL_C_EXIT (0xC000013A) cmd.exe reports
    interrupted: r.signal !== null || r.status === 130 || r.status === 0xc000013a,
    cacheBeforeMiB: caches[0] ?? null,
    cacheAfterMiB: caches[1] ?? null,
    error: !ran
      ? (r.stderr ?? '').trim() || `exit ${String(r.status)}`
      : read
        ? ''
        : `the drop ran, but \`free -m\` gave ${String(caches.length)} reading(s), not 2: ${(r.stdout ?? '').trim().slice(0, 200)}`,
  };
}

/**
 * What a `dropVmCache` did, on one line: what the VM's cache held and what it was dropped to, with the host's free
 * memory, or why it could not be dropped. The caller goes on either way. One wording for every caller: the gate's
 * browser step, `compose-check.mjs`, the regression runner and review mode.
 *
 * @param {ReturnType<typeof dropVmCache>} d
 * @param {string} when  what the line opens with ("after the builds")
 */
export function sayVmCacheDrop(d, when) {
  const host = `${(freemem() / 1024 ** 3).toFixed(1)} GB free on the host`;
  if (d.ok) process.stdout.write(`\n  ${when}: the Docker VM's page cache dropped, ${String(d.cacheBeforeMiB)} to ${String(d.cacheAfterMiB)} MiB; ${host}\n`);
  else process.stderr.write(`\n  ${when}: the Docker VM's page cache could not be dropped (this goes on regardless; ${host}): ${d.error}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env, COMPOSE_FILE: REVIEW_COMPOSE_FILE };
  const compose = (/** @type {string[]} */ argv) => spawnSync('docker', ['compose', ...argv], { stdio: 'inherit', shell: true, env }).status === 0;

  /** @param {string} when */
  const giveBack = (when) => sayVmCacheDrop(dropVmCache(env), when);
  const built = buildReviewImages(env);
  // given back as soon as the builds end, built or not, before anything starts on top of it
  giveBack('after the builds');
  if (!built.ok) {
    process.stderr.write(`\n  the ${String(built.failed)} review image did not build\n`);
    process.exit(1);
  }
  // `up` runs `migrate` before the API, as it does for the dev servers; the worker stays a dev service
  if (!compose(['up', '-d'])) {
    process.stderr.write('\n  `docker compose up -d` in review mode failed\n');
    process.exit(1);
  }
  if (!compose(['--profile', 'seed', 'run', '--rm', 'seed'])) {
    process.stderr.write('\n  the seed failed\n');
    process.exit(1);
  }
  // what the start and the seed put back; a stack left up for a review or a demo needs none of it
  giveBack('once it is up');
  const port = (/** @type {string} */ name, /** @type {number} */ fallback) => process.env[name] ?? String(fallback);
  process.stdout.write(
    `\n  review mode is up, seeded: web http://localhost:${port('WEB_PORT', 3000)} · admin :${port('ADMIN_PORT', 3001)} · ` +
      `vendor portal :${port('VENDOR_PORTAL_PORT', 3002)} · client portal :${port('CLIENT_PORTAL_PORT', 3003)} · API :${port('API_PORT', 4000)}\n` +
      `  built in ${Object.entries(built.seconds).map(([s, n]) => `${s} ${String(n)} s`).join(', ')}\n` +
      '  back to the dev servers: docker compose up -d\n',
  );
}
