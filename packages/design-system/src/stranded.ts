import type { RefusalTarget } from './action-state.js';

/**
 * Answers whose control has gone. An action's answer and the page it redraws land in one commit, and what it redraws may
 * no longer offer the control that held the message: the form is drawn for one state of a record and a save moves the
 * record on (a lead handed over, a bill acknowledged, a review completed). The message went with the form, and a person
 * saw the row change and nothing said that it had worked, or why it had not (CF-RG-23, CF-RG-06).
 *
 * Browser state only: a module read on the server would be shared by every request, so it is written in effects and
 * read through `useSyncExternalStore`, whose server snapshot is empty. Each answer holds the page it was given on, so it
 * is said there and nowhere else: not on the next page, and not to the next login in the same tab.
 */
export interface Stranded {
  readonly message: string;
  readonly page: string;
  /** `bad` is a refusal; `ok` is what a save said. */
  readonly tone: 'bad' | 'ok';
  /** Where the refusal sends the person, as its control would have drawn it (`ActionState.link`). */
  readonly link?: RefusalTarget;
}

let stranded: readonly Stranded[] = [];
const listeners = new Set<() => void>();
export const NOTHING: readonly Stranded[] = [];

export function getStranded(): readonly Stranded[] {
  return stranded;
}

export function subscribeStranded(listen: () => void): () => void {
  listeners.add(listen);
  return () => listeners.delete(listen);
}

export function setStranded(next: readonly Stranded[]): void {
  if (next === stranded) return;
  stranded = next;
  for (const listen of listeners) listen();
}

/** Adds an answer once: the same words on the same page are one answer. */
export function strand(answer: Stranded): void {
  if (!stranded.some((s) => s.message === answer.message && s.page === answer.page)) setStranded([...stranded, answer]);
}
