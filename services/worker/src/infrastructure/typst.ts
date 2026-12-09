import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RenderError } from '../domain/typst-render.js';

/**
 * Running Typst (ADR-0013), as far as this process can confine it.
 *
 * Each render gets an empty temporary directory holding one file, the template,
 * and that directory is Typst's `--root`: a template's `read()` reaches nothing
 * else. Packages are pointed at an empty directory, so an `#import "@preview/…"`
 * finds nothing and downloads nothing; system fonts are ignored, so the same
 * inputs give the same PDF on any machine; the creation date is fixed, for the
 * same reason. The directory is removed afterwards, whatever happened.
 *
 * The network: in the stack, Typst runs in the renderer, a container with
 * `network_mode: none` (`renderTypst` below, §12 row 37).
 */

/** The templates that ship with the release, beside this package's source. */
const TEMPLATES_DIR = fileURLToPath(new URL('../../src/templates/', import.meta.url));

export function templatePath(template: string): string {
  if (!/^[a-z][a-z-]{1,40}$/.test(template)) throw new RenderError(`unknown template: ${template}`);
  return join(TEMPLATES_DIR, `${template}.typ`);
}

/** sha256 of a template's source, so a version can be held to its bytes. */
export async function templateHash(template: string): Promise<string> {
  return createHash('sha256').update(await readFile(templatePath(template))).digest('hex');
}

const RENDER_TIMEOUT_MS = 30_000;

/**
 * Render a template with its bound inputs.
 *
 * With `RENDER_SPOOL` set (the stack sets it), Typst does not run here: the
 * job goes to the renderer, a container with no network at all
 * (`sandbox/render-sandbox.mjs`, §12 row 37), through the one volume the two
 * share. Without it — a unit test, a machine with no stack — Typst runs in
 * this process, confined as below but with whatever network this has.
 */
export async function renderTypst(
  template: string,
  inputs: Readonly<Record<string, string>>,
  options: { readonly typst?: string; readonly timeoutMs?: number; readonly spool?: string } = {},
): Promise<Buffer> {
  const spool = options.spool ?? process.env['RENDER_SPOOL'];
  if (spool !== undefined && spool !== '') return renderInSandbox(spool, template, inputs, options.timeoutMs ?? RENDER_TIMEOUT_MS * 2);
  return renderHere(template, inputs, options);
}

/**
 * Hand one render to the renderer and wait for its answer. The directory is
 * written as `<id>.tmp` and renamed to `<id>.job`, so the renderer never sees
 * a half-written job; it answers in `<id>.done`, which this removes.
 */
async function renderInSandbox(spool: string, template: string, inputs: Readonly<Record<string, string>>, timeoutMs: number): Promise<Buffer> {
  const id = randomUUID();
  const staged = join(spool, `${id}.tmp`);
  await mkdir(staged, { recursive: true });
  await copyFile(templatePath(template), join(staged, 'main.typ'));
  await writeFile(join(staged, 'inputs.json'), JSON.stringify(inputs), 'utf8');
  await rename(staged, join(spool, `${id}.job`));
  const done = join(spool, `${id}.done`);
  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      const error = await readFile(join(done, 'error'), 'utf8').catch(() => null);
      if (error !== null) throw new RenderError(error);
      const pdf = await readFile(join(done, 'out.pdf')).catch(() => null);
      if (pdf !== null) return pdf;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    throw new RenderError(`the renderer did not answer within ${String(timeoutMs / 1000)} s — is it running?`);
  } finally {
    for (const suffix of ['.done', '.job', '.tmp']) await rm(join(spool, `${id}${suffix}`), { recursive: true, force: true });
  }
}

async function renderHere(
  template: string,
  inputs: Readonly<Record<string, string>>,
  options: { readonly typst?: string; readonly timeoutMs?: number },
): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), 'cog-render-'));
  try {
    const empty = join(dir, 'none');
    await mkdir(empty);
    await copyFile(templatePath(template), join(dir, 'main.typ'));
    const args = [
      'compile',
      '--root', dir,
      '--ignore-system-fonts',
      '--package-path', empty,
      '--package-cache-path', empty,
      '--creation-timestamp', '0',
      '--diagnostic-format', 'short',
    ];
    // Keys were checked and values escaped by `bindInputs` when the render was
    // asked for. execFile passes each argument as it is: no shell sees them.
    for (const [key, value] of Object.entries(inputs)) args.push('--input', `${key}=${value}`);
    args.push(join(dir, 'main.typ'), join(dir, 'out.pdf'));
    await new Promise<void>((resolve, reject) => {
      execFile(
        options.typst ?? 'typst',
        args,
        { timeout: options.timeoutMs ?? RENDER_TIMEOUT_MS, cwd: dir, env: { PATH: process.env['PATH'] ?? '' }, maxBuffer: 1 << 20 },
        (err, _stdout, stderr) => {
          if (err === null) resolve();
          // The renderer's own words, not the inputs: a short diagnostic names a
          // line of the template, and the template ships with the release.
          else reject(new RenderError(`typst failed: ${String(stderr).trim().slice(0, 400) || err.message}`));
        },
      );
    });
    return await readFile(join(dir, 'out.pdf'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
