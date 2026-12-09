/**
 * What a set editor holds (a takeoff sheet's items, CF-PRJ-24): the rows as the person is writing them, each under its
 * own key, and the version of the set they were read at. A save replaces the whole set and claims to replace that
 * version, so the two travel together.
 *
 * The page's newer rows and version are taken only after one of the editor's own saves has succeeded, never after a
 * refusal. A save refused because someone else saved first (a CONFLICT) re-reads the page, and the editor keeps what was
 * typed and the version it was typed over: a second press is refused the same way until the page is reloaded, rather than
 * writing rows read before that other save over it.
 */
export interface HeldRows<R> {
  /** The version of the set these rows were read at: what a save claims to replace. */
  readonly version: number;
  readonly items: ReadonlyArray<{ readonly key: number; readonly row: R }>;
  /** The key the next row added takes. */
  readonly next: number;
  /** One of this editor's saves has succeeded since these rows were taken. */
  readonly saved: boolean;
}

/** The rows a page read, with a blank one after them to type into, keyed from `from`. */
export function holdRows<R>(rows: readonly R[], version: number, blank: R, from = 0): HeldRows<R> {
  const items = [...rows, blank].map((row, at) => ({ key: from + at, row }));
  return { version, items, next: from + items.length, saved: false };
}

/** The editor once one of its own saves has succeeded: it takes the page's rows when the page shows a version past it. */
export function afterSaving<R>(held: HeldRows<R>): HeldRows<R> {
  return held.saved ? held : { ...held, saved: true };
}

/**
 * What the editor holds once the page has drawn `page`. After one of its own saves, and once the page is at another
 * version than the one held, the page's rows, under keys never used before, so every input is drawn afresh with what was
 * saved. Otherwise what it held, the same object. The save's answer and the page's new rows may arrive in either order:
 * the answer first waits for the rows, and rows first wait for the answer.
 */
export function follow<R>(held: HeldRows<R>, page: { readonly rows: readonly R[]; readonly version: number }, blank: R): HeldRows<R> {
  if (!held.saved || page.version === held.version) return held;
  return holdRows(page.rows, page.version, blank, held.next);
}
