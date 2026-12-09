import { createHash } from 'node:crypto';
import { RUN } from './env';

/**
 * Synthetic identifiers and unique names.
 *
 * Every identifier is generated, never copied from real data (workspace rule:
 * fixtures are synthetic). GSTINs carry a valid check digit, so a validation
 * test proves the product refuses a BAD one rather than refusing everything.
 */

const ALNUM = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** A deterministic number from a seed, so a test's data is stable across its retries. */
function seeded(seed: string): () => number {
  let counter = 0;
  return () => {
    const h = createHash('sha256').update(`${seed}:${String(counter++)}`).digest();
    return h.readUInt32BE(0);
  };
}

/**
 * A syntactically valid PAN. The 4th character says who holds it:
 * `C` company, `P` individual, `H` HUF, `F` firm, `A` AOP, `T` trust.
 */
export function pan(seed: string, holder: 'C' | 'P' | 'H' | 'F' | 'A' | 'T' = 'C'): string {
  const r = seeded(`pan:${seed}`);
  const letter = () => LETTERS[r() % 26] as string;
  const digit = () => String(r() % 10);
  return `${letter()}${letter()}${letter()}${holder}${letter()}${digit()}${digit()}${digit()}${digit()}${letter()}`;
}

/** The GSTIN check character for the first 14 characters (the published mod-36 algorithm). */
export function gstinCheckChar(first14: string): string {
  let sum = 0;
  for (let i = 0; i < 14; i += 1) {
    const value = ALNUM.indexOf(first14.charAt(i));
    if (value < 0) throw new Error(`not a GSTIN character: ${first14.charAt(i)}`);
    const product = value * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(product / 36) + (product % 36);
  }
  return ALNUM.charAt((36 - (sum % 36)) % 36);
}

/** A GSTIN with a valid check digit, for a state code (29 Karnataka, 27 Maharashtra, 36 Telangana…). */
export function gstin(seed: string, stateCode = '29', holder: 'C' | 'P' | 'F' = 'C'): string {
  const body = `${stateCode}${pan(seed, holder)}1Z`;
  return `${body}${gstinCheckChar(body)}`;
}

/** The same GSTIN with its check digit deliberately wrong. */
export function gstinWithBadCheck(seed: string, stateCode = '29'): string {
  const good = gstin(seed, stateCode);
  const bad = good.slice(-1) === '0' ? '1' : '0';
  return `${good.slice(0, 14)}${bad}`;
}

/** `<base> · <testId> · <run>` — unique across tests and across runs of a reused database. */
export function uniqueName(base: string, testId: string): string {
  return `${base} · ${testId} · ${RUN}`;
}

/** A short unique code for fields with a tight length or format (project codes, bill numbers). */
export function uniqueCode(prefix: string, testId: string, max = 20): string {
  const h = createHash('sha256').update(`${testId}:${RUN}`).digest('hex').slice(0, 6).toUpperCase();
  return `${prefix}-${h}`.slice(0, max);
}

/** An `.example` address, unique to the test and the run. */
export function email(local: string, testId: string, domain = 'regress.example'): string {
  const h = createHash('sha256').update(`${local}:${testId}:${RUN}`).digest('hex').slice(0, 8);
  return `${local.toLowerCase().replace(/[^a-z0-9.]/g, '.')}.${h}@${domain}`;
}

/** An idempotency key, unique per call site. */
export function idemKey(testId: string, n = 0): string {
  return `rg.${testId}.${RUN}.${String(n)}`.replace(/[^A-Za-z0-9.:_-]/g, '-').slice(0, 100);
}

/** A date as the API takes it, offset in days from a base (default: today in IST). */
export function isoDate(offsetDays = 0, base?: string): string {
  const start = base === undefined ? todayIST() : base;
  const d = new Date(`${start}T12:00:00+05:30`);
  d.setUTCDate(d.getUTCDate() + offsetDays);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(d);
}

/** Today's date in India, as `YYYY-MM-DD`. The server's "today" is IST; the browser's clock is not used. */
export function todayIST(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
}

/**
 * A project's code as it sits in an exported file's name (O-07, `fileNameFor` in `export/lists.ts`): runs of anything but
 * letters and digits become one hyphen, none at either end. The code is the test's own project's, so the name it expects
 * is exact.
 */
export function exportNameToken(code: string): string {
  return code.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/** The Indian financial year a date falls in, as the numbering prints it: `2026-27`. */
export function financialYear(isoDay: string): string {
  const [y, m] = isoDay.split('-').map(Number) as [number, number];
  const start = m >= 4 ? y : y - 1;
  return `${String(start)}-${String(start + 1).slice(-2)}`;
}
