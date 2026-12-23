import { NextRequest, NextResponse } from 'next/server';
import { apiBaseUrl, thisBrowser } from '../../../../lib/api';
import { currentCredential } from '../../../../lib/session';

async function proxy(
  req: NextRequest,
  context: { params: Promise<{ path: string[] }> },
): Promise<NextResponse> {
  const { path } = await context.params;
  const credential = await currentCredential();
  if (!credential) {
    return NextResponse.json({ error: 'UNAUTHENTICATED' }, { status: 401 });
  }

  if (
    path.length === 0 ||
    path.some((seg) => seg === '' || seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\'))
  ) {
    return NextResponse.json({ error: 'INVALID_PATH' }, { status: 400 });
  }

  // Strictly scope this proxy to HRMS, self-notifications, and identity invites.
  const first = path[0] ?? '';
  if (!['hrms', 'notifications', 'identity'].includes(first)) {
    return NextResponse.json({ error: 'FORBIDDEN' }, { status: 403 });
  }

  const targetUrl = `${apiBaseUrl()}/api/v1/${path.join('/')}${req.nextUrl.search}`;
  const browser = await thisBrowser();
  const headers: Record<string, string> = {
    ...browser,
    authorization: `Bearer ${credential}`,
  };
  const contentType = req.headers.get('content-type');
  if (contentType) headers['content-type'] = contentType;

  const init: RequestInit = {
    method: req.method,
    headers,
    cache: 'no-store',
  };
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    init.body = await req.text();
  }

  const res = await fetch(targetUrl, init);
  const resType = res.headers.get('content-type') || 'application/json';
  const text = await res.text();
  const outHeaders: Record<string, string> = { 'content-type': resType };
  const disp = res.headers.get('content-disposition');
  if (disp) outHeaders['content-disposition'] = disp;

  return new NextResponse(text, { status: res.status, headers: outHeaders });
}

export const GET = proxy;
export const POST = proxy;
export const PATCH = proxy;
export const PUT = proxy;
export const DELETE = proxy;
