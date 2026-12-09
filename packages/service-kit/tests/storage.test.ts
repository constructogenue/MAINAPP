import { afterEach, describe, expect, it, vi } from 'vitest';
import { contentDisposition, objectStoreFromEnv, presignUrl, s3ObjectStore, storageConfigFromEnv, StorageNotConfigured } from '../src/storage.js';

// AWS's own worked example for a query-signed GET ("Authenticating Requests:
// Using Query Parameters", Signature Version 4): examplebucket, test.txt,
// 24 hours, 2013-05-24, us-east-1, the documentation's example key pair.
const AWS_EXAMPLE = {
  region: 'us-east-1',
  accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
};

describe('SigV4 query signing', () => {
  it('reproduces the signature in AWS’s worked example', () => {
    const url = presignUrl(AWS_EXAMPLE, {
      method: 'GET',
      url: new URL('https://examplebucket.s3.amazonaws.com/test.txt'),
      ttlSeconds: 86400,
      now: new Date('2013-05-24T00:00:00Z'),
    });
    expect(url.searchParams.get('X-Amz-Signature')).toBe('aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404');
    expect(url.searchParams.get('X-Amz-Credential')).toBe('AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request');
  });
});

describe('the store’s settings', () => {
  it('names every missing setting and never falls back', () => {
    const read = storageConfigFromEnv({ S3_ENDPOINT: 'http://minio:9000', S3_BUCKET: 'b' });
    expect(read).toEqual({ ok: false, missing: ['S3_PUBLIC_ENDPOINT', 'S3_REGION', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'] });
  });

  it('refuses every operation, by name, when a setting is missing', async () => {
    const store = objectStoreFromEnv({ S3_ENDPOINT: 'http://minio:9000' });
    expect(() => store.presignPost({ key: 'k', contentType: 'application/pdf', maxBytes: 1, ttlSeconds: 60 })).toThrow(StorageNotConfigured);
    expect(() => store.presignPost({ key: 'k', contentType: 'application/pdf', maxBytes: 1, ttlSeconds: 60 })).toThrow(/S3_PUBLIC_ENDPOINT, S3_BUCKET/);
    await expect(async () => store.head('k')).rejects.toThrow(StorageNotConfigured);
  });
});

describe('what a browser is handed', () => {
  const store = s3ObjectStore({
    endpoint: 'http://minio:9000',
    publicEndpoint: 'http://localhost:9000',
    bucket: 'cog-local',
    region: 'ap-south-1',
    accessKeyId: 'AK',
    secretAccessKey: 'SK',
  });

  it('an upload form pins the key, the type and the size range, and posts to the public origin', () => {
    const post = store.presignPost({ key: 'tenants/t/documents/d', contentType: 'application/pdf', maxBytes: 1234, ttlSeconds: 300 });
    expect(post.url).toBe('http://localhost:9000/cog-local');
    expect(post.fields['key']).toBe('tenants/t/documents/d');
    const policy = JSON.parse(Buffer.from(post.fields['policy'] ?? '', 'base64').toString('utf8')) as { conditions: unknown[] };
    expect(policy.conditions).toContainEqual(['eq', '$key', 'tenants/t/documents/d']);
    expect(policy.conditions).toContainEqual(['eq', '$Content-Type', 'application/pdf']);
    expect(policy.conditions).toContainEqual(['content-length-range', 1, 1234]);
  });

  it('a download link is signed for the public host and makes the browser save the file', () => {
    const { url } = store.presignGet({ key: 'tenants/t/documents/d', ttlSeconds: 120, fileName: 'Bill "A".pdf', contentType: 'application/pdf' });
    const parsed = new URL(url);
    expect(parsed.host).toBe('localhost:9000');
    expect(parsed.searchParams.get('X-Amz-Expires')).toBe('120');
    expect(parsed.searchParams.get('response-content-disposition')).toBe(contentDisposition('Bill "A".pdf'));
    expect(contentDisposition('Bill "A".pdf')).toBe(`attachment; filename="Bill _A_.pdf"; filename*=UTF-8''Bill%20%22A%22.pdf`);
  });
});

describe('bytes stored as they arrive (O-13)', () => {
  const config = {
    endpoint: 'http://minio:9000',
    publicEndpoint: 'http://localhost:9000',
    bucket: 'cog-local',
    region: 'ap-south-1',
    accessKeyId: 'AK',
    secretAccessKey: 'SK',
  };

  /** A storage that answers a multipart upload, and remembers each request; `failPart` refuses that part. */
  function multipart(failPart?: number): { fetchImpl: typeof fetch; asked: Array<{ method: string; query: string; bytes: number }> } {
    const asked: Array<{ method: string; query: string; bytes: number }> = [];
    const fetchImpl = (async (input: URL | string, init?: RequestInit) => {
      const url = new URL(String(input));
      const body = init?.body;
      asked.push({ method: init?.method ?? 'GET', query: url.search, bytes: body instanceof Uint8Array ? body.length : 0 });
      if (url.searchParams.has('uploads')) return new Response('<InitiateMultipartUploadResult><UploadId>up-1</UploadId></InitiateMultipartUploadResult>');
      const part = url.searchParams.get('partNumber');
      if (part !== null) {
        if (Number(part) === failPart) return new Response('<Error/>', { status: 500 });
        return new Response('', { headers: { etag: `"etag-${part}"` } });
      }
      return new Response(init?.method === 'DELETE' ? '' : '<CompleteMultipartUploadResult/>', { status: init?.method === 'DELETE' ? 204 : 200 });
    }) as typeof fetch;
    return { fetchImpl, asked };
  }

  async function* chunks(total: number, size: number): AsyncGenerator<Uint8Array> {
    for (let at = 0; at < total; at += size) yield new Uint8Array(Math.min(size, total - at)).fill(7);
  }

  it('puts parts of 16 MiB as they fill, the last smaller, then completes the upload with every part', async () => {
    const { fetchImpl, asked } = multipart();
    const stored = await s3ObjectStore(config, fetchImpl).putStream('tenants/t/exports/e.zip', chunks(40 * 1024 * 1024, 1024 * 1024), 'application/zip');
    expect(stored.sizeBytes).toBe(40 * 1024 * 1024);
    const parts = asked.filter((a) => a.query.includes('partNumber'));
    expect(parts.map((p) => p.bytes)).toEqual([16 * 1024 * 1024, 16 * 1024 * 1024, 8 * 1024 * 1024]);
    expect(asked[0]?.query).toBe('?uploads=');
    expect(asked.at(-1)).toMatchObject({ method: 'POST', query: '?uploadId=up-1' });
  });

  it('abandons the upload when a part is refused, so no part outlives the attempt', async () => {
    const { fetchImpl, asked } = multipart(2);
    await expect(
      s3ObjectStore(config, fetchImpl).putStream('tenants/t/exports/e.zip', chunks(40 * 1024 * 1024, 1024 * 1024), 'application/zip'),
    ).rejects.toThrow(/part 2/);
    expect(asked.at(-1)).toMatchObject({ method: 'DELETE', query: '?uploadId=up-1' });
  });
});

describe('a stored file read for as long as it keeps coming (O-13)', () => {
  const config = {
    endpoint: 'http://minio:9000',
    publicEndpoint: 'http://localhost:9000',
    bucket: 'cog-local',
    region: 'ap-south-1',
    accessKeyId: 'AK',
    secretAccessKey: 'SK',
  };
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Storage that sends `count` chunks, one every `everyMs`, and honours the request's signal as a real one does. */
  function trickle(count: number, everyMs: number): typeof fetch {
    return (async (_input: URL | string, init?: RequestInit) => {
      const signal = init?.signal ?? undefined;
      let sent = 0;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          signal?.addEventListener('abort', () => controller.error(signal.reason));
        },
        pull(controller) {
          return new Promise<void>((resolve) => {
            if (sent >= count) {
              controller.close();
              resolve();
              return;
            }
            setTimeout(() => {
              sent += 1;
              controller.enqueue(new Uint8Array(1024).fill(sent));
              resolve();
            }, everyMs);
          });
        },
      });
      return new Response(body);
    }) as typeof fetch;
  }

  it('reads a file that takes longer than a minute, as long as no chunk takes that long', async () => {
    vi.useFakeTimers();
    const chunks = await s3ObjectStore(config, trickle(3, 50_000)).read('tenants/t/documents/d');
    const reading = (async () => {
      let bytes = 0;
      for await (const chunk of chunks) bytes += chunk.length;
      return bytes;
    })();
    await vi.advanceTimersByTimeAsync(160_000);
    expect(await reading).toBe(3 * 1024);
  });

  it('gives up on a file that stops coming for a minute', async () => {
    vi.useFakeTimers();
    const chunks = await s3ObjectStore(config, trickle(3, 70_000)).read('tenants/t/documents/d');
    const reading = (async () => {
      for await (const _chunk of chunks) void _chunk;
    })();
    const failed = expect(reading).rejects.toThrow('storage stopped sending a file');
    await vi.advanceTimersByTimeAsync(61_000);
    await failed;
  });
});
