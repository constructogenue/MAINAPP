import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '../support/fixtures';
import { bug } from '../support/known-bugs';

/**
 * T-SEC-521 … 527: dependency and image checks that need no stack (Layer `static`). They read the lock file, the
 * Dockerfiles and the compose file from the repository root, so they run in the `api` project beside the rest.
 */

const ROOT = process.cwd();
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');

/** `a.b.c` compared to `x.y.z`, numerically: negative, zero or positive. A prerelease (`16.5.0-canary.1`) is below its release. */
function compareVersions(a: string, b: string): number {
  const [ca = '', preA] = a.split('-', 2);
  const [cb = '', preB] = b.split('-', 2);
  const pa = ca.split('.').map(Number);
  const pb = cb.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  if (preA === undefined || preB === undefined) return (preA === undefined ? 1 : 0) - (preB === undefined ? 1 : 0);
  return preA < preB ? -1 : preA > preB ? 1 : 0;
}

/** Every version of `name` the lock file resolves (its `packages:` entries, not the snapshots that repeat them). */
function resolved(name: string): string[] {
  const lock = read('pnpm-lock.yaml');
  const packages = lock.split(/^snapshots:/m)[0] ?? '';
  // a scoped name is quoted in the lock (`'@hono/node-server@2.1.5':`), a plain one is not
  // a prerelease is read too, so a canary beside a release cannot hide from a floor
  const found = [...packages.matchAll(new RegExp(`^  '?${name.replace(/[/@]/g, '\\$&')}@(\\d+\\.\\d+\\.\\d+[^':(\\s]*)'?:`, 'gm'))].map((m) => m[1] ?? '');
  return [...new Set(found)].sort(compareVersions);
}

test('T-SEC-521 · next is ≥ 16.4.1, and zod, sharp and source-map-js past theirs (GHSA-vcvr-r3jv-pc5j, -2464-fhr4-w9xw, -673q-mjm6-r5xr, -p3m5-59mp-jv5r; -mrhx-c7xc-m3w5, -wq5f-xc86-pv6w, -68fv-2mgg-jv7q)', { tag: ['@bug'] }, async () => {
  const versions = resolved('next');
  expect(versions.length, 'the lock file resolves next').toBeGreaterThan(0);
  await bug('RPT-C-23', {
    symptom: async () => {
      expect(versions, 'next is still the version the advisory names').toEqual(['16.3.4']);
    },
    fixed: async () => {
      // 16.3.6 answered the advisory the audit named; three published since (two RCEs, a server-action DoS) need 16.4.1
      for (const v of versions) expect(compareVersions(v, '16.4.1'), `next@${v} is at least 16.4.1`).toBeGreaterThanOrEqual(0);
      // the same audit's other production advisories: the contracts' validator, and two packages next brings in
      for (const [name, floor] of [['zod', '4.6.6'], ['sharp', '0.35.5'], ['source-map-js', '1.2.2']] as const) {
        const found = resolved(name);
        expect(found.length, `the lock file resolves ${name}`).toBeGreaterThan(0);
        for (const v of found) expect(compareVersions(v, floor), `${name}@${v} is at least ${floor}`).toBeGreaterThanOrEqual(0);
      }
    },
  });
});

test('T-SEC-522 · hono is ≥ 4.13.7 and its node server ≥ 2.1.3 (GHSA-hxh3-vqpv-xpqv; GHSA-rmxm-3fg6-px4f)', { tag: ['@bug'] }, async () => {
  const versions = resolved('hono');
  const server = resolved('@hono/node-server');
  expect(versions.length, 'the lock file resolves hono').toBeGreaterThan(0);
  expect(server.length, 'the lock file resolves its node server').toBeGreaterThan(0);
  await bug('RPT-C-24', {
    symptom: async () => {
      expect(versions, 'hono is still the version the advisory names').toEqual(['4.13.5']);
    },
    fixed: async () => {
      for (const v of versions) expect(compareVersions(v, '4.13.7'), `hono@${v} is at least 4.13.7`).toBeGreaterThanOrEqual(0);
      // the row's "other hono advisories, unchecked": checked, and the one that applied is the node server's
      for (const v of server) expect(compareVersions(v, '2.1.3'), `@hono/node-server@${v} is at least 2.1.3`).toBeGreaterThanOrEqual(0);
    },
  });
});

