/**
 * The noun a count names, in the number it needs: one takes the singular ("1 lead"), every other count the plural.
 * Screens hand over the plural they always have (`projects`, `surveys`, `entries`); this finds its singular, so no screen
 * writes "Total 1 projects" (CF-RG-31). A plural this cannot read as one (`status`, `address`) is left as it is.
 */
export function unitFor(count: number, plural: string): string {
  if (count !== 1) return plural;
  // a plural that is not the singular and an "s": a person is a person, however many people
  if (/^people$/i.test(plural)) return plural.startsWith('P') ? 'Person' : 'person';
  if (/ies$/i.test(plural)) return `${plural.slice(0, -3)}${plural.endsWith('IES') ? 'Y' : 'y'}`;
  if (/(ch|sh|x|ss|us)es$/i.test(plural)) return plural.slice(0, -2);
  if (/s$/i.test(plural) && !/(ss|us|is)$/i.test(plural)) return plural.slice(0, -1);
  return plural;
}
