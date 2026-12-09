import { describe, expect, it } from 'vitest';
import type { TenantContext } from '@cog/contracts';
import { createTask, listTasks, taskSummary } from '../../src/application/tasks.js';
import { A_ONE, A_TWO, PROJECT_1, PROJECT_2, TENANT_A, asTenant, tx, withPersonFixture } from './person-fixture.js';

/**
 * ADR-0018: the task list and the stat row above it are narrowed to the caller's projects, with the count and the
 * summary under the same filter as the items. A task on no project is personal and stays visible to every scope.
 */

withPersonFixture();

const ctx = { tenantId: TENANT_A, principal: { id: A_ONE, kind: 'user' }, requestId: 'test' } as unknown as TenantContext;
const everything = { limit: 50, cursor: null, before: false } as const;
const titles = (page: { readonly items: ReadonlyArray<{ readonly title: string }> }): string[] => page.items.map((t) => t.title).sort();

describe('the task list answers a scoped caller its own projects and its personal tasks', () => {
  it('seeds one task on each project and one on none', async () => {
    await asTenant(TENANT_A, async () => {
      // a task names its project by foreign key, so the two projects exist first
      for (const [id, code] of [[PROJECT_1, 'SC-1'], [PROJECT_2, 'SC-2']] as const) {
        await tx.query(
          `INSERT INTO projects.projects (tenant_id, id, code, name, client_name) VALUES ($1, $2, $3, $3, 'a client')`,
          [TENANT_A, id, code],
        );
      }
      await createTask(tx, ctx, { title: 'on project one', projectId: PROJECT_1, assignedTo: A_ONE });
      await createTask(tx, ctx, { title: 'on project two', projectId: PROJECT_2, assignedTo: A_TWO });
      await createTask(tx, ctx, { title: 'personal', assignedTo: A_ONE });
    });
  });

  it('an all scope sees the tasks of both projects and the personal one, counted and summarised together', async () => {
    const page = await asTenant(TENANT_A, () => listTasks(tx, everything, { scope: null }));
    expect(titles(page)).toEqual(['on project one', 'on project two', 'personal']);
    expect(page.count).toBe(3);
    expect((await asTenant(TENANT_A, () => taskSummary(tx, null))).open).toBe(3);
  });

  it('a scope of one project sees that project’s task and the personal one, and the count and stats agree', async () => {
    const page = await asTenant(TENANT_A, () => listTasks(tx, everything, { scope: [PROJECT_1] }));
    expect(titles(page)).toEqual(['on project one', 'personal']);
    expect(page.count).toBe(2);
    const summary = await asTenant(TENANT_A, () => taskSummary(tx, [PROJECT_1]));
    expect(summary.open).toBe(2);
    expect(summary.peopleWithOpenTasks).toBe(1);
  });

  it('an empty scope sees only the personal task', async () => {
    const page = await asTenant(TENANT_A, () => listTasks(tx, everything, { scope: [] }));
    expect(titles(page)).toEqual(['personal']);
    expect(page.count).toBe(1);
    expect((await asTenant(TENANT_A, () => taskSummary(tx, []))).open).toBe(1);
  });

  it('a page shorter than the scope still counts the whole scope and offers a next page', async () => {
    const first = await asTenant(TENANT_A, () => listTasks(tx, { limit: 1, cursor: null, before: false }, { scope: [PROJECT_2] }));
    expect(first.items).toHaveLength(1);
    expect(first.count).toBe(2);
    expect(first.nextCursor).not.toBeNull();
  });
});