test('T-SEC-523 · undici is past the confirmed advisories', { tag: ['@bug'] }, async () => {
  const versions = resolved('undici');
  expect(versions.length, 'the lock file resolves undici').toBeGreaterThan(0);
  await bug('RPT-C-25', {
    symptom: async () => {
      expect(versions, 'undici is still at the two versions the advisories name').toEqual(['7.28.0', '8.10.1']);
    },
    fixed: async () => {
      // GHSA-w293-vg96-wgc3 and GHSA-rfgv-xxqx-mfg5 are fixed in 7.29.1 and 8.10.2 (docs/audit/passes/09-reverify-b.md, C-25)
      for (const v of versions) {
        const major = Number(v.split('.')[0]);
        const floor = major === 7 ? '7.29.1' : major === 8 ? '8.10.2' : '0.0.0';
        expect([7, 8], `undici@${v} is a major the advisories give a fixed version for`).toContain(major);
        expect(compareVersions(v, floor), `undici@${v} is at least ${floor}`).toBeGreaterThanOrEqual(0);
      }
    },
  });
});

/**
 * The image references the build uses that are not images of this repository: compose `image:` lines, Dockerfile `FROM`
 * lines, and the images the scripts run themselves.
 */
function externalImages(): string[] {
  const refs: string[] = [];
  for (const file of ['docker-compose.yml', 'docker-compose.review.yml']) {
    for (const m of read(file).matchAll(/^\s+image:\s*(\S+)\s*$/gm)) {
      const ref = m[1] ?? '';
      // the review images are built from this repository's Dockerfiles, by name
      if (!ref.startsWith('construct-o-genie-')) refs.push(ref);
    }
  }
  for (const file of ['api', 'web', 'worker'].map((n) => `docker/${n}.Dockerfile`)) {
    const stages = new Set<string>();
    for (const m of read(file).matchAll(/^FROM\s+(\S+)(?:\s+AS\s+(\S+))?\s*$/gim)) {
      const ref = m[1] ?? '';
      if (!stages.has(ref.toLowerCase())) refs.push(ref);
      if (m[2] !== undefined) stages.add(m[2].toLowerCase());
    }
  }
  return [...new Set([...refs, ...scriptImages()])].sort();
}

/**
 * The images a script runs itself (`docker run`, not `docker compose run`): the cache drop runs one `--privileged`
 * (`scripts/review.mjs`). What is read: in `scripts/*.mjs`, the literal form `'docker', ['run', …]`. The first argument
 * after `run` that is not a quoted flag must be a `*_IMAGE` constant of the same file, and its value is the image; any
 * other argument there fails the scan. Not read: a wrapper that supplies `docker` itself (`compose-check.mjs`'s `run(argv)`),
 * `'container', 'run'`, an argv built elsewhere or spread in, a shell string (`execSync('docker run …')`), and files
 * outside `scripts/`. A flag with a separate value before the image is read as the image and fails, as it should be read
 * by hand. Today there is exactly one such run, so the count is pinned: a new one is looked at, not just matched.
 */
