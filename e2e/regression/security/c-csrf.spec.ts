import type { Request } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { ORIGIN } from '../support/env';
import { uniqueName } from '../support/ids';
import { cleanupTasks, countTitled, field, openNewTask, roleId } from '../tasks/_helpers';

/**
 * T-SEC-528: a server action answers its own origin only (coverage audit G5). Next.js compares a server action's `Origin` with
 * the host it was sent to and refuses a mismatch; CVE-2026-27978 let `Origin: null` through before 16.1.7. The staff app's
 * session cookie is `SameSite=Strict`, so a browser on another site sends no session at all; this test sends the session
 * anyway (the page's own request context carries its cookies), so what it proves is the origin check alone.
 *
 * One real server action is captured, raising a task, and replayed three ways from the same signed-in context: with the app's
 * own origin, which must write a second task (else the captured action proves nothing), then with a foreign origin and with
 * `null`, which must write nothing.
 */

test.afterEach(async ({ tenant }, testInfo) => {
  await cleanupTasks(tenant, testInfo);
});

test('T-SEC-528 · A server action replayed from another origin, or from Origin null, is refused and writes nothing', async ({ tenant, as, testId }) => {
  const title = uniqueName('Origin check', testId);
  const page = await as('admin');
  await page.goto('/tasks');
  const drawer = await openNewTask(page);
  await field(drawer, 'title').fill(title);
  await field(drawer, 'assignedTo').selectOption(await roleId(tenant, 'engineer'));
  const sent: Promise<Request> = page.waitForRequest((r) => r.method() === 'POST' && r.headers()['next-action'] !== undefined);
  await drawer.getByRole('button', { name: 'Raise task' }).click();
  const action = await sent;
  await expect(drawer.getByText('Task raised.', { exact: true })).toBeVisible();
  expect(await countTitled(tenant, title)).toBe(1);

  const body = action.postDataBuffer();
  expect(body, 'the action sent a body').not.toBeNull();
  const headers = action.headers();
  const replay = (origin: string) =>
    page.request.post(action.url(), {
      headers: {
        'next-action': headers['next-action'] ?? '',
        'next-router-state-tree': headers['next-router-state-tree'] ?? '',
        'content-type': headers['content-type'] ?? '',
        accept: 'text/x-component',
        origin,
      },
      data: body ?? Buffer.alloc(0),
      maxRedirects: 0,
    });

  // the positive control: from its own origin the same action writes again
  const own = await replay(ORIGIN.web);
  expect(own.status(), `the replay from the app's own origin: ${(await own.text()).slice(0, 200)}`).toBe(200);
  await expect.poll(() => countTitled(tenant, title)).toBe(2);

  // from another site, and from a sandboxed frame or a redirect chain (`Origin: null`): refused, and no third task. Next
  // answers an action it refuses for its origin with a 500 and runs nothing ("Invalid Server Actions request.",
  // `next/dist/server/app-render/action-handler.js`). A request with no `Origin` at all it lets through by design: only a
  // hand-made request sends none, and it carries no browser's session across sites (`SameSite=Strict`)
  for (const origin of ['https://evil.example', 'null']) {
    const res = await replay(origin);
    expect(res.status(), `the replay from Origin ${origin}`).toBe(500);
    expect(await countTitled(tenant, title), `after the replay from Origin ${origin}`).toBe(2);
  }
});
