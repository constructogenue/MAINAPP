import { createHash, createHmac } from 'node:crypto';

/**
 * Object storage, through the S3 API.
 *
 * The same code runs against the MinIO in `docker-compose.yml` and against S3
 * in `ap-south-1`: every request is Signature Version 4, path-style
 * (`<endpoint>/<bucket>/<key>`), which both accept. Signing is done here with
 * `node:crypto` rather than through the AWS SDK, whose S3 client and presigners
 * bring several dozen packages for the five operations this needs.
 *
 * **Two endpoints, because two parties reach the store.** The API and the
 * worker reach it on the internal network (`S3_ENDPOINT`, `http://minio:9000`
 * in compose); a browser reaches it at `S3_PUBLIC_ENDPOINT`
 * (`http://localhost:9000`). A presigned GET signs the Host it will be sent
 * to, so a URL signed for the internal name fails in the browser. Everything a
 * browser is handed is signed for the public endpoint; everything the server
 * sends itself goes to the internal one.
 *
 * The bucket is private. No object is reachable without a signature, and every
 * signature here expires within minutes.
 */

export class StorageNotConfigured extends Error {
  override readonly name = 'StorageNotConfigured';
}

export class StorageError extends Error {
  override readonly name = 'StorageError';
}

export interface StorageConfig {
  /** Where the server sends its own requests. */
  readonly endpoint: string;
  /** Where a browser is sent. The origin a CSP must allow. */
  readonly publicEndpoint: string;
  readonly bucket: string;
  readonly region: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
}

/** The environment variables storage reads, in the order a refusal names them. */
export const STORAGE_ENV = [
  'S3_ENDPOINT',
  'S3_PUBLIC_ENDPOINT',
  'S3_BUCKET',
  'S3_REGION',
  'S3_ACCESS_KEY_ID',
  'S3_SECRET_ACCESS_KEY',
] as const;

/**
 * The storage settings, or the names of the ones missing.
 *
 * There is no default for any of them. A missing endpoint that fell back to
 * something would put a tenant's files somewhere nobody chose.
 */
export function storageConfigFromEnv(
  env: NodeJS.ProcessEnv,
): { readonly ok: true; readonly config: StorageConfig } | { readonly ok: false; readonly missing: readonly string[] } {
  const value = (name: (typeof STORAGE_ENV)[number]): string => (env[name] ?? '').trim();
  const missing = STORAGE_ENV.filter((name) => value(name) === '');
  if (missing.length > 0) return { ok: false, missing };
  return {
    ok: true,
    config: {
      endpoint: value('S3_ENDPOINT').replace(/\/+$/, ''),
      publicEndpoint: value('S3_PUBLIC_ENDPOINT').replace(/\/+$/, ''),
      bucket: value('S3_BUCKET'),
      region: value('S3_REGION'),
      accessKeyId: value('S3_ACCESS_KEY_ID'),
      secretAccessKey: value('S3_SECRET_ACCESS_KEY'),
    },
  };
}

export interface PresignedPost {
  /** The form's action: the bucket on the public endpoint. */
  readonly url: string;
  /** Every field, in order, before the file. The file goes last. */
  readonly fields: Readonly<Record<string, string>>;
  readonly expiresAt: string;
}

export interface StoredObject {
  readonly sizeBytes: number;
  readonly contentType: string;
}

