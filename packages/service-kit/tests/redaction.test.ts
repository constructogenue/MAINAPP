// Personal data out of the logs (RPT-E-5): a pg error whose `detail` names a PAN or a GSTIN is logged without them, and
// a sensitive field is censored however deep it sits in a line.

import { Writable } from 'node:stream';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { createLogger, toErrorResponse } from '../src/index.js';
import { redactPgDetail, redactPgMessage } from '../src/pg-redaction.js';

const PAN = 'ABCPK1234F';
const GSTIN = '27ABCPK1234F1Z5';
const ACCOUNT = '000123456789';

function capture() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      lines.push(String(chunk));
      cb();
    },
  });
  return { stream, raw: () => lines.join(''), parsed: () => lines.map((l) => JSON.parse(l) as Record<string, unknown>) };
}

/** A pg unique violation as node-postgres raises it: the values in `detail`, on the error itself. */
function uniqueViolation(): Error {
  return Object.assign(new Error('duplicate key value violates unique constraint "vendors_tenant_id_gstin_key"'), {
    code: '23505',
    detail: `Key (tenant_id, gstin)=(11111111-1111-4111-8111-111111111111, ${GSTIN}) already exists.`,
    constraint: 'vendors_tenant_id_gstin_key',
  });
}

describe('personal data out of the logs (RPT-E-5)', () => {
  it("logs a pg error's detail with its columns and without its values, on the error and beside it", () => {
    const sink = capture();
    const log = createLogger({ destination: sink.stream, level: 'info' });
    const answer = toErrorResponse(uniqueViolation(), 'req-1', log);
    expect(answer.status).toBe(409);
    expect(sink.raw()).not.toContain(GSTIN);
    const [line] = sink.parsed();
    expect(line?.['pgDetail']).toBe('Key (tenant_id, gstin)=([redacted]) already exists.');
    expect(line?.['pgConstraint']).toBe('vendors_tenant_id_gstin_key');
    // on the error too: its columns, none of its values
    expect((line?.['err'] as Record<string, unknown>)['detail']).toBe('Key (tenant_id, gstin)=([redacted]) already exists.');
    // and the answer carries none of it
    expect(JSON.stringify(answer.body)).not.toContain(GSTIN);
  });

  it('censors a sensitive field at any depth: an audit diff, a vendor in a payment advice', () => {
    const sink = capture();
    const log = createLogger({ destination: sink.stream, level: 'info' });
    log.info(
      {
        diff: { before: { vendor: { name: 'Brightline', pan: PAN, GSTIN, bankAccount: ACCOUNT, ifsc: 'HDFC0001234' } } },
        advice: [{ payee: { account_no: ACCOUNT, Token: 'cog_ck_secret' } }],
      },
      'a write',
    );
    const raw = sink.raw();
    for (const value of [PAN, GSTIN, ACCOUNT, 'HDFC0001234', 'cog_ck_secret']) expect(raw, value).not.toContain(value);
    const [line] = sink.parsed();
    expect(line?.['diff']).toEqual({ before: { vendor: { name: 'Brightline', pan: '[redacted]', GSTIN: '[redacted]', bankAccount: '[redacted]', ifsc: '[redacted]' } } });
    expect(line?.['advice']).toEqual([{ payee: { account_no: '[redacted]', Token: '[redacted]' } }]);
  });

  it("censors the audit trail's names, in snake and camel case, and leaves a word that merely ends the same", () => {
    const sink = capture();
    const log = createLogger({ destination: sink.stream, level: 'info' });
    log.info(
      { line: { payee_pan: PAN, payeePan: PAN, bank_ifsc: 'HDFC0001234', deductorTan: 'PNEA12345B', cin: 'U45200MH2020PTC000001', clientSecret: 's', span: 'kept', distance: 'kept' } },
      'a line',
    );
    expect(sink.parsed()[0]?.['line']).toEqual({
      payee_pan: '[redacted]',
      payeePan: '[redacted]',
      bank_ifsc: '[redacted]',
      deductorTan: '[redacted]',
      cin: '[redacted]',
      clientSecret: '[redacted]',
      span: 'kept',
      distance: 'kept',
    });
  });

  it("logs a data exception's message without the value Postgres quotes in it", () => {
    const sink = capture();
    const log = createLogger({ destination: sink.stream, level: 'info' });
    const bad = Object.assign(new Error(`invalid input syntax for type uuid: "${GSTIN}"`), { code: '22P02', routine: 'string_to_uuid' });
    expect(toErrorResponse(bad, 'req-2', log).status).toBe(400);
    expect(sink.raw()).not.toContain(GSTIN);
    expect(sink.parsed()[0]?.['err']).toMatchObject({ type: 'Error', code: '22P02', message: 'invalid input syntax for type uuid: "[redacted]"', routine: 'string_to_uuid' });
  });

  it('makes an error safe wherever it sits in a line, not only under `err`', () => {
    const sink = capture();
    const log = createLogger({ destination: sink.stream, level: 'info' });
    const pgErr = Object.assign(new Error('duplicate key value violates unique constraint "vendors_pan_key"'), {
      code: '23505',
      detail: `Key (pan)=(${PAN}) already exists.`,
      hint: `a hint quoting ${PAN}`,
      where: `SQL statement quoting ${PAN}`,
      internalQuery: `SELECT '${PAN}'`,
      constraint: 'vendors_pan_key',
    });
    const wrapped = new Error('could not save the vendor', { cause: pgErr });
    log.error({ failure: pgErr, deep: { inner: { e: wrapped } } }, 'a failure');
    expect(sink.raw()).not.toContain(PAN);
    const [line] = sink.parsed();
    expect(line?.['failure']).toEqual({
      type: 'Error',
      name: 'Error',
      message: 'duplicate key value violates unique constraint "vendors_pan_key"',
      code: '23505',
      detail: 'Key (pan)=([redacted]) already exists.',
      constraint: 'vendors_pan_key',
    });
    // an error that is not pg's keeps its stack, and its cause is made safe the same way
    const e = (line?.['deep'] as { inner: { e: Record<string, unknown> } }).inner.e;
    expect([e['message'], typeof e['stack'], (e['cause'] as Record<string, unknown>)['detail']]).toEqual([
      'could not save the vendor',
      'string',
      'Key (pan)=([redacted]) already exists.',
    ]);
  });

  it('censors a person and a credential by every spelling, and keeps a key that only shares letters', () => {
    const sink = capture();
    const log = createLogger({ destination: sink.stream, level: 'info' });
    log.info(
      {
        person: { email: 'a@b.example', phone: '9876543210', mobile: '9876543211', clientEmail: 'c@d.example' },
        bank: { accountNumber: ACCOUNT, ifscCode: 'HDFC0001234', panNumber: PAN, gstNumber: GSTIN, key_hash: 'ab12', tokenHash: 'cd34' },
        kept: { tokenCount: 3, authorizationDecision: 'allowed', secretariat: 'x', span: 'kept', distance: 'kept', inputs: 'kept' },
      },
      'a line',
    );
    const [line] = sink.parsed();
    expect(line?.['person']).toEqual({ email: '[redacted]', phone: '[redacted]', mobile: '[redacted]', clientEmail: '[redacted]' });
    expect(line?.['bank']).toEqual({
      accountNumber: '[redacted]',
      ifscCode: '[redacted]',
      panNumber: '[redacted]',
      gstNumber: '[redacted]',
      key_hash: '[redacted]',
      tokenHash: '[redacted]',
    });
    expect(line?.['kept']).toEqual({ tokenCount: 3, authorizationDecision: 'allowed', secretariat: 'x', span: 'kept', distance: 'kept', inputs: 'kept' });
  });

  it("logs node-postgres's own error as a DatabaseError, with only the fields that name no value", () => {
    const sink = capture();
    const log = createLogger({ destination: sink.stream, level: 'info' });
    const err = Object.assign(new pg.DatabaseError(`invalid input syntax for type uuid: "${GSTIN}"`, 120, 'error'), {
      severity: 'ERROR',
      code: '22P02',
      detail: undefined,
      hint: `a hint quoting ${GSTIN}`,
      position: '42',
      internalQuery: `SELECT '${GSTIN}'`,
      where: `unnamed portal parameter $1 = '${GSTIN}'`,
      file: 'uuid.c',
      line: '137',
      routine: 'string_to_uuid',
    });
    log.error({ err }, 'a failure');
    expect(sink.raw()).not.toContain(GSTIN);
    const logged = sink.parsed()[0]?.['err'] as Record<string, unknown>;
    expect(logged).toMatchObject({ type: 'DatabaseError', code: '22P02', severity: 'ERROR', routine: 'string_to_uuid' });
    expect(logged['message']).toBe('invalid input syntax for type uuid: "[redacted]"');
    for (const dropped of ['hint', 'position', 'internalQuery', 'where', 'file', 'line', 'length']) expect(logged, dropped).not.toHaveProperty(dropped);
  });

  it("keeps the addresses an AggregateError gathers, and a Node error's stack", () => {
    const sink = capture();
    const log = createLogger({ destination: sink.stream, level: 'info' });
    const refused = (address: string) => Object.assign(new Error(`connect ECONNREFUSED ${address}`), { code: 'ECONNREFUSED' });
    const pipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    log.error({ err: Object.assign(new AggregateError([refused('::1:5432'), refused('127.0.0.1:5432')], ''), { code: 'ECONNREFUSED' }), pipe }, 'no database');
    const [line] = sink.parsed();
    expect(((line?.['err'] as { errors: Array<{ message: string }> }).errors ?? []).map((e) => e.message)).toEqual([
      'connect ECONNREFUSED ::1:5432',
      'connect ECONNREFUSED 127.0.0.1:5432',
    ]);
    // an errno name is not a SQLSTATE: the error keeps its stack
    expect(typeof (line?.['pipe'] as { stack?: unknown }).stack).toBe('string');
  });

  it("takes the whole of a quoted value out, an embedded quote and all", () => {
    expect(redactPgMessage('22P02', 'invalid input syntax for type uuid: "ab"CDE"')).toBe('invalid input syntax for type uuid: "[redacted]"');
  });

  it("writes a call that passes only the error, or `{ err }`, with the safe message, not the error's own", () => {
    const sink = capture();
    const log = createLogger({ destination: sink.stream, level: 'info' });
    const bad = () => Object.assign(new Error(`invalid input syntax for type integer: "${ACCOUNT}"`), { code: '22P02' });
    log.error(bad());
    log.error({ err: bad() });
    expect(sink.raw()).not.toContain(ACCOUNT);
    expect(sink.parsed().map((l) => l['msg'])).toEqual(['invalid input syntax for type integer: "[redacted]"', 'invalid input syntax for type integer: "[redacted]"']);
  });

  it('censors by every spelling a key takes: a header, capitals, a plural, the object store\'s keys', () => {
    const sink = capture();
    const log = createLogger({ destination: sink.stream, level: 'info' });
    const keys = ['set-cookie', 'proxy-authorization', 'x-api-key', 'payeeGSTIN', 'vendorPAN', 'APIToken', 'secretAccessKey', 'accessKeyId', 'secret_key', 'tokens', 'emails', 'phones'];
    log.info({ h: Object.fromEntries(keys.map((k) => [k, 'value'])), kept: { spans: 'kept', distances: 'kept' } }, 'a line');
    const [line] = sink.parsed();
    expect(line?.['h']).toEqual(Object.fromEntries(keys.map((k) => [k, '[redacted]'])));
    expect(line?.['kept']).toEqual({ spans: 'kept', distances: 'kept' });
  });

  it('ends a cycle of causes rather than following it for ever', () => {
    const sink = capture();
    const log = createLogger({ destination: sink.stream, level: 'info' });
    const a = new Error('a');
    const b = new Error('b', { cause: a });
    Object.assign(a, { cause: b });
    log.error({ failure: a }, 'a cycle');
    expect(sink.raw()).toContain('[max depth]');
  });

  it("keeps the details that name no value: a deadlock's lock graph, a serialisation's reason, a precision", () => {
    const deadlock =
      'Process 4242 waits for ShareLock on transaction 9001; blocked by process 4343.\nProcess 4343 waits for ShareLock on transaction 9000; blocked by process 4242.';
    expect(redactPgDetail(deadlock)).toBe(deadlock);
    expect(redactPgDetail('Reason code: Canceled on identification as a pivot, during commit attempt.')).toBe(
      'Reason code: Canceled on identification as a pivot, during commit attempt.',
    );
    expect(redactPgDetail('A field with precision 18, scale 0 must round to an absolute value less than 10^18.')).toBe(
      'A field with precision 18, scale 0 must round to an absolute value less than 10^18.',
    );
    // a message outside the data-exception class is the server's own words, constraint names and all
    expect(redactPgMessage('23505', 'duplicate key value violates unique constraint "vendors_pan_key"')).toBe(
      'duplicate key value violates unique constraint "vendors_pan_key"',
    );
    expect(redactPgMessage('22003', `value "${ACCOUNT}" is out of range for type integer`)).toBe('value "[redacted]" is out of range for type integer');
  });

  it('keeps the shape of each kind of detail and none of its values', () => {
    expect(redactPgDetail(`Key (pan)=(${PAN}) already exists.`)).toBe('Key (pan)=([redacted]) already exists.');
    expect(redactPgDetail('Key (vendor_id)=(2c1f…) is not present in table "vendors".')).toBe('Key (vendor_id)=([redacted]) is not present in table "vendors".');
    expect(redactPgDetail(`Failing row contains (1, ${PAN}, ${ACCOUNT}).`)).toBe('Failing row contains [redacted].');
    // a form it does not know is taken out whole: it might hold a value
    expect(redactPgDetail(`Key (lower(email::text))=(a@b.example) already exists.`)).toBe('[redacted]');
    expect(redactPgDetail('something else entirely')).toBe('[redacted]');
    expect(redactPgDetail(undefined)).toBeUndefined();
  });
});
