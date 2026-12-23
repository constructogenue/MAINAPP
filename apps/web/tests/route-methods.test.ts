import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

const APPS = join(import.meta.dirname, '..', '..');
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;

/**
 * Every app's `proxy.ts` (this one, the portals' and the console's) sends every request that is not a GET or a HEAD on to
 * what it was sent to, signed in or not, because in these apps that is always a server action: a form's POST, which answers
 * in the form (N-12). A route handler that took a POST would be reached without the sign-in redirect, so none may: a write
 * goes through a server action and the API, which checks the session itself. Read as text, one app's tests reading the
 * others' files, not importing them.
 */
const HANDLERS: Readonly<Record<string, readonly string[]>> = {
  web: [
    '(shell)/documents/[documentId]/download/route.ts',
    '(shell)/export/[list]/route.ts',
    '(shell)/money/client-billing/[invoiceId]/document/route.ts',
    '(shell)/projects/[projectId]/orders/[id]/document/route.ts',
    '(shell)/purchase-orders/[id]/document/route.ts',
    'api/ai/parse-invoice/route.ts',
    'api/boq-items/route.ts',
    'api/erp/[...path]/route.ts',
    'api/search/route.ts',
    'favicon.ico/route.ts',
  ],
  admin: [],
  hrms: ['api/erp/[...path]/route.ts'],
  'vendor-portal': [],
  'client-portal': ['(signed-in)/projects/[projectId]/billing/[invoiceId]/download/route.ts'],
};

function routeFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return routeFiles(path);
    return /^route\.(?:ts|tsx|js|jsx|mjs)$/.test(entry.name) ? [path] : [];
  });
}

/** The HTTP methods a route file exports, however it exports them: a function, a binding, a list, a destructuring. */
function methodsOf(source: string): string[] {
  return METHODS.filter((m) =>
    new RegExp(
      [
        `export\\s+(?:async\\s+)?function\\s+${m}\\b`,
        `export\\s+(?:const|let|var)\\s+${m}\\b`,
        `export\\s+(?:const|let|var)\\s*\\{[^}]*\\b${m}\\b[^}]*\\}\\s*=`,
        `export\\s*\\{[^}]*\\b${m}\\b[^}]*\\}`,
      ].join('|'),
    ).test(source),
  );
}

describe('the route handlers of every app', () => {
  for (const [app, named] of Object.entries(HANDLERS)) {
    it(`${app}: are the ones named here, and answer GET alone`, () => {
      const root = join(APPS, app, 'app');
      const files = routeFiles(root);
      expect(files.map((f) => relative(root, f).split(sep).join('/')).sort()).toEqual([...named].sort());
      for (const file of files) {
        const source = readFileSync(file, 'utf8');
        const rel = relative(APPS, file).split(sep).join('/');
        // a re-export hides what it brings: each method is written in the route file, where this can read it
        expect(source, rel).not.toMatch(/export\s*\*/);
        const expected = rel.endsWith('api/ai/parse-invoice/route.ts')
          ? ['POST']
          : rel.endsWith('api/erp/[...path]/route.ts')
            ? ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']
            : ['GET'];
        expect(methodsOf(source), rel).toEqual(expected);
      }
    });
  }

  it('has no pages router, whose API routes would take any method', () => {
    for (const app of Object.keys(HANDLERS)) {
      for (const dir of ['pages', 'src/pages']) expect(existsSync(join(APPS, app, dir)), `${app}/${dir}`).toBe(false);
    }
  });

  it('no other app has route handlers to name', () => {
    expect(readdirSync(APPS).filter((a) => !a.startsWith('.')).sort()).toEqual(Object.keys(HANDLERS).sort());
  });

  it('reads a method however it is exported, and not a name that only begins with one', () => {
    expect(methodsOf('export async function POST(request: Request) {}')).toEqual(['POST']);
    expect(methodsOf('export function GET() {}\nexport const PUT = handler;')).toEqual(['GET', 'PUT']);
    expect(methodsOf('export { handler as GET, handler as POST };')).toEqual(['GET', 'POST']);
    expect(methodsOf('export const { GET, DELETE } = handlers;')).toEqual(['GET', 'DELETE']);
    expect(methodsOf('export const POSTED = 1;\nexport async function GET() {} // POST')).toEqual(['GET']);
  });
});
