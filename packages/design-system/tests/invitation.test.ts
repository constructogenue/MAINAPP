import { describe, expect, it } from 'vitest';
import { redeemInvitation } from '../src/invitation.js';
import { ApiTransportError } from '@cog/contracts';
import type { ApiClient } from '@cog/contracts';

const TOKEN = 'a'.repeat(43);

/** A client answering with what the API would: what `call` returns, or the error it throws. */
function answering(answer: () => unknown): ApiClient & { readonly calls: () => number } {
  let calls = 0;
  return {
    call: async () => {
      calls += 1;
      return answer();
    },
    calls: () => calls,
  } as unknown as ApiClient & { readonly calls: () => number };
}

describe('taking up an invitation at sign-in', () => {
  it('answers a link that could not be a token without asking, rather than throwing out of the request\u2019s own check', async () => {
    for (const token of ['', 'abc', 'a'.repeat(31), 'a'.repeat(257)]) {
      const client = answering(() => ({ ok: true, data: { kind: 'staff', email: 'x@y.test' } }));
      expect(await redeemInvitation(client, token)).toEqual({ kind: 'refused' });
      expect(client.calls()).toBe(0);
    }
  });

  it('says what the login became', async () => {
    const client = answering(() => ({ ok: true, data: { kind: 'client', email: 'x@y.test' } }));
    expect(await redeemInvitation(client, TOKEN)).toEqual({ kind: 'taken', as: 'client' });
  });

  it('calls the one refusal refused, and a server that is busy or broken only later: the link is good', async () => {
    const refused = (code: string) => answering(() => ({ ok: false, status: 400, error: { code, message: 'no', requestId: 'r' } }));
    expect(await redeemInvitation(refused('VALIDATION_FAILED'), TOKEN)).toEqual({ kind: 'refused' });
    expect(await redeemInvitation(refused('RATE_LIMITED'), TOKEN)).toEqual({ kind: 'later' });
    expect(await redeemInvitation(refused('INTERNAL'), TOKEN)).toEqual({ kind: 'later' });
  });

  it('says so when the API cannot be reached', async () => {
    const client = answering(() => {
      throw new ApiTransportError('accept an invitation', new Error('down'));
    });
    expect(await redeemInvitation(client, TOKEN)).toEqual({ kind: 'unreachable' });
  });
});
