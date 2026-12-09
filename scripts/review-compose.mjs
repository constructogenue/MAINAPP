// What makes `docker-compose.review.yml` review mode, checked (later-list item 21).
//
// The gate's compose step brought the main file up and never read the review
// file at all, so a broken review file was first noticed by the browser step,
// forty minutes in, as five apps that did not start or, worse, started as dev
// servers. This reads the two files merged, as review mode runs them, and
// names each way the result would stop being review mode:
//
//   - compose refuses the merge (a typo'd key, a bad `!reset`);
//   - one of the five services is not overridden;
//   - one builds a target other than `runtime`, the production image;
//   - one keeps a mount, which would hide the build under the source tree;
//   - one is not the `:review` image, so `pnpm review` and the gate would
//     build one image and run another;
//   - an app keeps the dev server's `command` from the main file.

import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REVIEW_SERVICES } from './review.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * @param {string} reviewFile  path to the review compose file to check
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string[]}  one line per fault; empty when the file is review mode
 */
export function reviewComposeFaults(reviewFile, env = process.env) {
  const merged = spawnSync('docker', ['compose', '-f', join(ROOT, 'docker-compose.yml'), '-f', reviewFile, 'config', '--format', 'json'], {
    cwd: ROOT,
    encoding: 'utf8',
    env,
  });
  if (merged.status !== 0) {
    const why = (merged.stderr ?? '').trim().split('\n').pop() ?? '';
    return [`docker compose refuses the two files merged: ${why}`];
  }
  /** @type {{ services?: Record<string, { build?: { target?: string }, volumes?: unknown[], image?: string, command?: unknown }> }} */
  const config = JSON.parse(merged.stdout);
  /** @type {string[]} */
  const faults = [];
  for (const name of REVIEW_SERVICES) {
    const service = config.services?.[name];
    if (service === undefined) {
      faults.push(`${name}: not in the merged file`);
      continue;
    }
    if (service.build?.target !== 'runtime') faults.push(`${name}: builds target ${String(service.build?.target)}, not runtime`);
    if ((service.volumes ?? []).length > 0) faults.push(`${name}: keeps ${String(service.volumes?.length)} mount(s), which hide the build`);
    if (!(service.image ?? '').endsWith(':review')) faults.push(`${name}: runs image ${String(service.image)}, not a :review image`);
    if (name !== 'api' && service.command !== undefined && service.command !== null) {
      faults.push(`${name}: keeps a command (${JSON.stringify(service.command)}), so it runs the dev server`);
    }
  }
  return faults;
}
