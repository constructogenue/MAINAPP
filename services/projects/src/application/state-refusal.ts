/**
 * A refusal because of the record's state (already signed, already signed off, already exists, already decided), as
 * against one because of what was typed (CF-RG-85). The design-build routers answer the first as 409 CONFLICT and the
 * second as 400 VALIDATION_FAILED; both are thrown as the same `*Refused` class, so the class cannot say which it is, and
 * the sentence must not be read to find out. The thrower marks the error it builds; the router asks.
 */
const BECAUSE_OF_STATE = new WeakSet<object>();

/** Mark a refusal as one of the record's state, and hand it back to be thrown: `throw inState(new BriefRefused(...))`. */
export function inState<E extends Error>(error: E): E {
  BECAUSE_OF_STATE.add(error);
  return error;
}

export function isStateRefusal(error: unknown): boolean {
  return typeof error === 'object' && error !== null && BECAUSE_OF_STATE.has(error);
}
