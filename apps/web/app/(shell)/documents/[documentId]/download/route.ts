import { API_ROUTES } from '@cog/contracts';
import { identifiesNobody, load } from '@cog/design-system';
import { apiAsCaller } from '../../../../../lib/api';
import { refererPage } from '../../../../../lib/referer';

export const dynamic = 'force-dynamic';

/**
 * `GET /documents/<id>/download` — to the file, by way of a link minted now.
 *
 * The API signs a GET on the storage origin that lives two minutes and makes
 * the browser save the file (`Content-Disposition: attachment`). This answers
 * with a redirect to it, so a list carries `/documents/<id>/download`, which
 * needs a session, and never a storage URL, which would not (VAULT-01).
 */
export async function GET(request: Request, { params }: { params: Promise<{ documentId: string }> }): Promise<Response> {
  const { documentId } = await params;
  const result = await load(await apiAsCaller(), API_ROUTES.documentDownload, { params: { documentId } });
  // every answer but the file is a page of the app, never a line of bare text with a status that says something else
  // (CF-MNY-12): a document this login cannot have is the vault's own "could not be found", inside the shell with the way
  // back; a session that is gone signs in again. Only NOT_FOUND and FORBIDDEN mean "could not be found": a store that did
  // not answer, a limit, or an API that is not there is the vault saying that the file could not be fetched, and why.
  // Either is said by the vault the download was asked from: a project's, or else the firm's. The firm's vault answers
  // `?missing=` with `notFound()`, a 404, since nothing above it streams; a project's vault draws the not-found state in a
  // 200, because every page of a project streams under `projects/[projectId]/loading.tsx` and the status has left by then
  const vault = vaultOf(request);
  switch (result.kind) {
    case 'ok':
      return to(result.data.url);
    case 'unreachable':
      return to(`${vault}?download=unreachable`);
    default:
      if (identifiesNobody(result)) return to('/sign-in');
      return result.error.code === 'NOT_FOUND' || result.error.code === 'FORBIDDEN'
        ? to(`${vault}?missing=${encodeURIComponent(documentId)}`)
        : to(`${vault}?download=${encodeURIComponent(result.error.code)}`);
  }
}

/**
 * The vault the download was asked from: a project's (`/projects/<id>/documents`) when the Referer is that page of this app,
 * otherwise the firm's. Only the project's id is taken from the Referer, and only in the shape of one.
 */
function vaultOf(request: Request): string {
  const page = refererPage(request);
  const project = page === null ? undefined : /^\/projects\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/documents\/?$/i.exec(page.pathname)?.[1];
  return project === undefined ? '/documents' : `/projects/${project}/documents`;
}

function to(location: string): Response {
  return new Response(null, { status: 303, headers: { location, 'cache-control': 'no-store' } });
}
