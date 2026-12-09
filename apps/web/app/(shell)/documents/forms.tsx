'use client';

import { useState, type ReactNode } from 'react';
import { VAULT_ACCEPT, VAULT_SIGNATURE_BYTES, notTakenSentence, notThisTypeSentence, vaultFileTypeFor } from '@cog/contracts';
import { Field, Form, failed, type ActionState } from '@cog/design-system';
import { storageRefusal } from '../../../lib/storage-refusal';
import { registerDocument, startDocumentUpload } from './actions';

/**
 * Upload a file: ask for a form, post the bytes to storage, then register.
 * The client runs the middle step because the bytes go from the browser to the
 * storage origin directly; they never pass through this app or the API.
 */
async function uploadAndRegister(previous: ActionState, form: FormData): Promise<ActionState> {
  const file = form.get('file');
  if (!(file instanceof File)) return failed('Choose a file to upload.');
  // an empty file control sends a File of no bytes and no name: nothing was chosen. A named file with nothing in it is the other answer (O-12)
  if (file.size === 0 && file.name === '') return failed('Choose a file to upload.');
  if (file.size === 0) return failed('The file is empty.');
  // the vault's own checks, here, before a byte is sent, and in plain words (O-10): the kind of file, by what the browser
  // declared or else by its extension, and its first bytes
  const type = vaultFileTypeFor(file.name, file.type);
  if (type === undefined) return failed(notTakenSentence(file.name));
  const head = new Uint8Array(await file.slice(0, VAULT_SIGNATURE_BYTES).arrayBuffer());
  if (!type.signature(head)) return failed(notThisTypeSentence(type));

  // the same file already on this project is not stored twice (O-12); the project is the form's, or the record's own when it is one.
  // The check rides on the start of the upload (one server action, not two before any byte is sent)
  let twinOf: { checksum: string; projectId: string } | undefined;
  const projectField = form.get('projectId');
  const projectId = typeof projectField === 'string' && projectField !== '' ? projectField : form.get('entityType') === 'project' ? form.get('entityId') : null;
  if (typeof projectId === 'string' && projectId !== '' && globalThis.crypto?.subtle !== undefined) {
    const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', await file.arrayBuffer()));
    const checksum = Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
    twinOf = { checksum, projectId };
  }

  const started = await startDocumentUpload({ fileName: file.name, contentType: type.contentType, sizeBytes: file.size, ...(twinOf === undefined ? {} : { twinOf }) });
  // a refusal's way on is kept: an ended session offers sign-in in a new tab, this form and its file staying (N-12)
  if (!started.ok) return started.link === undefined ? failed(started.message) : { ...failed(started.message), link: started.link };

  const body = new FormData();
  for (const [name, value] of Object.entries(started.fields)) body.append(name, value);
  body.append('file', file);
  let stored: Response;
  try {
    stored = await fetch(started.url, { method: 'POST', body });
  } catch {
    return failed('File storage could not be reached, so nothing was uploaded.');
  }
  if (!stored.ok) return failed(await storageRefusal(stored));

  const register = new FormData();
  for (const name of ['entityType', 'entityId', 'base', 'projectId'] as const) {
    const value = form.get(name);
    if (typeof value === 'string') register.append(name, value);
  }
  register.append('objectKey', started.objectKey);
  register.append('fileName', file.name);
  return registerDocument(previous, register);
}

/**
 * `project`: inside a project, the file is the project's. `record`: the file is fixed to one record of a project and
 * stamped with it — a variation's evidence (RPT-C-28) — and the form says what it is for.
 */
/** What a firm-level file can be attached to (CF-MNY-09): each kind's word, and its records as [id, label]. */
export interface RecordChoices {
  /** Only the kinds there are records of, that this person can read: a kind with nothing to pick is not offered. */
  readonly kinds: ReadonlyArray<readonly [string, string]>;
  readonly records: Readonly<Record<string, ReadonlyArray<readonly [string, string]>>>;
  /** The kinds whose list was cut short at its first page: the picker says so. */
  readonly cutShort: readonly string[];
}

/**
 * A kind of record, then one of them (CF-MNY-09). It was two typed fields, so "P-101" reached a uuid column and "order" filed a
 * document against nothing; now only a record there is can be sent. The second list follows the first.
 */
function RecordPicker({ choices }: { choices: RecordChoices }): ReactNode {
  const [kind, setKind] = useState('');
  const records = kind === '' ? [] : (choices.records[kind] ?? []);
  return (
    <>
      <div className="field">
        <label htmlFor="register-entityType">Attached to</label>
        <select id="register-entityType" name="entityType" required value={kind} onChange={(event) => setKind(event.target.value)}>
          <option value="">Choose…</option>
          {choices.kinds.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label htmlFor="register-entityId">Record</label>
        <select id="register-entityId" name="entityId" required defaultValue="" key={kind}>
          <option value="">{kind === '' ? 'Choose what it is attached to first' : 'Choose…'}</option>
          {records.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
        {choices.cutShort.includes(kind) ? <span className="hint">The first {records.length} are listed.</span> : null}
      </div>
    </>
  );
}

export function RegisterDocumentForm({
  project,
  record,
  choices,
}: {
  project?: { readonly id: string; readonly code: string };
  record?: { readonly entityType: string; readonly entityId: string; readonly projectId: string; readonly base: string; readonly what: string };
  /** The firm-level form's kinds and records (CF-MNY-09); drawn only on the firm's vault. */
  choices?: RecordChoices;
}): ReactNode {
  return (
    <Form action={uploadAndRegister} submitLabel="Upload" pendingLabel="Uploading…">
      <div className="row">
        {record !== undefined ? (
          <>
            <input type="hidden" name="entityType" value={record.entityType} />
            <input type="hidden" name="entityId" value={record.entityId} />
            <input type="hidden" name="projectId" value={record.projectId} />
            <input type="hidden" name="base" value={record.base} />
            <p className="hint u-m0">{record.what}</p>
          </>
        ) : project === undefined ? (
          <RecordPicker choices={choices ?? { kinds: [], records: {}, cutShort: [] }} />
        ) : (
          <>
            {/* inside a project the file is the project's: the record is fixed, the project stamped */}
            <input type="hidden" name="entityType" value="project" />
            <input type="hidden" name="entityId" value={project.id} />
            <input type="hidden" name="base" value={`/projects/${project.id}/documents`} />
            <p className="hint u-m0">
              Attached to <b>{project.code}</b> — this project.
            </p>
          </>
        )}
      </div>
      <div className="row">
        <Field name="file" label="File" type="file" required accept={VAULT_ACCEPT} hint="A PDF, PNG, JPEG, WebP, DWG, XLSX or DOCX, up to 50 MB." />
      </div>
      <p className="hint u-m0">
        The file goes to storage under this firm’s own prefix, never through the app. Its size, type
        and checksum are read from what was stored, and a file that is not the type it claims is
        refused and removed.
      </p>
    </Form>
  );
}

