import { spawnSync } from 'node:child_process';
import { test, expect } from '@playwright/test';

/**
 * The renderer has no network (§12 row 37, ADR-0013 note of 2026-09-28).
 *
 * Typst runs in the `renderer` container, which compose starts with
 * `network_mode: none`. This asks the container itself: it has no interface
 * but loopback, cannot resolve a name, cannot open a connection to the stack's
 * storage or to the internet, and Typst cannot fetch a package. The order's
 * PDF still renders through it — `purchase-order-pdf.spec.ts`.
 */

function docker(args: string[]): { status: number | null; out: string } {
  const r = spawnSync('docker', args, { encoding: 'utf8', timeout: 60_000 });
  return { status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

function renderer(): string {
  const r = docker(['compose', 'ps', '-q', 'renderer']);
  const id = r.out.trim().split('\n')[0] ?? '';
  if (id === '') throw new Error(`the renderer is not running: ${r.out}`);
  return id;
}

// Run inside the renderer: every way out it can try, each answered as the
// error it met, or "open" if it got through.
const PROBE = `
const net = require('node:net');
const dns = require('node:dns').promises;
const os = require('node:os');
const tryConnect = (host, port) => new Promise((resolve) => {
  const s = net.connect({ host, port });
  const done = (v) => { s.destroy(); resolve(v); };
  s.setTimeout(3000, () => done('timeout'));
  s.on('connect', () => done('open'));
  s.on('error', (e) => done(e.code || e.message));
});
(async () => {
  const out = {
    interfaces: Object.keys(os.networkInterfaces()),
    dns: await dns.lookup('minio').then(() => 'resolved', (e) => e.code),
    storage: await tryConnect('172.17.0.1', 9000),
    internet: await tryConnect('1.1.1.1', 443),
  };
  console.log(JSON.stringify(out));
})();
`;

test('the renderer cannot open a network connection, and Typst in it cannot fetch a package', async () => {
  const id = renderer();
  expect(docker(['inspect', '-f', '{{.HostConfig.NetworkMode}}', id]).out.trim()).toBe('none');

  const probe = docker(['exec', id, 'node', '-e', PROBE]);
  expect(probe.status, probe.out).toBe(0);
  const seen = JSON.parse(probe.out.trim().split('\n').at(-1) ?? '{}') as Record<string, unknown>;
  expect(seen['interfaces']).toEqual(['lo']);
  expect(seen['dns']).not.toBe('resolved');
  expect(seen['storage']).not.toBe('open');
  expect(seen['internet']).not.toBe('open');

  // A template that imports a package from the internet: with an empty cache
  // Typst would download it, and here it cannot.
  const typst = docker([
    'exec', id, 'sh', '-c',
    'd=$(mktemp -d) && mkdir "$d/cache" && printf \'#import "@preview/example:0.1.0": *\\n= x\\n\' > "$d/main.typ" && typst compile --package-cache-path "$d/cache" "$d/main.typ" "$d/out.pdf"; echo "exit=$?"',
  ]);
  expect(typst.out).toMatch(/exit=[1-9]/);
  expect(typst.out.toLowerCase()).toMatch(/download|network|dns|resolve|connect/);
});
