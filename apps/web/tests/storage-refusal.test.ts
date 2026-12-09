import { describe, expect, it } from 'vitest';
import { storageRefusal } from '../lib/storage-refusal';

/** Storage's refusal of an upload, as S3 and MinIO write it. */
function refusal(status: number, code: string | null, message?: string): Response {
  const body = code === null ? '' : `<Error><Code>${code}</Code>${message === undefined ? '' : `<Message>${message}</Message>`}</Error>`;
  return new Response(body, { status, headers: { 'content-type': 'application/xml' } });
}

const FILE = 'File storage refused the file: it may be larger or a different type than it said.';
const EXPIRED = 'The upload form has expired, so nothing was uploaded. Choose the file and try again.';

describe('storageRefusal: what storage refusing the bytes means (CF-RG-100)', () => {
  it('blames the file when storage says the file is over or under the size the form allows', async () => {
    expect(await storageRefusal(refusal(400, 'EntityTooLarge', 'Your proposed upload exceeds the maximum allowed size'))).toBe(FILE);
    expect(await storageRefusal(refusal(400, 'EntityTooSmall', 'Your proposed upload is smaller than the minimum allowed size'))).toBe(FILE);
  });

  it('does not blame the file for an InvalidArgument, which S3 says of a form at fault too, and names it as storage’s own', async () => {
    expect(await storageRefusal(refusal(400, 'InvalidArgument', 'POST requires exactly one file upload per request.'))).toBe(
      'File storage refused the file (InvalidArgument), so nothing was uploaded.',
    );
    expect(await storageRefusal(refusal(400, 'InvalidArgument'))).toBe('File storage refused the file (InvalidArgument), so nothing was uploaded.');
  });

  it('blames the file when storage says one of the form’s conditions failed, in any case, and not for a form at fault', async () => {
    expect(await storageRefusal(refusal(403, 'AccessDenied', 'Invalid according to Policy: Policy Condition failed: ["eq", "$Content-Type", "application/pdf"]'))).toBe(FILE);
    expect(await storageRefusal(refusal(403, 'AccessDenied', 'Policy Condition failed'))).toBe(FILE);
    expect(await storageRefusal(refusal(403, 'AccessDenied', 'policy condition failed: ["content-length-range", 1, 20971520]'))).toBe(FILE);
    // the policy refusing the form itself is not the file's fault: storage's own refusal, by its code
    expect(await storageRefusal(refusal(403, 'AccessDenied', 'Invalid according to Policy: Extra input fields: x-amz-meta-y'))).toBe(
      'File storage refused the file (AccessDenied), so nothing was uploaded.',
    );
  });

  it('says an expired form is expired, as a token or as the policy, not that the file was refused', async () => {
    expect(await storageRefusal(refusal(403, 'ExpiredToken', 'The provided token has expired.'))).toBe(EXPIRED);
    expect(await storageRefusal(refusal(403, 'AccessDenied', 'Invalid according to Policy: Policy expired.'))).toBe(EXPIRED);
  });

  it('names a bare AccessDenied, or one whose message says nothing of the policy, as storage’s own refusal', async () => {
    expect(await storageRefusal(refusal(403, 'AccessDenied'))).toBe('File storage refused the file (AccessDenied), so nothing was uploaded.');
    expect(await storageRefusal(refusal(403, 'AccessDenied', 'Access Denied.'))).toBe('File storage refused the file (AccessDenied), so nothing was uploaded.');
    expect(await storageRefusal(refusal(403, null))).toBe('File storage refused the file (403), so nothing was uploaded.');
  });

  it('says a storage fault is storage’s, with the status it answered', async () => {
    expect(await storageRefusal(refusal(500, 'InternalError', 'We encountered an internal error. Please try again.'))).toBe(
      'File storage could not take the file (it answered 500), so nothing was uploaded. Try again.',
    );
  });
});
