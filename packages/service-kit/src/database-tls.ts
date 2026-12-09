// TLS to the database (RPT-E-4), the same for every process that connects: the API's pools and the worker's.
//
// `DATABASE_CA_CERT` is the PEM of the certificate authority that signed the database's TLS certificate. Managed
// Postgres signs with its own (Supabase, and RDS on AWS), which Node does not trust, so without it the choice is an
// unverified connection or none, and pg's default is none, in plaintext. Set, the connection is TLS and the certificate
// and the host name are checked (libpq's `verify-full`). `\n` written literally is accepted, because some places that
// hold a variable keep it to one line.
//
// Required outside local: in production (`NODE_ENV=production`: the runtime images and the hosted API), and for any
// database that is not on this machine or this compose network, whatever `NODE_ENV` says (the deploy path runs the
// migrator and the seed from a laptop, with none). Local is a loopback address, a host of one label (`localhost`, and
// compose's service names `postgres`, `pgbouncer`; not one all digits or hex, which is an IP address written as a
// number), or a unix socket. A managed database's host is a domain name, never one label. The host judged is the one pg
// connects to: a `host` in the URL's query replaces the one before it. And a URL the rule cannot read is refused: pg
// reads more forms than `new URL` does, and one it reads without TLS would otherwise go unchecked.
//
// And no TLS setting in the URL. pg reads `sslmode`, `ssl`, `sslrootcert`, `sslcert`, `sslkey`, `sslnegotiation` and
// `uselibpqcompat` from the URL's query and lets them replace what is set here, down to no TLS at all, so wherever TLS is
// set or required a URL carrying any of them is refused: the certificate is the one way TLS is configured.
// `scripts/database-tls.mjs` is the same rule for the scripts; `services/host/tests/database-tls.test.ts` holds both.

import type { ConnectionOptions } from 'node:tls';

export class DatabaseTlsRefused extends Error {
  override readonly name = 'DatabaseTlsRefused';
}

/** What pg is handed as `ssl`: the CA and the full check, or nothing (no TLS, local only). */
export type DatabaseTls = Pick<ConnectionOptions, 'ca' | 'rejectUnauthorized'> | undefined;

/** A database on this machine or this compose network: a loopback address, or a host of one label. */
export function isLocalDatabaseHost(host: string): boolean {
  const h = host.toLowerCase();
  if (h.startsWith('/')) return true; // a unix socket's directory
  return h === '::1' || h === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(h) || /^(?![0-9]+$)(?!0x)[a-z0-9_-]+$/.test(h);
}

/**
 * The `ssl` option for a pool connecting to `env[urlVar]`, or undefined for none. Throws `DatabaseTlsRefused` where TLS
 * is required and no `DATABASE_CA_CERT` is set, and for a URL carrying a TLS setting where TLS is set or required.
 */
export function databaseTlsFromEnv(env: NodeJS.ProcessEnv, urlVar = 'DATABASE_URL'): DatabaseTls {
  const ca = env['DATABASE_CA_CERT']?.replaceAll('\\n', '\n').trim() ?? '';
  const raw = env[urlVar] ?? '';
  let url: URL | null = null;
  if (raw !== '') {
    try {
      url = new URL(raw);
    } catch {
      throw new DatabaseTlsRefused(`${urlVar} is not a URL the TLS rule can read: write it as postgres://user:password@host:port/database.`);
    }
  }
  // the host pg connects to: a `host` in the URL's query replaces the one before it
  const host = url === null ? '' : (url.searchParams.get('host') ?? url.hostname);
  const required = env['NODE_ENV'] === 'production' || (url !== null && !isLocalDatabaseHost(host));
  if ((ca !== '' || required) && url !== null) {
    // the keys as pg reads them: decoded (`%73slmode` is `sslmode`) and in any case
    const setting = [...url.searchParams.keys()].map((k) => k.toLowerCase()).find((k) => k.startsWith('ssl') || k === 'uselibpqcompat');
    if (setting !== undefined) {
      throw new DatabaseTlsRefused(
        `${urlVar} carries ${setting}, which pg lets override the certificate check: take it off the URL. TLS to the database is set by DATABASE_CA_CERT alone.`,
      );
    }
  }
  if (ca === '') {
    if (required) {
      throw new DatabaseTlsRefused(
        "TLS to the database is required in production and for a database not on this machine: set DATABASE_CA_CERT to the PEM of the certificate authority that signed the database's certificate.",
      );
    }
    return undefined;
  }
  return { ca, rejectUnauthorized: true };
}
