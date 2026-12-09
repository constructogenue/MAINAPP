import { describe, expect, it } from 'vitest';
import { onSite } from '../lib/on-site';

describe('a redirect stays on this app', () => {
  it('keeps a path of its own, with its query', () => {
    expect(onSite('/projects/p-1/orders/o-1', '/approvals')).toBe('/projects/p-1/orders/o-1');
    expect(onSite('/approvals?order=o-2', '/approvals')).toBe('/approvals?order=o-2');
  });

  it('refuses an address that leaves the site, however it is written', () => {
    for (const away of ['//evil.example', '/\\evil.example', '/\t/evil.example', '/\n/evil.example', 'https://evil.example/x', 'javascript:alert(1)', 'evil']) {
      expect(onSite(away, '/approvals'), JSON.stringify(away)).toBe('/approvals');
    }
  });
});
