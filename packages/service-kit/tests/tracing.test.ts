import { describe, expect, it } from 'vitest';
import { tracingFromEnv, tracingInMemory, identify, recordFailure } from '../src/tracing.js';

describe('tracing from the environment', () => {
  it('is off unless OTEL_EXPORTER_OTLP_ENDPOINT is set: spans are made and dropped', async () => {
    const off = tracingFromEnv('svc', {});
    const span = off.tracer.startSpan('x');
    expect(span.isRecording()).toBe(false);
    span.end();
    await off.shutdown();
  });

  it('records when an endpoint is set, and shuts down without having sent anything yet', async () => {
    const on = tracingFromEnv('svc', { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:9/' });
    const span = on.tracer.startSpan('x');
    expect(span.isRecording()).toBe(true);
    await on.shutdown();
  });
});

describe('what a span carries', () => {
  it('ids for who asked, and an error by its message only', () => {
    const t = tracingInMemory('svc');
    const span = t.tracer.startSpan('job');
    identify(span, { tenantId: 't', principalId: 'p', requestId: 'r' });
    const error = new Error('it broke');
    recordFailure(span, error);
    span.end();
    const [done] = t.finished();
    expect(done?.attributes).toEqual({ 'cog.tenant_id': 't', 'cog.principal_id': 'p', 'cog.request_id': 'r' });
    expect(done?.status).toEqual({ code: 2, message: 'it broke' });
    // no stack: a stack can quote a value
    expect(JSON.stringify(done?.events)).not.toContain('at ');
  });
});
