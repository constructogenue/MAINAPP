import type { Page } from '@playwright/test';
import { DEAD_ORIGIN, ORIGIN, type AppName } from './env';

/**
 * E5 on a form: the page is loaded from the live app, and its server-action
 * POSTs are answered by the dead-API copy of the same app (plan Part 1 §6,
 * plan/20 "Action rerouted to dead API").
 *
 * The copy is the same review image, so the action ids and the bound-argument
 * key match. Two things the browser does not allow shape the method:
 * - Next refuses a server action whose `Origin` is not its own host (a 500,
 *   "This page couldn't load"), and `route.continue` cannot rewrite `Origin`;
 * - so the POST is replayed from the test side with the copy's origin, and its
 *   answer handed back to the page.
 * The session cookie is scoped by host, not port, so it travels with it.
 * Proven first on the operator console (T-ADM).
 */
export async function rerouteActionsToDead(page: Page, app: AppName): Promise<void> {
  await page.route(
    (url) => url.origin === ORIGIN[app],
    async (route) => {
      const request = route.request();
      if (request.method() !== 'POST') {
        await route.continue();
        return;
      }
      const url = new URL(request.url());
      const response = await route.fetch({
        url: `${DEAD_ORIGIN[app]}${url.pathname}${url.search}`,
        headers: { ...request.headers(), origin: DEAD_ORIGIN[app] },
      });
      await route.fulfill({ response });
    },
  );
}
