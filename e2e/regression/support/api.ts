import { API } from './env';

/**
 * The API, called as a principal, with nothing between the test and the wire.
 *
 * Deliberately not `@cog/contracts`' typed client: that client validates a
 * request body before sending it (`client.ts:152`), and half of what this suite
 * sends is a body the contract should refuse — the test is whether the SERVER
 * refuses it. Local auth takes the principal's email as the bearer token.
 */

export interface ApiResponse<T = unknown> {
  readonly status: number;
  readonly body: T;
  readonly text: string;
  readonly headers: Headers;
}

export interface RequestOptions {
  readonly headers?: Record<string, string>;
  /** Sent as `Idempotency-Key`. */
  readonly idempotencyKey?: string;
  /** A raw body, sent as given (for malformed JSON and size tests). */
  readonly raw?: string;
}

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export async function request<T = unknown>(
  credential: string | null,
  method: Method,
  path: string,
  body?: unknown,
  options: RequestOptions = {},
): Promise<ApiResponse<T>> {
  const headers: Record<string, string> = { ...options.headers };
  if (credential !== null) headers['authorization'] = `Bearer ${credential}`;
  if (options.idempotencyKey !== undefined) headers['idempotency-key'] = options.idempotencyKey;
  let payload: string | undefined;
  if (options.raw !== undefined) payload = options.raw;
  else if (body !== undefined) payload = JSON.stringify(body);
  if (payload !== undefined) headers['content-type'] ??= 'application/json';
  const url = path.startsWith('http') ? path : `${API}${path}`;
  const response = await fetch(url, { method, headers, ...(payload === undefined ? {} : { body: payload }) });
  const text = await response.text();
  let parsed: unknown = text;
  try {
    parsed = text.length === 0 ? null : JSON.parse(text);
  } catch {
    // not JSON; the text is the body
  }
  return { status: response.status, body: parsed as T, text, headers: response.headers };
}

/** The API as one principal. */
export function api(credential: string | null) {
  return {
    credential,
    get: <T = unknown>(path: string, o?: RequestOptions) => request<T>(credential, 'GET', path, undefined, o),
    post: <T = unknown>(path: string, body?: unknown, o?: RequestOptions) => request<T>(credential, 'POST', path, body, o),
    put: <T = unknown>(path: string, body?: unknown, o?: RequestOptions) => request<T>(credential, 'PUT', path, body, o),
    patch: <T = unknown>(path: string, body?: unknown, o?: RequestOptions) => request<T>(credential, 'PATCH', path, body, o),
    del: <T = unknown>(path: string, o?: RequestOptions) => request<T>(credential, 'DELETE', path, undefined, o),
  };
}

export type Api = ReturnType<typeof api>;

/**
 * A setting saved over the version read just before it, read and saved again when another worker saved the same tenant's
 * setting in between: a fixture wants the value set, and since CF-RG-07 a save over a newer version is a 409 rather than
 * a silent overwrite. Gives up after five, answering the last. Only where a second writer exists (every worker builds
 * nfr's `worldOf` and client-portal's `ensureInvoicing` on its module's pooled tenant): on a tenant with one writer, a 409
 * is a fault, and a plain save shows it.
 */
export async function saveOverRead<T>(
  read: () => Promise<number>,
  save: (version: number) => Promise<ApiResponse<T>>,
): Promise<ApiResponse<T>> {
  let last = await save(await read());
  for (let attempt = 1; attempt < 5 && last.status === 409; attempt += 1) last = await save(await read());
  return last;
}

/** Fail with the response in the message when a setup call does not return what it must. */
export function expectStatus<T>(response: ApiResponse<T>, expected: number | readonly number[], what: string): T {
  const ok = typeof expected === 'number' ? response.status === expected : expected.includes(response.status);
  if (!ok) {
    throw new Error(`${what}: expected ${String(expected)}, got ${String(response.status)} — ${response.text.slice(0, 400)}`);
  }
  return response.body;
}

/** What an order needs before it can be billed: the vendor's own answer to it (CF-PTL-03). */
export async function acceptOrder(credential: string, orderId: string): Promise<void> {
  expectStatus(await api(credential).post(`/api/v1/portal/vendor/orders/${orderId}/acceptance`, { decision: 'accepted' }), 201, 'the vendor accepts the order');
}
