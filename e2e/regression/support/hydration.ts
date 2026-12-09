import { expect, type Locator, type Page } from '@playwright/test';

/**
 * Waiting for React to take over server-rendered markup (brief rule 16).
 *
 * The apps render on the server and hydrate in the browser. Anything a test
 * forces into the DOM before hydration is lost when React takes the element
 * over, so the test looks green or flaky for the wrong reason. Examples: a
 * number field set to "thirty", an injected checkbox, a removed `required`.
 * Seen as T-SET-201 failing 1 run in 5, and as early clicks lost on the
 * shell's top bar.
 */

/**
 * The form around `el` is hydrated. `IdempotencyKeyField` fills its hidden key in
 * an effect, which runs only after React has taken over the form. So a filled
 * key means the form is React's.
 */
export async function formHydrated(el: Locator): Promise<void> {
  const form = el.locator('xpath=ancestor-or-self::form[1]');
  // the key is a random UUID, so only its shape is known
  await expect(form.locator('input[name="idempotencyKey"]')).toHaveValue(/^[0-9a-f-]{36}$/);
}

/** One element is hydrated. React marks each element it owns with a `__reactProps$…` key. */
export async function elementHydrated(el: Locator): Promise<void> {
  const handle = await el.elementHandle();
  if (handle === null) throw new Error('elementHydrated: the element is not on the page');
  await el.page().waitForFunction((node) => Object.keys(node).some((k) => k.startsWith('__reactProps')), handle);
}

/** The staff app's frame is interactive: its top bar is React's. */
export async function pageHydrated(page: Page): Promise<void> {
  await page.waitForFunction(() => {
    const el = document.querySelector('header.topbar');
    return el !== null && Object.keys(el).some((k) => k.startsWith('__reactProps'));
  });
}
