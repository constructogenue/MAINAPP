import { test, expect } from '@playwright/test';
import { CREDENTIAL, ORIGIN, sessionCookie } from './routes.js';

/**
 * The Inter subset (later-list item 16) still draws money: a figure with a
 * rupee sign renders entirely from the web font, no glyph of it falling back
 * to a system font. Asked of the browser's own renderer, through the DevTools
 * protocol, rather than inferred from a stylesheet.
 */
test('a rupee figure renders from Inter, every glyph of it', async ({ page, context }) => {
  await context.addCookies([await sessionCookie('web', CREDENTIAL.web)]);
  await page.goto(`${ORIGIN.web}/money/bills`, { waitUntil: 'networkidle' });
  await page.evaluate(() => document.fonts.ready);

  const marked = await page.evaluate(() => {
    const el = [...document.querySelectorAll('body *')].find((e) => e.childElementCount === 0 && /₹\s?[\d,]+\.\d{2}/.test(e.textContent ?? ''));
    el?.setAttribute('data-rupee-probe', '');
    return el?.textContent ?? null;
  });
  expect(marked, 'no rupee figure on the bills screen').not.toBeNull();

  const cdp = await context.newCDPSession(page);
  await cdp.send('DOM.enable');
  await cdp.send('CSS.enable');
  const { root } = await cdp.send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: '[data-rupee-probe]' });
  const { fonts } = await cdp.send('CSS.getPlatformFontsForNode', { nodeId });
  expect(fonts.length).toBeGreaterThan(0);
  expect(fonts.every((f) => f.isCustomFont), `fell back for some glyph: ${JSON.stringify(fonts)}`).toBe(true);
  expect(fonts.some((f) => /Inter/i.test(f.familyName))).toBe(true);
});
