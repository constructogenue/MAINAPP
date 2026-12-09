import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { PageHeader, ViewSwitch } from '../src/index.js';

/**
 * `ViewSwitch` draws the page's h1 and the views menu beside it, so a `PageHeader` handed one as its title must not wrap it
 * in a second h1 (CF-RG-96): an h1 inside an h1 is invalid, and a screen reader reads two titles.
 */
describe('ViewSwitch as a page title', () => {
  it('is the page’s only h1 when it is handed straight to PageHeader', () => {
    const { container } = render(
      <PageHeader title={<ViewSwitch name="Orders">menu</ViewSwitch>} />,
    );
    const headings = container.querySelectorAll('h1');
    expect(headings).toHaveLength(1);
    expect(headings[0]?.textContent).toBe('Orders');
    // nothing is nested in a heading
    expect(container.querySelector('h1 h1')).toBeNull();
    expect(container.querySelector('h1 details')).toBeNull();
  });

  it('leaves a plain title in the h1 PageHeader draws', () => {
    const { container } = render(<PageHeader title="Vendors" />);
    expect(container.querySelectorAll('h1')).toHaveLength(1);
    expect(container.querySelector('h1')?.textContent).toBe('Vendors');
  });
});
