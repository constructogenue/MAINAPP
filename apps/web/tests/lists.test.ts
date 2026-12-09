import { describe, expect, it } from 'vitest';
import { listAddress } from '../lib/lists';

const query = (href: string): Record<string, string> => Object.fromEntries(new URL(href, 'http://x').searchParams);

describe('listAddress with a second paged list on the page (CF-RG-60)', () => {
  const params = { q: 'cement', cursor: 'stock-c', from: '13', rcursor: 'gate-c', rfrom: '51' };
  const { hrefFor, clearAll } = listAddress('/inventory', params, ['q'], ['r']);

  it("moves the other list and keeps this one's window", () => {
    expect(query(hrefFor({ rcursor: 'gate-d', rdir: undefined, rfrom: '101' }))).toEqual({
      q: 'cement',
      cursor: 'stock-c',
      from: '13',
      rcursor: 'gate-d',
      rfrom: '101',
    });
  });

  it("moves this list and keeps the other one's window", () => {
    expect(query(hrefFor({ cursor: 'stock-d', dir: undefined, from: '25' }))).toEqual({
      q: 'cement',
      cursor: 'stock-d',
      from: '25',
      rcursor: 'gate-c',
      rfrom: '51',
    });
  });

  it("starts this list over on a filter change, and leaves the other one where it is", () => {
    expect(query(hrefFor({ q: 'sand' }))).toEqual({ q: 'sand', rcursor: 'gate-c', rfrom: '51' });
    expect(query(clearAll)).toEqual({ rcursor: 'gate-c', rfrom: '51' });
  });

  it('keeps nothing of a list the page does not name', () => {
    const plain = listAddress('/inventory', params, ['q']);
    expect(query(plain.hrefFor({ q: 'sand' }))).toEqual({ q: 'sand' });
  });
});

describe('listAddress under a saved view (CF-CRM-11, CF-MNY-07)', () => {
  const id = 'e79c51eb-0000-4000-8000-000000000001';
  // `withView` has already filled the view's criteria into the params
  const params = { view: id, stage: 'qualified', sort: 'value:desc' };
  const { hrefFor, clearAll } = listAddress('/crm', params, ['stage', 'q', 'sort']);

  it('keeps the view on a link that removes nothing', () => {
    expect(query(hrefFor({ sort: 'created:asc' }))).toEqual({ view: id, stage: 'qualified', sort: 'created:asc' });
    expect(query(hrefFor({}))).toEqual({ view: id, stage: 'qualified', sort: 'value:desc' });
  });

  it("drops the view on a chip's remove and keeps what the view still held as plain parameters", () => {
    expect(query(hrefFor({ stage: undefined }))).toEqual({ sort: 'value:desc' });
  });

  it('answers Clear all with the bare address', () => {
    expect(clearAll).toBe('/crm');
  });

  it("names the saved view apart from a list's own `view` key (Bills)", () => {
    const bills = listAddress('/money/bills', { view: 'paid', vendor: 'v1' }, ['view', 'vendor', 'q'], [], id);
    expect(query(bills.hrefFor({ q: 'kb' }))).toEqual({ view: id, vendor: 'v1', q: 'kb' });
    expect(query(bills.hrefFor({ vendor: undefined }))).toEqual({ view: 'paid' });
    expect(bills.clearAll).toBe('/money/bills');
  });
});