export interface ObjectStore {
  /** The browser-facing origin, e.g. `http://localhost:9000`. */
  readonly publicOrigin: string;
  /**
   * An upload form for exactly one key, one content type, and at most
   * `maxBytes`. A POST, not a PUT: only a POST policy enforces
   * `content-length-range`, so an oversize file is refused by the store itself.
   */
  presignPost(input: { key: string; contentType: string; maxBytes: number; ttlSeconds: number }): PresignedPost;
  /** A download link that makes the browser save the file rather than render it. */
  presignGet(input: { key: string; ttlSeconds: number; fileName: string; contentType: string }): { url: string; expiresAt: string };
  /** The object's size and stored type, or null when nothing is stored under the key. */
  head(key: string): Promise<StoredObject | null>;
  /** The object's bytes, streamed. */
  read(key: string): Promise<AsyncIterable<Uint8Array>>;
  put(key: string, body: Uint8Array, contentType: string): Promise<void>;
  /**
   * Bytes whose length is not known before the last of them, stored in parts and never held whole (an export's zip,
   * O-13). Answers what was stored: its size and its SHA-256.
   */
  putStream(key: string, chunks: AsyncIterable<Uint8Array>, contentType: string): Promise<{ readonly sizeBytes: number; readonly sha256: string }>;
  delete(key: string): Promise<void>;
}

/**
 * A part of a streamed upload. S3 takes parts of at least 5 MiB, the last excepted, and at most 10,000 of them: 16 MiB
 * parts carry an archive to 156 GiB, past the zip's own 4 GiB.
 */
const PART_BYTES = 16 * 1024 * 1024;

/** How long storage has to answer a request, and, for a file being read, to send each next chunk. */
const REQUEST_MS = 60_000;

function xmlText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * The store the environment describes. When a setting is missing, every
 * operation throws `StorageNotConfigured` naming it; nothing falls back.
 */
export function objectStoreFromEnv(env: NodeJS.ProcessEnv, fetchImpl: typeof fetch = fetch): ObjectStore {
  const read = storageConfigFromEnv(env);
  if (read.ok) return s3ObjectStore(read.config, fetchImpl);
  const refuse = (): never => {
    throw new StorageNotConfigured(`file storage is not configured: set ${read.missing.join(', ')}`);
  };
  return {
    get publicOrigin(): string {
      return refuse();
    },
    presignPost: refuse,
    presignGet: refuse,
    head: refuse,
    read: refuse,
    put: refuse,
    putStream: refuse,
    delete: refuse,
  };
}

