import { describe, expect, it } from 'vitest';
import type { QuickCreateResponse } from '@cog/contracts';
import { creatableFor, quickHref } from '../lib/quick-create';

const PROJECT = '6c17cbe0-ff49-422d-93d2-6fa1403ffc00';

describe('quickHref: where a New item goes from this page', () => {
  it('names the project in an item that belongs to one, inside it', () => {
    expect(quickHref({ key: 'boq', href: '/projects/[projectId]/boq?new=1', projectScoped: true }, PROJECT)).toBe(`/projects/${PROJECT}/boq?new=1`);
  });
  it('sends a project item at the firm level to choose a project first', () => {
    expect(quickHref({ key: 'variation', href: '/projects/[projectId]/change-orders?new=1', projectScoped: true }, null)).toBe('/projects?new=variation');
  });
  it('carries the project as ?projectId= to a firm page that takes one, inside a project', () => {
    expect(quickHref({ key: 'order', href: '/purchase-orders?new=1', projectScoped: true }, PROJECT)).toBe(`/purchase-orders?new=1&projectId=${PROJECT}`);
    expect(quickHref({ key: 'task', href: '/tasks', projectScoped: true }, PROJECT)).toBe(`/tasks?projectId=${PROJECT}`);
  });
  it('leaves a firm item, one with a project already in its address, and the firm level alone', () => {
    expect(quickHref({ key: 'vendor', href: '/vendors?new=1', projectScoped: false }, PROJECT)).toBe('/vendors?new=1');
    expect(quickHref({ key: 'order', href: '/purchase-orders?new=1&projectId=x', projectScoped: true }, PROJECT)).toBe('/purchase-orders?new=1&projectId=x');
    expect(quickHref({ key: 'order', href: '/purchase-orders?new=1', projectScoped: true }, null)).toBe('/purchase-orders?new=1');
  });
});

describe('creatableFor: what the New menu offers here', () => {
  const menu: QuickCreateResponse = {
    groups: [
      { section: 'Site', items: [{ key: 'report', label: 'File the daily report', href: '/site-reports?new=1', projectScoped: true }] },
      { section: 'Documents', items: [{ key: 'upload', label: 'Upload a document', href: '/projects/[projectId]/documents?new=1', projectScoped: true, needsProject: true }] },
    ],
  };
  it('draws an item that needs a project only inside one, and drops a group left empty', () => {
    expect(creatableFor(menu, null).map((g) => g.section)).toEqual(['Site']);
    expect(creatableFor(menu, PROJECT).map((g) => g.section)).toEqual(['Site', 'Documents']);
  });
  it('is empty when the menu could not be read', () => {
    expect(creatableFor(null, PROJECT)).toEqual([]);
  });
});
