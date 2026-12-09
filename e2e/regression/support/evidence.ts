import { expectStatus, type Api } from './api';

/**
 * The client's signed approval of a variation, attached to it the way the vault attaches any file: a form from the API,
 * the bytes to storage, then the registration against the variation (`change_order`, its id).
 *
 * A staff-recorded approval names one of these (RPT-C-28: "a client approval only through the client portal or with
 * captured evidence"); the composition root refuses an approval without it. `uploader` holds "Upload documents", which
 * the director who records the decision does not by default: someone on site attaches what the client signed.
 *
 * The file is synthetic, one page, so the vault's signature check accepts it.
 */
export async function attachSignedApproval(uploader: Api, changeOrder: { readonly id: string; readonly projectId: string; readonly number?: string }): Promise<string> {
  const fileName = `signed-approval-${changeOrder.number ?? changeOrder.id}.pdf`.replace(/[^A-Za-z0-9._-]/g, '-');
  const text = `%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >> endobj\n% ${fileName}\ntrailer << /Root 1 0 R >>\n%%EOF\n`;
  const bytes = Buffer.from(text, 'latin1');
  const form = expectStatus(
    await uploader.post<{ url: string; fields: Record<string, string>; objectKey: string }>('/api/v1/workflow/documents/uploads', {
      fileName,
      contentType: 'application/pdf',
      sizeBytes: bytes.length,
    }),
    201,
    `start the upload of ${fileName}`,
  );
  const body = new FormData();
  for (const [name, value] of Object.entries(form.fields)) body.append(name, value);
  body.append('file', new Blob([new Uint8Array(bytes)], { type: 'application/pdf' }), fileName);
  const stored = await fetch(form.url, { method: 'POST', body });
  if (!stored.ok) throw new Error(`storage answered ${String(stored.status)} to ${fileName}`);
  const registered = expectStatus(
    await uploader.post<{ id: string }>('/api/v1/workflow/documents', {
      objectKey: form.objectKey,
      entityType: 'change_order',
      entityId: changeOrder.id,
      fileName,
      projectId: changeOrder.projectId,
    }),
    201,
    `attach ${fileName} to the variation`,
  );
  return registered.id;
}