export function s3ObjectStore(config: StorageConfig, fetchImpl: typeof fetch = fetch): ObjectStore {
  const objectUrl = (base: string, key: string): URL => new URL(`${base}/${uriEncode(config.bucket, false)}/${uriEncode(key, false)}`);
  const signer = { region: config.region, accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey };

  async function send(
    method: 'GET' | 'HEAD' | 'PUT' | 'POST' | 'DELETE',
    key: string,
    body?: Uint8Array,
    contentType?: string,
    query: Readonly<Record<string, string>> = {},
    signal: AbortSignal = AbortSignal.timeout(REQUEST_MS),
  ): Promise<Response> {
    const url = objectUrl(config.endpoint, key);
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
    const payloadHash = sha256Hex(body ?? new Uint8Array());
    const headers = signHeaders(signer, {
      method,
      url,
      headers: contentType === undefined ? {} : { 'content-type': contentType },
      payloadHash,
      now: new Date(),
    });
    const init: RequestInit = { method, headers, signal };
    if (body !== undefined) init.body = body;
    return fetchImpl(url, init);
  }

  return {
    publicOrigin: new URL(config.publicEndpoint).origin,

    presignPost({ key, contentType, maxBytes, ttlSeconds }) {
      const now = new Date();
      const { amzDate, scope } = dates(now, config.region);
      const credential = `${config.accessKeyId}/${scope}`;
      const expiresAt = new Date(now.getTime() + ttlSeconds * 1000).toISOString();
      const policy = {
        expiration: expiresAt,
        conditions: [
          { bucket: config.bucket },
          ['eq', '$key', key],
          ['eq', '$Content-Type', contentType],
          ['content-length-range', 1, maxBytes],
          { 'x-amz-algorithm': 'AWS4-HMAC-SHA256' },
          { 'x-amz-credential': credential },
          { 'x-amz-date': amzDate },
        ],
      };
      const encoded = Buffer.from(JSON.stringify(policy), 'utf8').toString('base64');
      const signature = hmacHex(signingKey(config.secretAccessKey, amzDate.slice(0, 8), config.region), encoded);
      return {
        url: `${config.publicEndpoint}/${uriEncode(config.bucket, false)}`,
        fields: {
          key,
          'Content-Type': contentType,
          'x-amz-algorithm': 'AWS4-HMAC-SHA256',
          'x-amz-credential': credential,
          'x-amz-date': amzDate,
          policy: encoded,
          'x-amz-signature': signature,
        },
        expiresAt,
      };
    },

    presignGet({ key, ttlSeconds, fileName, contentType }) {
      const now = new Date();
      const url = presignUrl(signer, {
        method: 'GET',
        url: objectUrl(config.publicEndpoint, key),
        ttlSeconds,
        now,
        // Overrides S3 and MinIO both honour: the file is saved, never rendered
        // on the storage origin, and served as the type it was verified as.
        query: {
          'response-content-disposition': contentDisposition(fileName),
          'response-content-type': contentType,
        },
      });
      return { url: url.toString(), expiresAt: new Date(now.getTime() + ttlSeconds * 1000).toISOString() };
    },

    async head(key) {
      const res = await send('HEAD', key);
      if (res.status === 404) return null;
      if (!res.ok) throw new StorageError(`storage answered ${String(res.status)} to a HEAD`);
      return {
        sizeBytes: Number(res.headers.get('content-length') ?? '0'),
        contentType: res.headers.get('content-type') ?? '',
      };
    },

    async read(key) {
      // A stored file streams for as long as it keeps coming: the answer within REQUEST_MS, then each chunk within
      // REQUEST_MS of being asked for, never REQUEST_MS for the whole of it. An export reads every stored document (O-13),
      // and a total limit would cut a large drawing off mid-file and fail every retry the same way.
      const idle = new AbortController();
      const stalled = (): void => idle.abort(new StorageError('storage stopped sending a file'));
      let timer = setTimeout(stalled, REQUEST_MS);
      const res = await send('GET', key, undefined, undefined, {}, idle.signal).catch((error: unknown) => {
        clearTimeout(timer);
        throw error;
      });
      if (!res.ok || res.body === null) {
        clearTimeout(timer);
        throw new StorageError(`storage answered ${String(res.status)} to a GET`);
      }
      const body = res.body as unknown as AsyncIterable<Uint8Array>;
      return (async function* chunks(): AsyncGenerator<Uint8Array> {
        try {
          for await (const chunk of body) {
            clearTimeout(timer);
            yield chunk;
            // the reader asks for the next one now: the clock is for storage, not for what the reader does with a chunk
            timer = setTimeout(stalled, REQUEST_MS);
          }
        } finally {
          clearTimeout(timer);
        }
      })();
    },

    async put(key, body, contentType) {
      const res = await send('PUT', key, body, contentType);
      await res.arrayBuffer();
      if (!res.ok) throw new StorageError(`storage answered ${String(res.status)} to a PUT`);
    },

    async putStream(key, chunks, contentType) {
      // a multipart upload: started, its parts put as they fill, then completed; abandoned on any failure, so no part
      // outlives the attempt
      const started = await send('POST', key, new Uint8Array(), contentType, { uploads: '' });
      const startedBody = await started.text();
      const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(startedBody)?.[1];
      if (!started.ok || uploadId === undefined) throw new StorageError(`storage answered ${String(started.status)} to starting an upload`);
      const hash = createHash('sha256');
      let sizeBytes = 0;
      const parts: { readonly n: number; readonly etag: string }[] = [];
      let pending: Buffer[] = [];
      let pendingBytes = 0;
      const putPart = async (): Promise<void> => {
        const body = Buffer.concat(pending);
        pending = [];
        pendingBytes = 0;
        const n = parts.length + 1;
        const res = await send('PUT', key, body, undefined, { partNumber: String(n), uploadId });
        await res.arrayBuffer();
        const etag = res.headers.get('etag');
        if (!res.ok || etag === null) throw new StorageError(`storage answered ${String(res.status)} to part ${String(n)} of an upload`);
        parts.push({ n, etag });
      };
      try {
        for await (const chunk of chunks) {
          hash.update(chunk);
          sizeBytes += chunk.length;
          pending.push(Buffer.from(chunk));
          pendingBytes += chunk.length;
          if (pendingBytes >= PART_BYTES) await putPart();
        }
        if (pendingBytes > 0 || parts.length === 0) await putPart();
        const xml = `<CompleteMultipartUpload>${parts.map((p) => `<Part><PartNumber>${String(p.n)}</PartNumber><ETag>${xmlText(p.etag)}</ETag></Part>`).join('')}</CompleteMultipartUpload>`;
        const done = await send('POST', key, Buffer.from(xml, 'utf8'), 'application/xml', { uploadId });
        const doneBody = await done.text();
        // S3 can answer a completion 200 and still report an error in the body
        if (!done.ok || doneBody.includes('<Error>')) throw new StorageError(`storage answered ${String(done.status)} to completing an upload`);
      } catch (error) {
        await send('DELETE', key, undefined, undefined, { uploadId })
          .then((r) => r.arrayBuffer())
          .catch(() => undefined);
        throw error;
      }
      return { sizeBytes, sha256: hash.digest('hex') };
    },

    async delete(key) {
      const res = await send('DELETE', key);
      await res.arrayBuffer();
      // S3 answers 204 whether or not the key existed.
      if (!res.ok) throw new StorageError(`storage answered ${String(res.status)} to a DELETE`);
    },
  };
}

