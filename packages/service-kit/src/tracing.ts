import { SpanKind, SpanStatusCode, trace, type Span, type Tracer } from '@opentelemetry/api';
import { BasicTracerProvider, BatchSpanProcessor, InMemorySpanExporter, SimpleSpanProcessor, type SpanExporter } from '@opentelemetry/sdk-trace-base';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';

/**
 * Tracing, through OpenTelemetry (later-list item 9).
 *
 * **Off unless `OTEL_EXPORTER_OTLP_ENDPOINT` is set.** Then spans go, in
 * batches, to `<endpoint>/v1/traces` over OTLP/HTTP; no vendor is chosen here,
 * and any collector that speaks OTLP takes them. Unset, the tracer is
 * OpenTelemetry's own no-op: spans are created and dropped, and nothing is
 * sent anywhere.
 *
 * **What a span may carry, and what it may not.** The tenant, the principal
 * and the request, as ids; the route's pattern, the method and the status. Not
 * a path with its values in it, not a body, not an email, not an amount: a
 * trace store is a copy of production that nobody thinks of as one.
 */

export interface Tracing {
  readonly tracer: Tracer;
  /** Sends what is buffered, then stops. Call on the way out of the process. */
  shutdown(): Promise<void>;
}

export function tracingFromEnv(serviceName: string, env: NodeJS.ProcessEnv): Tracing {
  const endpoint = (env['OTEL_EXPORTER_OTLP_ENDPOINT'] ?? '').trim().replace(/\/+$/, '');
  if (endpoint === '') return { tracer: trace.getTracer(serviceName), shutdown: () => Promise.resolve() };
  return tracingWith(serviceName, new BatchSpanProcessor(new OTLPTraceExporter({ url: `${endpoint}/v1/traces` })));
}

/** The tracer OpenTelemetry gives when nothing was set up: its no-op. */
export function defaultTracer(name: string): Tracer {
  return trace.getTracer(name);
}

/** Tracing into a given exporter, span by span: what a test reads spans from. */
export function tracingInto(serviceName: string, exporter: SpanExporter): Tracing {
  return tracingWith(serviceName, new SimpleSpanProcessor(exporter));
}

function tracingWith(serviceName: string, processor: BatchSpanProcessor | SimpleSpanProcessor): Tracing {
  const provider = new BasicTracerProvider({
    resource: resourceFromAttributes({ 'service.name': serviceName }),
    spanProcessors: [processor],
  });
  return { tracer: provider.getTracer(serviceName), shutdown: () => provider.shutdown() };
}

/** A finished span, as a test reads it. */
export interface FinishedSpan {
  readonly name: string;
  readonly traceId: string;
  readonly kind: number;
  readonly status: { readonly code: number; readonly message?: string | undefined };
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly events: ReadonlyArray<{ readonly name: string; readonly attributes: Readonly<Record<string, unknown>> }>;
}

/** Tracing kept in memory, for a test to read what was traced. */
export function tracingInMemory(serviceName: string): Tracing & { finished(): FinishedSpan[] } {
  const exporter = new InMemorySpanExporter();
  const tracing = tracingInto(serviceName, exporter);
  return {
    ...tracing,
    finished: () =>
      exporter.getFinishedSpans().map((s) => ({
        name: s.name,
        traceId: s.spanContext().traceId,
        kind: s.kind,
        status: s.status,
        attributes: { ...s.attributes },
        events: s.events.map((e) => ({ name: e.name, attributes: { ...(e.attributes ?? {}) } })),
      })),
  };
}

/** The ids a span carries about who asked. Never a name, an email or an amount. */
export interface SpanIdentity {
  readonly tenantId?: string;
  readonly principalId?: string;
  readonly requestId?: string;
}

export function identify(span: Span, who: SpanIdentity): void {
  if (who.tenantId !== undefined) span.setAttribute('cog.tenant_id', who.tenantId);
  if (who.principalId !== undefined) span.setAttribute('cog.principal_id', who.principalId);
  if (who.requestId !== undefined) span.setAttribute('cog.request_id', who.requestId);
}

/** An error, recorded on the span once. Its message only: a stack can quote a value. */
export function recordFailure(span: Span, error: unknown): void {
  const message = error instanceof Error ? error.message : 'non-error thrown';
  span.recordException({ name: error instanceof Error ? error.name : 'Error', message });
  span.setStatus({ code: SpanStatusCode.ERROR, message });
}

export { SpanKind, SpanStatusCode, type Span, type Tracer };
