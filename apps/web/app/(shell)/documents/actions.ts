'use server';

import { revalidatePath } from 'next/cache';
import { API_ROUTES, registerDocumentInput } from '@cog/contracts';
import { apiAsCaller } from '../../../lib/api';
import { indiaDay, load, refused } from '@cog/design-system';
import { failed, messageFor, optionalText, succeeded, text, type ActionState, type RefusalTarget } from '@cog/design-system';
import { revalidateAfter } from '../../../lib/revalidate';

/**
 * The document vault: the bytes go to storage, never through this app or the API.
 *
 * Three legacy defects are what that is about:
 *
 *   - **VAULT-01.** `attachments.js:75-83` writes uploads into
 *     `public/uploads/` and stores the path. That directory is served with no
 *     session and no tenant check, so anything in it — signed contracts
 *     included — is retrievable by URL by anyone who knows or guesses it.
 *   - **VAULT-02.** The alternative path base64-encodes the file into a
 *     column, so a 20 MB drawing is a 27 MB row that every list query reads.
 *   - The vault screen sends `fileSize: 1024 * 50` and
 *     `fileType: 'application/octet-stream'` as literals regardless of the real
 *     file (`DocumentVaultView.js:51-52`), so the size and type recorded are
 *     the same for every document ever uploaded.
 *
 * An upload is three steps, and the browser runs the middle one: this asks the
 * API for a form (`startDocumentUpload`), the browser posts the file to the
 * storage origin with it, and `registerDocument` asks the API to record what
 * was stored. The API reads the size, type and checksum from the stored
 * object, so nothing the browser says about the file is recorded.
 */
export async function startDocumentUpload(file: {
  fileName: string;
  contentType: string;
  sizeBytes: number;
  /** The file's sha256 and the project it is going to: the same file already there is refused before a byte is sent (O-12). */
  twinOf?: { checksum: string; projectId: string };
}): Promise<{ ok: true; url: string; fields: Record<string, string>; objectKey: string } | { ok: false; message: string; link?: RefusalTarget }> {
  const { twinOf, ...body } = file;
  // asked in this same action, not a call of its own: one upload is two server actions, the start and the registration
  if (twinOf !== undefined) {
    const twin = await findStoredCopy({ fileName: file.fileName, ...twinOf });
    if (twin !== null) return { ok: false, message: `This file is already in the vault as ${twin.fileName}, uploaded ${indiaDay(twin.createdAt)}.` };
  }
  const result = await load(await apiAsCaller(), API_ROUTES.startDocumentUpload, { body });
  if (result.kind !== 'ok') {
    const answer = refused(result);
    return { ok: false, message: answer.error ?? messageFor(result), ...(answer.link === undefined ? {} : { link: answer.link }) };
  }
  return { ok: true, url: result.data.url, fields: result.data.fields, objectKey: result.data.objectKey };
}

/**
 * The copy of this file already on the project, if there is one: same name, same bytes (sha256), same project (O-12).
 * The browser hashes the file; the API's list has each stored file's checksum. Null when there is none or it cannot be asked.
 */
async function findStoredCopy(file: {
  fileName: string;
  checksum: string;
  projectId: string;
}): Promise<{ fileName: string; createdAt: string } | null> {
  const result = await load(await apiAsCaller(), API_ROUTES.listDocuments, {
    query: { q: file.fileName, projectId: file.projectId, limit: '100' },
  });
  if (result.kind !== 'ok') return null;
  const twin = result.data.items.find((d) => d.fileName === file.fileName && d.checksum === file.checksum && d.projectId === file.projectId);
  return twin === undefined ? null : { fileName: twin.fileName, createdAt: twin.createdAt };
}

export async function registerDocument(
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  const objectKey = text(form, 'objectKey');
  const entityType = text(form, 'entityType');
  const entityId = text(form, 'entityId');
  const fileName = text(form, 'fileName');
  if (objectKey.length === 0 || entityType.length === 0 || entityId.length === 0 || fileName.length === 0) {
    return failed('Choose a file and say what it is attached to.');
  }

  // the project a record's file belongs to, when the record is not itself the project (a variation's evidence);
  // checked here, because the contract parses the body and a malformed id would be refused by its field's name, not in these words
  const projectId = optionalText(form, 'projectId');
  if (projectId !== undefined && !registerDocumentInput.shape.projectId.safeParse(projectId).success) return failed('That project is not one this file can be attached to.');
  const result = await load(await apiAsCaller(), API_ROUTES.registerDocument, {
    body: { objectKey, entityType, entityId, fileName, ...(projectId === undefined ? {} : { projectId }) },
  });
  if (result.kind !== 'ok') return refused(result);

  revalidatePath('/documents');
  // the project's twin, or the variations a file was attached from, when the form was theirs
  const base = optionalText(form, 'base');
  if (base !== undefined && /^\/projects\/[^/]+\/(documents|change-orders)$/.test(base)) revalidatePath(base);
  return succeeded(`${result.data.fileName} stored and registered.`);
}

/**
 * Delete more than one at once — the vault's bulk bar has no batch endpoint
 * behind it, so this is `DELETE /workflow/documents/:id` called once per id, sequentially,
 * server-side. "Download as a zip" and "Share a link" (the design's other two
 * bulk actions) have no endpoint at all and are not built here —
 * `HUMAN(DATA-documents-bulk)`.
 */
export async function bulkDeleteDocuments(
  documentIds: readonly string[],
): Promise<{ deleted: number; refusal: string | null; link?: RefusalTarget }> {
  const client = await apiAsCaller();
  let deleted = 0;
  // the first refusal is the answer (CF-MNY-04): it used to be discarded, so a refused delete read as done. In the words a
  // form's refusal has, so an ended session is said as one, with its way to sign in again (N-12)
  let stopped: Exclude<Awaited<ReturnType<typeof load>>, { kind: 'ok' }> | null = null;
  for (const documentId of documentIds) {
    const res = await load(client, API_ROUTES.deleteDocument, { params: { documentId } });
    if (res.kind === 'ok') deleted += 1;
    else {
      stopped = res;
      break;
    }
  }
  if (stopped === null) {
    revalidatePath('/documents');
    return { deleted, refusal: null };
  }
  // what was deleted before the stop is redrawn, unless the stop says nobody is signed in (`revalidateAfter`)
  if (deleted > 0) revalidateAfter(stopped, '/documents');
  const answer = refused(stopped);
  return { deleted, refusal: answer.error, ...(answer.link === undefined ? {} : { link: answer.link }) };
}
