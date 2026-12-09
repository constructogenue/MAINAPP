import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * **A row that names a stored object is not deleted without it** (RPT-E-6, the mechanism).
 *
 * Three tables hold the keys of objects in the bucket: a vault document (`workflow.documents.object_key`), a rendered
 * document (`jobs.document_renders.pdf_key`, `snapshot_key`) and a tenant's export (`jobs.tenant_exports.object_key`).
 * A document's delete takes its object with it (`deleteDocument`, CF-MNY-04). Renders and exports are never deleted:
 * how long they are kept, and what removes them then, is the retention decision RPT-E-6's remainder waits on. A delete
 * added to either before that, or a document delete that forgets the object, would leave a file outside every screen,
 * which is how a deleted signed contract stayed in the bucket. So the source is read for every delete of those tables.
 */

const REPO = join(import.meta.dirname, '../../..');
const ROOTS = ['services', 'packages', 'apps'];

function sources(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist' || entry === '.next' || entry === 'tests' || entry === 'migrations') continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) sources(path, out);
    else if (/\.(ts|tsx|mjs)$/.test(entry) && !entry.endsWith('.d.ts') && !/\.test\.tsx?$/.test(entry)) out.push(path);
  }
  return out;
}

const files = ROOTS.flatMap((root) => sources(join(REPO, root))).map((path) => ({ path: relative(REPO, path).replace(/\\/g, '/'), text: readFileSync(path, 'utf8') }));
const deletes = (table: RegExp): string[] => files.filter((f) => table.test(f.text)).map((f) => f.path);

describe('stored objects and their rows', () => {
  it('reads the source (an empty walk would pass everything below)', () => {
    expect(files.length).toBeGreaterThan(300);
    expect(deletes(/DELETE FROM workflow\.documents\b/)).toEqual(['services/workflow/src/application/documents.ts']);
  });

  it('deletes a document only with the object it stored', () => {
    const text = files.find((f) => f.path === 'services/workflow/src/application/documents.ts')?.text ?? '';
    const at = text.indexOf('DELETE FROM workflow.documents');
    expect(text.slice(at, at + 400), 'the delete returns the key and hands it to storage').toMatch(/RETURNING object_key[\s\S]*storage\.delete\(row\.object_key\)/);
  });

  it('deletes no render and no export: what removes them is the retention decision', () => {
    expect(deletes(/DELETE FROM jobs\.(document_renders|tenant_exports)\b/), 'deletes of rows whose objects would stay').toEqual([]);
  });
});
