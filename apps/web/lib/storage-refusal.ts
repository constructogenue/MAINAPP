/**
 * What file storage's refusal of the bytes means, said as what happened (CF-RG-100). Storage answers in S3's XML with a
 * `<Code>` and a `<Message>`. The file is blamed only when storage says the file is what it refused: over or under the size
 * the form allows (`EntityTooLarge`, `EntityTooSmall`), or an `AccessDenied` whose message says one of the form's conditions
 * failed ("Policy Condition failed": the size or the type it fixed). "Invalid according to Policy" alone is not that: S3
 * says it of a form at fault too ("Extra input fields"), which no other file would mend. Nor is `InvalidArgument`: S3 says it
 * of the form as much as of the file ("POST requires exactly one file upload per request"), so it is named as storage's own
 * refusal, by its code, and not offered as something another file or a second try would mend. An expired form is not the
 * file's fault and no file the person picks would help, so it says to try again: S3 says that as `ExpiredToken`, and as an
 * `AccessDenied` reading "Invalid according to Policy: Policy expired", which is checked first because it carries the
 * policy's words too. A bare `AccessDenied` is named as storage's own refusal, by its code; anything else storage answered
 * is said with its status, to try again.
 */
export async function storageRefusal(stored: Response): Promise<string> {
  const body = await stored.text().catch(() => '');
  const code = /<Code>([^<]*)<\/Code>/.exec(body)?.[1] ?? '';
  const said = /<Message>([^<]*)<\/Message>/.exec(body)?.[1] ?? '';
  if (code === 'EntityTooLarge' || code === 'EntityTooSmall') return FILE_REFUSED;
  if (code === 'ExpiredToken' || /request has expired|policy expired/i.test(said)) {
    return 'The upload form has expired, so nothing was uploaded. Choose the file and try again.';
  }
  if (code === 'AccessDenied' && /policy condition failed/i.test(said)) return FILE_REFUSED;
  // an AccessDenied that says nothing of the policy, or an InvalidArgument, is storage refusing, and says its code
  if (stored.status === 403 || code === 'AccessDenied' || code === 'InvalidArgument') {
    return `File storage refused the file (${code === '' ? String(stored.status) : code}), so nothing was uploaded.`;
  }
  return `File storage could not take the file (it answered ${String(stored.status)}), so nothing was uploaded. Try again.`;
}

const FILE_REFUSED = 'File storage refused the file: it may be larger or a different type than it said.';
