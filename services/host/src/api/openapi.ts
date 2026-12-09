import { z } from 'zod';
import { API_ROUTES, type HttpMethod } from '@cog/contracts';

/**
 * THE API'S PUBLISHED SPECIFICATION (RPT-E-7).
 *
 * Built from `API_ROUTES`, never written by hand: the contracts are what the services mount and the client calls, so a
 * document derived from them cannot drift from either. Every route becomes a path item: `:param` segments are written
 * `{param}` and declared as path parameters, the request schema is the JSON body, the response schema is the answer, and
 * `summary` is the route's own.
 *
 * Status: a descriptor carries no status code. A route that answers `noContent` (the contracts' `z.null()`) is documented
 * as 204. Any other answers a body: 200, and for a POST 200 or 201, both with the same body, since a POST that creates
 * answers 201 and one that acts answers 200, and the descriptor does not say which. Claiming one would be wrong for some.
 *
 * A schema JSON Schema cannot hold (a transform, `z.unknown()` in output position) becomes `{}`, never an error, so one
 * route cannot make the whole document fail (`unrepresentable: 'any'`).
 */

interface RouteLike {
  readonly method: HttpMethod;
  readonly path: string;
  readonly request: z.ZodTypeAny | undefined;
  readonly response: z.ZodTypeAny;
  readonly summary: string;
  readonly idempotent?: boolean;
}

export type OpenApiDocument = Record<string, unknown>;

function schemaOf(schema: z.ZodTypeAny, io: 'input' | 'output'): Record<string, unknown> {
  const json = z.toJSONSchema(schema, { target: 'draft-2020-12', io, unrepresentable: 'any' }) as Record<string, unknown>;
  // OpenAPI 3.1 embeds the schema; its own `$schema` keyword belongs to the dialect, not to each use
  delete json['$schema'];
  return json;
}

export function buildOpenApi(routes: Readonly<Record<string, RouteLike>> = API_ROUTES as unknown as Record<string, RouteLike>): OpenApiDocument {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const [name, route] of Object.entries(routes)) {
    const params = [...route.path.matchAll(/:([A-Za-z0-9_]+)/g)].map((m) => m[1] as string);
    const emptyAnswer = route.response instanceof z.ZodNull;
    const operation: Record<string, unknown> = {
      operationId: name,
      summary: route.summary,
      parameters: [
        ...params.map((p) => ({ name: p, in: 'path', required: true, schema: { type: 'string' } })),
        // optional, as the server takes it (`idempotency.ts`): sent, a repeat of the request answers as the first did
        ...(route.idempotent === true
          ? [{ name: 'Idempotency-Key', in: 'header', required: false, description: 'A key for this request: a repeat with the same key answers as the first did.', schema: { type: 'string' } }]
          : []),
      ],
      ...(route.request === undefined
        ? {}
        : { requestBody: { required: true, content: { 'application/json': { schema: schemaOf(route.request, 'input') } } } }),
      responses: emptyAnswer
        ? { '204': { description: 'Done; no body.' } }
        : (() => {
            const answer = { description: route.summary, content: { 'application/json': { schema: schemaOf(route.response, 'output') } } };
            return route.method === 'POST' ? { '200': answer, '201': answer } : { '200': answer };
          })(),
    };
    const key = route.path.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
    (paths[key] ??= {})[route.method.toLowerCase()] = operation;
  }
  return {
    openapi: '3.1.0',
    info: { title: 'Construct-O-Genie API', version: '1.0.0' },
    paths,
  };
}

let cached: OpenApiDocument | undefined;
let cachedText: string | undefined;

/** The document, built at the first request and kept: the contracts do not change while the process runs. */
export function openApiDocument(): OpenApiDocument {
  cached ??= buildOpenApi();
  return cached;
}

/** The document as served, written once: every request after the first sends the same bytes. */
export function openApiText(): string {
  cachedText ??= JSON.stringify(openApiDocument());
  return cachedText;
}
