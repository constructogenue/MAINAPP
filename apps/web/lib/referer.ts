/**
 * The page of this app a request came from (its `Referer`), for a route that answers by sending the person back to it
 * (an export or a download that did not leave, CF-MNY-12); `null` when the request names none.
 *
 * Only an http or https page of this app's host, and only a path that begins with one `/`: a path that begins `//` is
 * protocol-relative, and put in a `Location` it names another host (`https://this-app//elsewhere.example/x` has the path
 * `//elsewhere.example/x`). For http and https a backslash needs no rule of its own, as the address parser turns it into a
 * slash before the path is read; under any other scheme it does not, so `x://this-host/\elsewhere.example/x` would keep a
 * path a browser reads, in a `Location`, as another host. A browser sends a Referer only from an http(s) page, so refusing
 * every other scheme loses nothing real.
 *
 * "This app's host" is the host the browser asked for (`askedHost`), never `request.url`'s: the standalone server builds that
 * from the address it is bound to (`http://0.0.0.0:3000` in a container, Next's `attachRequestMeta`), so every page of the
 * app was another origin to it and each answer went back as bare text (T-DOC-010, T-RPT-067, T-RPT-073). Only the host is
 * compared, not the scheme, and ports 80 and 443 count as none, whichever scheme names them: a proxy that ends TLS asks the
 * app over http for a page the browser holds as https, and may say the host with its port or without. What a request says
 * of its own host sends nobody elsewhere, since the page only ever becomes a path in this app's `Location`.
 */
export function refererPage(request: Request): URL | null {
  const from = request.headers.get('referer');
  if (from === null) return null;
  try {
    const page = new URL(from);
    if (page.protocol !== 'http:' && page.protocol !== 'https:') return null;
    if (withoutDefaultPort(page.host) !== withoutDefaultPort(askedHost(request))) return null;
    return /^\/(?!\/)/.test(page.pathname) ? page : null;
  } catch {
    // not an address: no page can be named
    return null;
  }
}

/**
 * The host the browser asked for: what a proxy in front says it was asked (`X-Forwarded-Host`, its first entry, the
 * browser's), else the request's `Host`, else the host of the request's own address (a request built with none).
 */
function askedHost(request: Request): string {
  const forwarded = request.headers.get('x-forwarded-host')?.split(',')[0]?.trim() ?? '';
  const host = forwarded !== '' ? forwarded : (request.headers.get('host') ?? new URL(request.url).host);
  return host.toLowerCase();
}

/** `erp.example.com:443`, `erp.example.com:80` and `erp.example.com` are one host here: see `refererPage`. */
function withoutDefaultPort(host: string): string {
  return host.replace(/:(?:80|443)$/, '');
}
