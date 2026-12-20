import { createHmac, timingSafeEqual } from 'node:crypto';

const TTL_MS = 7 * 24 * 60 * 60 * 1000;

function secret(): string {
  const s = process.env['AUTH_SECRET'] ?? process.env['SERVICE_TOKEN'];
  if (!s) {
    throw new Error('AUTH_SECRET or SERVICE_TOKEN must be configured for vendor onboarding tokens.');
  }
  return s;
}

export function signVendorOnboardingToken(tenantId: string): string {
  const payload = Buffer.from(JSON.stringify({ tenantId, exp: Date.now() + TTL_MS }), 'utf8').toString('base64url');
  const sig = createHmac('sha256', secret()).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifyVendorOnboardingToken(token: string): { tenantId: string; exp: number } | null {
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const expected = createHmac('sha256', secret()).update(parts[0]).digest('base64url');
  const a = Buffer.from(parts[1]);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')) as { tenantId?: unknown; exp?: unknown };
    if (typeof data.tenantId !== 'string' || typeof data.exp !== 'number' || data.exp < Date.now()) return null;
    return { tenantId: data.tenantId, exp: data.exp };
  } catch {
    return null;
  }
}