/**
 * A store held in memory, for suites that run without MinIO. It records every
 * call, so a test can assert that storage was never asked. Not for a server:
 * `objectStoreFromEnv` never returns it.
 */
export function memoryObjectStore(): ObjectStore & {
  readonly objects: Map<string, { bytes: Uint8Array; contentType: string }>;
  readonly calls: string[];
} {
  const objects = new Map<string, { bytes: Uint8Array; contentType: string }>();
  const calls: string[] = [];
  return {
    objects,
    calls,
    publicOrigin: 'http://storage.test',
    presignPost({ key, contentType }) {
      calls.push(`presignPost ${key}`);
      return { url: 'http://storage.test/bucket', fields: { key, 'Content-Type': contentType }, expiresAt: new Date().toISOString() };
    },
    presignGet({ key }) {
      calls.push(`presignGet ${key}`);
      return { url: `http://storage.test/bucket/${key}?signed`, expiresAt: new Date().toISOString() };
    },
    head(key) {
      calls.push(`head ${key}`);
      const o = objects.get(key);
      return Promise.resolve(o === undefined ? null : { sizeBytes: o.bytes.length, contentType: o.contentType });
    },
    read(key) {
      calls.push(`read ${key}`);
      const o = objects.get(key);
      if (o === undefined) return Promise.reject(new StorageError(`storage answered 404 to a GET`));
      return Promise.resolve(
        (async function* () {
          yield o.bytes;
        })(),
      );
    },
    put(key, bytes, contentType) {
      calls.push(`put ${key}`);
      objects.set(key, { bytes, contentType });
      return Promise.resolve();
    },
    async putStream(key, chunks, contentType) {
      calls.push(`putStream ${key}`);
      const parts: Uint8Array[] = [];
      for await (const chunk of chunks) parts.push(Buffer.from(chunk));
      const bytes = Buffer.concat(parts);
      objects.set(key, { bytes, contentType });
      return { sizeBytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
    },
    delete(key) {
      calls.push(`delete ${key}`);
      objects.delete(key);
      return Promise.resolve();
    },
  };
}

/**
 * `attachment`, with the name ASCII-folded for the plain parameter and in full
 * for `filename*` (RFC 6266). A quote or a backslash in a name would otherwise
 * end the parameter early.
 */
export function contentDisposition(fileName: string): string {
  const plain = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${plain}"; filename*=UTF-8''${uriEncode(fileName, true)}`;
}

// ---------------------------------------------------------------- SigV4 --

export interface Signer {
  readonly region: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
}

/** A query-string-signed URL (SigV4, `UNSIGNED-PAYLOAD`, only `host` signed). */
export function presignUrl(
  signer: Signer,
  request: { method: string; url: URL; ttlSeconds: number; now: Date; query?: Readonly<Record<string, string>> },
): URL {
  const { amzDate, scope } = dates(request.now, signer.region);
  const url = new URL(request.url.toString());
  const params: Record<string, string> = {
    ...request.query,
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${signer.accessKeyId}/${scope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(request.ttlSeconds),
    'X-Amz-SignedHeaders': 'host',
  };
  const query = canonicalQuery(params);
  const canonical = [request.method, url.pathname, query, `host:${url.host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const signature = hmacHex(signingKey(signer.secretAccessKey, amzDate.slice(0, 8), signer.region), stringToSign(amzDate, scope, canonical));
  url.search = `${query}&X-Amz-Signature=${signature}`;
  return url;
}

/** The headers of a header-signed request (SigV4). */
export function signHeaders(
  signer: Signer,
  request: { method: string; url: URL; headers: Readonly<Record<string, string>>; payloadHash: string; now: Date },
): Record<string, string> {
  const { amzDate, scope } = dates(request.now, signer.region);
  const headers: Record<string, string> = {
    ...Object.fromEntries(Object.entries(request.headers).map(([k, v]) => [k.toLowerCase(), v.trim()])),
    host: request.url.host,
    'x-amz-content-sha256': request.payloadHash,
    'x-amz-date': amzDate,
  };
  const names = Object.keys(headers).sort();
  const signedHeaders = names.join(';');
  const canonical = [
    request.method,
    request.url.pathname,
    canonicalQuery(Object.fromEntries(request.url.searchParams)),
    names.map((n) => `${n}:${headers[n] ?? ''}\n`).join(''),
    signedHeaders,
    request.payloadHash,
  ].join('\n');
  const signature = hmacHex(signingKey(signer.secretAccessKey, amzDate.slice(0, 8), signer.region), stringToSign(amzDate, scope, canonical));
  const { host: _host, ...sent } = headers;
  return {
    ...sent,
    authorization: `AWS4-HMAC-SHA256 Credential=${signer.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

function dates(now: Date, region: string): { amzDate: string; scope: string } {
  const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  return { amzDate, scope: `${amzDate.slice(0, 8)}/${region}/s3/aws4_request` };
}

function stringToSign(amzDate: string, scope: string, canonical: string): string {
  return ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(Buffer.from(canonical, 'utf8'))].join('\n');
}

function signingKey(secret: string, day: string, region: string): Buffer {
  const kDate = createHmac('sha256', `AWS4${secret}`).update(day).digest();
  const kRegion = createHmac('sha256', kDate).update(region).digest();
  const kService = createHmac('sha256', kRegion).update('s3').digest();
  return createHmac('sha256', kService).update('aws4_request').digest();
}

function hmacHex(key: Buffer, data: string): string {
  return createHmac('sha256', key).update(data, 'utf8').digest('hex');
}

function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function canonicalQuery(params: Readonly<Record<string, string>>): string {
  return Object.entries(params)
    .map(([k, v]) => [uriEncode(k, true), uriEncode(v, true)] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
}

/** SigV4's URI encoding: every byte but the unreserved set, and `/` too unless it separates a path. */
function uriEncode(value: string, encodeSlash: boolean): string {
  let out = '';
  for (const byte of Buffer.from(value, 'utf8')) {
    const ch = String.fromCharCode(byte);
    if (/[A-Za-z0-9\-._~]/.test(ch) || (ch === '/' && !encodeSlash)) out += ch;
    else out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}
