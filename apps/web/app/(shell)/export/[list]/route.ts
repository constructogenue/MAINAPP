import { API_ROUTES } from '@cog/contracts';
import { WORDS, load, relabel } from '@cog/design-system';
import { apiAsCaller } from '../../../../lib/api';
import { terms } from '../../../../lib/terms';
import { EXPORT_ROW_CAP, toCsv } from '../../../../lib/export';
import { EXPORT_LISTS, fileNameFor } from '../lists';
import { myEntitlements } from '../../../../lib/may-export';
import { refererPage } from '../../../../lib/referer';
import { exportGate, exportWhyCookie, noSession, statusFor } from '../../../../lib/export-refusal';

export const dynamic = 'force-dynamic';

/**
 * `GET /export/<list>?<the screen's filters>` — the list as a CSV file.
 *
 * Read as the signed-in caller, so the file holds exactly what that person may
 * see: a refusal from the API is a refusal here, with the same status, and
 * nothing is written for a caller who could not read the list. And only for a
 * caller holding `export_data` (RPT-C-27): reading a list is not exporting it.
 */
export async function GET(request: Request, { params }: { params: Promise<{ list: string }> }): Promise<Response> {
  const { list } = await params;
  const spec = Object.hasOwn(EXPORT_LISTS, list) ? EXPORT_LISTS[list] : undefined;
  if (spec === undefined) return plain(404, 'There is no export by that name.');
  const back = (code: string, status: number, message: string, why?: string): Response => refuse(request, code, status, message, why);
  // exporting a list is `export_data`'s, whatever the list (RPT-C-27): refused before anything is read, so a role that
  // may read a list on screen does not take it away as a file. The read itself is refused by its module, below. The grants
  // are read here, not through `callerActions`, which reads a refused read as no powers: a session that has ended is sent
  // to sign in again, and a read refused for anything else is said by its own code, not as a missing "Export data"
  const gate = exportGate(await myEntitlements(), spec.action);
  if (gate.kind === 'sign-in') return signIn();
  if (gate.kind === 'refuse') return back(gate.code, gate.status, gate.message, gate.why);

  const url = new URL(request.url);
  const client = await apiAsCaller();
  // one day for the file's name and for whatever the file is dated, so the two cannot fall either side of midnight IST
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
  const [result, t] = await Promise.all([spec.rows(client, url.searchParams, day), terms()]);
  // a column is a label: the firm's word for it, and the design's — Before GST, never Taxable
  const headers = (result.kind === 'ok' && result.headers !== undefined ? result.headers : spec.headers).map((h) => relabel(MONEY_WORDS[h] ?? h, t));

  switch (result.kind) {
    case 'unreachable':
      return back('unreachable', 503, 'The API is not reachable, so nothing was exported.');
    case 'too-many':
      return back('too-many', 413, `This list holds more than ${String(EXPORT_ROW_CAP)} rows. Narrow the filters and export again.`);
    case 'refused':
      return noSession(result.error.code) ? signIn() : back(result.error.code, statusFor(result.error.code), result.error.message, result.error.message);
    case 'ok': {
      // on the trail before the file leaves (RPT-E-3): what was taken, how much of it, filtered how; no record, no file
      const recorded = await load(client, API_ROUTES.recordExport, {
        params: { list },
        body: { rows: result.count ?? result.rows.length, filters: Object.fromEntries([...url.searchParams].slice(0, 20).map(([k, v]) => [k.slice(0, 64), v.slice(0, 500)])) },
      });
      if (recorded.kind === 'unreachable') return back('unreachable', 503, 'The API is not reachable, so nothing was exported.');
      if (recorded.kind === 'refused') {
        return noSession(recorded.error.code) ? signIn() : back(recorded.error.code, statusFor(recorded.error.code), recorded.error.message, recorded.error.message);
      }
      return new Response(toCsv(headers, result.rows, { ...(result.preamble === undefined ? {} : { preamble: result.preamble }), ...(result.footer === undefined ? {} : { footer: result.footer }) }), {
        status: 200,
        headers: {
          'content-type': 'text/csv; charset=utf-8',
          'content-disposition': `attachment; filename="${await fileNameFor(client, spec, url.searchParams, day)}"`,
          'cache-control': 'no-store',
        },
      });
    }
  }
}

/** The label map on a CSV's head, where the shipped words still stood. */
const MONEY_WORDS: Readonly<Record<string, string>> = { Taxable: WORDS.beforeGst, 'Taxable value': WORDS.beforeGst, Gross: WORDS.total };

function signIn(): Response {
  return new Response(null, { status: 303, headers: { location: '/sign-in', 'cache-control': 'no-store' } });
}

/**
 * A refusal of a list this app has, said on the page the export came from, not as a bare text page (CF-MNY-12): a 303 back
 * to the Referer when it is a page of this app, with `?export=<code>`, which the shell draws (`ExportRefused`). The server's
 * own sentence, where it gave one, goes in a cookie for a minute (`EXPORT_WHY_COOKIE`), not in the address: words in an
 * address are anybody's to write, and a link that drew them as the app's refusal would say what its writer chose. A request
 * that names no page of this app (`refererPage`: the host the browser asked for, a path that is not protocol-relative) keeps the text body and
 * its status.
 */
function refuse(request: Request, code: string, status: number, message: string, why?: string): Response {
  const page = refererPage(request);
  if (page === null || page.pathname.startsWith('/export')) return plain(status, message);
  page.searchParams.set('export', code);
  const headers = new Headers({ location: `${page.pathname}${page.search}`, 'cache-control': 'no-store' });
  // set or cleared: a sentence left from an earlier refusal is never drawn under this one
  headers.append('set-cookie', exportWhyCookie(why));
  return new Response(null, { status: 303, headers });
}

function plain(status: number, message: string): Response {
  return new Response(`${message}\n`, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });
}
