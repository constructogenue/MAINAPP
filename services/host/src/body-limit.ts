import type { Context, MiddlewareHandler } from 'hono';
import { HTTP_STATUS } from '@cog/contracts';
import { SAFE_MESSAGES, requestIdFor } from '@cog/service-kit';

/** The most of a request's body this API will parse. */
export const MAX_BODY_BYTES = 1024 * 1024;
/** How much of a refused body is read and dropped before the refusal is sent. Past it the read stops, and so does the socket. */
export const DRAIN_BYTES = 32 * 1024 * 1024;
/** How long a refused body is waited for. A caller that declares a size and then stops sending gets its refusal after this. */
export const DRAIN_MS = 5_000;

/**
 * No body past `MAX_BODY_BYTES` reaches a parser (RPT-C-20).
 *
 * hono's `bodyLimit` (4.13.14), changed in three ways. A refused body is read and dropped, up to `DRAIN_BYTES` and for at
 * most `DRAIN_MS`, before the refusal is sent: answered at once, the server closes a socket the caller is still writing to,
 * the caller's side resets, and the 413 never arrives (T-SEC-288, 289 met "other side closed"). hono answers with its reader
 * still held, so a chunked body could not be drained after it. The refusal is the API's own (`PAYLOAD_TOO_LARGE`, its
 * safe words), with a request id. And a declared length that is not a number is not trusted: the body is counted instead.
 *
 * A declared length within the limit is taken at its word: Node's parser reads exactly that many bytes. A body with none is
 * counted as it arrives and handed on whole. Reading bytes to drop them costs little; what stalled the API for every tenant
 * was parsing ten million digits of one money string, which `paiseInput` now refuses.
 */
export function limitBody(): MiddlewareHandler {
  return async (c, next) => {
    const raw = c.req.raw;
    if (raw.body === null) return next();
    const header = raw.headers.get('content-length') ?? '';
    const declared = /^[0-9]{1,15}$/.test(header) ? Number(header) : Number.NaN;
    if (Number.isFinite(declared) && !raw.headers.has('transfer-encoding')) {
      return declared > MAX_BODY_BYTES ? tooLarge(c, raw.body.getReader()) : next();
    }
    const reader = raw.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) return tooLarge(c, reader);
      chunks.push(value);
    }
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });
    c.req.raw = new Request(raw, { body, duplex: 'half' } as RequestInit);
    return next();
  };
}

/** The refusal, after what is left of the body. Answered before any tenant is resolved, so it names its own request id. */
async function tooLarge(c: Context, reader: ReadableStreamDefaultReader<Uint8Array>): Promise<Response> {
  await drain(reader);
  return c.json(
    { code: 'PAYLOAD_TOO_LARGE' as const, message: SAFE_MESSAGES.PAYLOAD_TOO_LARGE, requestId: requestIdFor(c) },
    HTTP_STATUS.PAYLOAD_TOO_LARGE as 413,
  );
}

async function drain(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  const deadline = Date.now() + DRAIN_MS;
  let seen = 0;
  try {
    for (;;) {
      const left = deadline - Date.now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<'late'>((resolve) => {
        timer = setTimeout(() => resolve('late'), Math.max(left, 0));
      });
      const next = await Promise.race([reader.read(), late]);
      clearTimeout(timer);
      if (next === 'late') {
        await reader.cancel().catch(() => undefined);
        return;
      }
      if (next.done) return;
      seen += next.value.byteLength;
      if (seen > DRAIN_BYTES) {
        await reader.cancel().catch(() => undefined);
        return;
      }
    }
  } catch {
    // the caller went: nothing is left to answer
  }
}
