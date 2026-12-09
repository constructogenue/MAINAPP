/**
 * What a list's search box sends, as the pattern an `ILIKE` matches it with: the words anywhere in the column, and
 * nothing but the words. `%` and `_` are LIKE's wildcards and `\` its escape character (Postgres's default, so no
 * `ESCAPE` clause is needed), and a search typed with any of them used to match every row, or rows it did not name
 * (D-10). Each is escaped here, so "50%" finds a "50%" and not a "500". Blank is no search at all: `null`.
 */
export function searchPattern(q: string | undefined): string | null {
  const words = (q ?? '').trim();
  if (words === '') return null;
  return `%${words.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/**
 * The digits of a search that reads as a phone number, for matching a stored number however it was spaced
 * ("98450 12345", "+91-98450-12345"): only digits, spaces, `+`, `-`, `.` and brackets, and at least four digits.
 * Anything else, a name or a bill number with digits in it, is `null`, so it is matched as typed and no more (D-08).
 */
export function phoneDigits(q: string | undefined): string | null {
  const words = (q ?? '').trim();
  if (!/^[0-9+()\-.\s]+$/.test(words)) return null;
  const digits = words.replace(/\D/g, '');
  return digits.length >= 4 ? digits : null;
}
