// What a Postgres error may say in a log (RPT-E-5). Postgres names the offending values in two places: `detail`
// (`Key (gstin)=(27AAAAA0000A1Z5) already exists`, `Failing row contains (…)`) and, for a data exception (SQLSTATE class
// 22), the message itself (`invalid input syntax for type uuid: "…"`, `value "…" is out of range for type integer`).
// A GSTIN, a PAN or a bank account has no place in a log; what a reader needs to find the cause stays: which columns,
// which constraint, which type, what was wrong.

/**
 * A SQLSTATE: five characters, digits and capitals, at least one a digit (every class has one). node-postgres puts it on
 * the error as `code`; Node's own errors carry an errno name there (`EPIPE`, `EPERM`), all letters, and are not pg's.
 */
export function isPgError(error: unknown): error is Error & { code: string } {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return error instanceof Error && typeof code === 'string' && /^(?=[0-9A-Z]*[0-9])[0-9A-Z]{5}$/.test(code);
}

/**
 * Details that name no value, kept as they are: a deadlock's lock graph (40P01, which is logged so that someone looks
 * at it), a serialisation failure's reason code (40001), and a numeric field's precision (22003).
 */
const VALUE_FREE = [
  /^Process \d+ waits for [A-Za-z]+ on [a-z ]+ \d+(; blocked by process \d+\.)?(\s+Process \d+ waits for [A-Za-z]+ on [a-z ]+ \d+(; blocked by process \d+\.)?)*\.?$/s,
  /^Reason code: [A-Za-z ,()-]+\.?$/,
  /^A field with precision \d+, scale \d+ must round to an absolute value less than (10\^\d+|1)\.$/,
];

/** `detail` with the values taken out: its columns kept, a value-free shape kept whole, anything else redacted. */
export function redactPgDetail(detail: unknown): string | undefined {
  if (typeof detail !== 'string') return undefined;
  if (VALUE_FREE.some((shape) => shape.test(detail))) return detail;
  const key = /^Key \(([^)]*)\)=\(.*\)(.*)$/s.exec(detail);
  if (key !== null) return `Key (${key[1] ?? ''})=([redacted])${key[2] ?? ''}`;
  if (detail.startsWith('Failing row contains ')) return 'Failing row contains [redacted].';
  return '[redacted]';
}

/**
 * A message with a data exception's quoted value taken out; any other message is the server's own words. Postgres does
 * not escape a quote inside the value it quotes (`invalid input syntax for type %s: "%s"`), so everything from the first
 * quote to the last goes.
 */
export function redactPgMessage(code: string, message: string): string {
  return code.startsWith('22') ? message.replace(/"[\s\S]*"/, '"[redacted]"') : message;
}
