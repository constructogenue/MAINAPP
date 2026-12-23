import { headers } from 'next/headers';
import { createClient, type ApiClient } from '@cog/contracts';
import { browserHeaders } from '@cog/design-system/sign-in';
import { currentCredential } from './session';

export function apiBaseUrl(): string {
  return process.env['API_URL'] ?? process.env['NEXT_PUBLIC_API_URL'] ?? 'http://localhost:4000';
}

export interface ApiOptions {
  readonly credential?: string | null;
  readonly fetch?: (input: string, init?: RequestInit) => Promise<Response>;
  readonly baseUrl?: string;
  readonly browser?: Readonly<Record<string, string>>;
}

export { browserHeaders };

export function api(options: ApiOptions = {}): ApiClient {
  const headersMap: Record<string, string> = { ...options.browser };
  const credential = options.credential;
  if (credential !== null && credential !== undefined && credential.length > 0) {
    headersMap['authorization'] = `Bearer ${credential}`;
  }
  return createClient({
    baseUrl: options.baseUrl ?? apiBaseUrl(),
    headers: headersMap,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
}

export async function apiAsCaller(): Promise<ApiClient> {
  return api({ credential: await currentCredential(), browser: await thisBrowser() });
}

export async function thisBrowser(): Promise<Record<string, string>> {
  const incoming = await headers();
  return browserHeaders(incoming.get('x-forwarded-for'), process.env['WEB_SERVER_KEY']);
}
