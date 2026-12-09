import { expect, type Page } from '@playwright/test';

/**
 * N-01's fixed screen: a page outside the person's role draws "Outside your role" and a refusal titled "Not here" (a
 * module the role does not reach) or "Refused" (an action it does not hold), and nothing of the screen itself
 * (`apps/web/app/_components/out-of-reach.tsx`, ruled per navigation by `route-gate.tsx`).
 *
 * The refusal is read inside `main`: Next's route announcer is a second, empty `role="alert"` outside it.
 */
export async function expectOutsideRole(page: Page, title: 'Not here' | 'Refused', who?: string): Promise<void> {
  await expect(page.locator('main header.pgh h1.pt'), who).toHaveText('Outside your role');
  await expect(page.locator('main .notice.bad[role="alert"] strong.t'), who).toHaveText(title);
}
