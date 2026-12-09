import { describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import { API_ROUTES } from '@cog/contracts';
import { createApp } from '../src/app.js';
import { buildOpenApi, openApiDocument } from '../src/api/openapi.js';

/** RPT-E-7: the API publishes its specification, built from the route table. */

type Op = { parameters: Array<{ name: string; in: string; required: boolean }>; requestBody?: { content: Record<string, { schema: { type?: string; properties?: Record<string, unknown> } }> }; responses: Record<string, { content?: Record<string, { schema: { properties?: Record<string, unknown> } }> }> };

describe('the published specification', () => {
  const doc = buildOpenApi() as { openapi: string; paths: Record<string, Record<string, Op>> };

  it('is an OpenAPI 3 document with one path item per distinct contract path', () => {
    expect(doc.openapi).toMatch(/^3\./);
    const distinct = new Set(Object.values(API_ROUTES).map((r) => r.path.replace(/:([A-Za-z0-9_]+)/g, '{$1}')));
    expect(Object.keys(doc.paths).length).toBe(distinct.size);
    expect(distinct.size).toBeGreaterThan(100);
    const operations = Object.values(doc.paths).reduce((n, item) => n + Object.keys(item).length, 0);
    expect(operations).toBe(Object.keys(API_ROUTES).length);
  });

  it('declares a path parameter, a request body and a response for a known route', () => {
    const op = doc.paths['/api/v1/projects/{projectId}/boq']?.['post'];
    expect(op).toBeDefined();
    expect(op?.parameters).toContainEqual(expect.objectContaining({ name: 'projectId', in: 'path', required: true }));
    const body = op?.requestBody?.content['application/json']?.schema;
    expect(body?.type).toBe('object');
    // the contract's own field, named: a schema present but empty would pass a check for "defined"
    expect(Object.keys(body?.properties ?? {})).toEqual(['lines']);
    const answer = op?.responses['200']?.content?.['application/json']?.schema as { properties?: Record<string, unknown> } | undefined;
    expect(Object.keys(answer?.properties ?? {}).sort()).toEqual(['items', 'projectId']);
    // a route with no body declares none
    expect(doc.paths['/api/v1/projects']?.['get']?.requestBody).toBeUndefined();
  });

  it('declares the idempotency key as optional, as the server takes it', () => {
    const op = doc.paths['/api/v1/purchase-orders']?.['post'];
    expect(op?.parameters).toContainEqual(expect.objectContaining({ name: 'Idempotency-Key', in: 'header', required: false }));
  });

  it('serves the same document, with no credential, at both paths', async () => {
    const pool = { query: vi.fn(async () => ({ rows: [] })), connect: vi.fn() } as unknown as pg.Pool;
    const app = createApp({ pool, resolver: { resolve: vi.fn(async () => null) } });
    for (const path of ['/openapi.json', '/api/v1/openapi.json']) {
      const res = await app.request(path);
      expect(res.status, path).toBe(200);
      expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
      // the bytes written once from the document, the same at both paths
      expect(await res.text()).toBe(JSON.stringify(openApiDocument()));
    }
    expect(openApiDocument()).toBe(openApiDocument());
    expect((pool.connect as unknown as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(0);
  });
});
