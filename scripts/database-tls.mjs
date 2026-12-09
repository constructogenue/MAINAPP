// TLS to the database for the scripts that connect to it (RPT-E-4): the migrator, its bootstrap and the two seeds, which
// the deploy path runs against the hosted database with its most powerful login, from a laptop, with no NODE_ENV.
//
// The same rule as the services' (`packages/service-kit/src/database-tls.ts`, which these scripts cannot import: they
// run with plain node, before anything is built), read there in full: `DATABASE_CA_CERT` set, the connection is TLS with
// the certificate and the host name checked; required in production and for any database not on this machine or this
// compose network (judged on the host pg connects to); a URL the rule cannot read is refused; and wherever TLS is set or
// required, a URL carrying any TLS setting pg reads (`ssl…`, `uselibpqcompat`) is refused. `services/host/tests/database-tls.test.ts` holds the two to
// one table.

/**
 * A database on this machine or this compose network: a loopback address, or a host of one label.
 * @param {string} host
 * @returns {boolean}
 */
export function isLocalDatabaseHost(host) {
  const h = host.toLowerCase();
  if (h.startsWith('/')) return true; // a unix socket's directory
  return h === '::1' || h === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(h) || /^(?![0-9]+$)(?!0x)[a-z0-9_-]+$/.test(h);
}

/**
 * The `ssl` option for a connection to `url`, or undefined for none.
 * @param {NodeJS.ProcessEnv} env
 * @param {string} url
 * @param {string} name the variable the URL came from, for the refusal's words
 * @returns {{ ca: string; rejectUnauthorized: true } | undefined}
 */
export function databaseTls(env, url, name) {
  const ca = (env['DATABASE_CA_CERT'] ?? '').replaceAll('\\n', '\n').trim();
  /** @type {URL | null} */
  let parsed = null;
  if (url !== '') {
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`${name} is not a URL the TLS rule can read: write it as postgres://user:password@host:port/database.`);
    }
  }
  // the host pg connects to: a `host` in the query replaces the one before it
  const host = parsed === null ? '' : (parsed.searchParams.get('host') ?? parsed.hostname);
  const required = env['NODE_ENV'] === 'production' || (parsed !== null && !isLocalDatabaseHost(host));
  if ((ca !== '' || required) && parsed !== null) {
    const setting = [...parsed.searchParams.keys()].map((k) => k.toLowerCase()).find((k) => k.startsWith('ssl') || k === 'uselibpqcompat');
    if (setting !== undefined) {
      throw new Error(
        `${name} carries ${setting}, which pg lets override the certificate check: take it off the URL. TLS to the database is set by DATABASE_CA_CERT alone.`,
      );
    }
  }
  if (ca === '') {
    if (required) {
      throw new Error(
        "TLS to the database is required in production and for a database not on this machine: set DATABASE_CA_CERT to the PEM of the certificate authority that signed the database's certificate.",
      );
    }
    return undefined;
  }
  return { ca, rejectUnauthorized: true };
}

/**
 * What a script hands `new pg.Client`: the URL, and TLS by the rule above. Throws as `databaseTls` does.
 * @param {NodeJS.ProcessEnv} env
 * @param {string} url
 * @param {string} name
 * @returns {{ connectionString: string; ssl?: { ca: string; rejectUnauthorized: true } }}
 */
export function pgClientConfig(env, url, name) {
  const ssl = databaseTls(env, url, name);
  return ssl === undefined ? { connectionString: url } : { connectionString: url, ssl };
}
