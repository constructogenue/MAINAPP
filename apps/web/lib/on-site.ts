/**
 * A path on this app, or `fallback`: for a redirect to an address a request carried (a decision's `after`, bound into a
 * form by the page), which must never send anyone off the site. The address is read as a browser reads it, so a tab or a
 * line break inside it (`/\t/evil.example`, which a browser reads as `//evil.example`) is no way round the check.
 */
export function onSite(address: string, fallback: string): string {
  const BASE = 'http://app.invalid';
  let read: URL;
  try {
    read = new URL(address, BASE);
  } catch {
    return fallback;
  }
  if (read.origin !== BASE || !address.startsWith('/')) return fallback;
  return `${read.pathname}${read.search}${read.hash}`;
}