function scriptImages(): string[] {
  const images: string[] = [];
  for (const file of readdirSync(join(ROOT, 'scripts')).filter((f) => f.endsWith('.mjs'))) {
    const text = read(`scripts/${file}`);
    const constants = new Map([...text.matchAll(/const\s+([A-Z][A-Z0-9_]*_IMAGE)\s*=\s*'([^']+)'/g)].map((m) => [m[1] ?? '', m[2] ?? '']));
    // `'docker', ['run', …]`: the first argument after `run` that is not a flag is the image
    for (const m of text.matchAll(/'docker',\s*\[\s*'run'\s*,([^\]]*)\]/g)) {
      const image = (m[1] ?? '').split(',').map((a) => a.trim()).find((a) => a !== '' && !/^'-/.test(a)) ?? '';
      const named = constants.get(image);
      expect(named, `scripts/${file}: \`docker run ${image}\` names its image by a *_IMAGE constant in the file`).toBeDefined();
      images.push(named ?? image);
    }
  }
  expect(images, "the scripts' own docker runs: the cache drop's, and no other").toHaveLength(1);
  return images;
}

test('T-SEC-524 · Images are pinned by digest; renovate\'s claim holds', { tag: ['@bug'] }, async () => {
  const refs = externalImages();
  const unpinned = refs.filter((r) => !/@sha256:[0-9a-f]{64}$/.test(r));
  expect(refs.length, 'the compose files and Dockerfiles name external images').toBeGreaterThan(0);
  await bug('RPT-C-26', {
    symptom: async () => {
      expect(unpinned, 'exactly the images the report names are unpinned').toEqual(['edoburu/pgbouncer:latest', 'minio/minio:latest', 'node:22-slim', 'postgres:17-alpine']);
    },
    fixed: async () => {
      expect(unpinned, 'every external image reference carries @sha256').toEqual([]);
    },
  });
});

/** The text of the Dockerfile's stage called `name`, up to the next `FROM`. */
function stageOf(file: string, name: string): string {
  const text = read(file);
  const parts = text.split(/^(?=FROM\s)/m);
  const found = parts.find((p) => new RegExp(`^FROM\\s+\\S+\\s+AS\\s+${name}\\s*$`, 'im').test(p.split('\n')[0] ?? ''));
  if (found === undefined) throw new Error(`${file} has no stage "${name}"`);
  return found;
}

test('T-SEC-525 · Worker runtime image carries no dev dependencies and verifies the typst download', { tag: ['@bug'] }, async () => {
  const runtime = stageOf('docker/worker.Dockerfile', 'runtime');
  const typst = stageOf('docker/worker.Dockerfile', 'typst');
  // the whole workspace's node_modules, installed without --prod in the deps stage, copied into the runtime stage
  const shipsDevTree = /^COPY\s+--from=build\s+\S*\s*\/app\/node_modules\s/m.test(runtime);
  const verifiesDownload = /sha256sum|shasum|sha256/i.test(typst);
  await bug('RPT-E-9', {
    symptom: async () => {
      expect(shipsDevTree, 'the runtime stage copies the full /app/node_modules from the build stage').toBe(true);
      expect(verifiesDownload, 'nothing checks the typst archive against a checksum').toBe(false);
    },
    fixed: async () => {
      expect(shipsDevTree, 'the runtime stage does not copy the full dev tree').toBe(false);
      expect(verifiesDownload, 'the typst archive is checked against a checksum after the download').toBe(true);
    },
  });
});

test('T-SEC-526 · Runtime images run as a non-root user', async () => {
  for (const name of ['api', 'web', 'worker']) {
    const file = `docker/${name}.Dockerfile`;
    const runtime = stageOf(file, 'runtime');
    expect(/^USER\s+cog\s*$/m.test(runtime), `${file}: the runtime stage runs as USER cog`).toBe(true);
    // and the user exists in that stage, with a fixed non-zero uid
    expect(/useradd[^\n]*--uid\s+10001[^\n]*\bcog\b/.test(runtime) || /adduser[^\n]*\bcog\b/.test(runtime), `${file}: the stage creates the cog user`).toBe(true);
  }
});

/**
 * Every published port of the compose file: the service, and the text of the mapping. Both YAML forms are read: the
 * inline `ports: ["a:b", "c:d"]` the file uses today, and a block list (`ports:` then `- "a:b"` lines).
 */
function publishedPorts(): Array<{ service: string; mapping: string }> {
  const out: Array<{ service: string; mapping: string }> = [];
  let service = '';
  let inBlock = false;
  for (const line of read('docker-compose.yml').split(/\r?\n/)) {
    const head = /^ {2}([a-z][a-z0-9_-]*):\s*$/.exec(line);
    if (head !== null) {
      service = head[1] ?? '';
      inBlock = false;
      continue;
    }
    const inline = /^\s+ports:\s*\[(.*)\]\s*$/.exec(line);
    if (inline !== null) {
      for (const m of (inline[1] ?? '').matchAll(/["']([^"']+)["']/g)) out.push({ service, mapping: m[1] ?? '' });
      continue;
    }
    if (/^\s+ports:\s*$/.test(line)) {
      inBlock = true;
      continue;
    }
    const item = /^\s+-\s*["']?([^"'\s#]+)["']?\s*(#.*)?$/.exec(line);
    if (inBlock && item !== null) out.push({ service, mapping: item[1] ?? '' });
    else if (inBlock && !/^\s*#/.test(line) && line.trim() !== '') inBlock = false;
  }
  return out;
}

test('T-SEC-527 · Published ports bind to loopback only', { tag: ['@bug'] }, async () => {
  // Plan deviation: the plan reads `docker compose config --format json`. This row is in the api project, whose tests do
  // not touch docker (a stack row may; this one is not one), so the compose file's own `ports:` text is parsed, in both
  // YAML forms. A mapping with no host address in front is the one that binds 0.0.0.0.
  const ports = publishedPorts();
  const services = [...new Set(ports.map((p) => p.service))].sort();
  expect(services, 'the services that publish a port').toEqual(['admin', 'api', 'client-portal', 'minio', 'pgbouncer', 'postgres', 'vendor-portal', 'web']);
  const unbound = ports.filter((p) => !/^127\.0\.0\.1:/.test(p.mapping));
  await bug('RPT-DOC-07', {
    symptom: async () => {
      expect(unbound.length, 'every published mapping carries no host address').toBe(ports.length);
      expect([...new Set(unbound.map((p) => p.service))].sort(), 'postgres and minio are published on every interface').toEqual(expect.arrayContaining(['minio', 'postgres']));
    },
    fixed: async () => {
      expect(unbound, 'every published port binds 127.0.0.1').toEqual([]);
    },
  });
});
