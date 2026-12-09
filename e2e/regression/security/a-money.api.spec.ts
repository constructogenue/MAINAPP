import { runRow, test } from './_helpers-a';
import './_rows-a-money';

/** The tests of the rows in `_rows-a-money.ts` (plan 70, section (a)): the bodies live there so the route audit (T-SEC-134) can run them too. */

test('T-SEC-097 · POST /money/bills/:billId/pay: the accountant pays an acknowledged bill; zero-role and procurement are refused', async ({ sec }) => runRow('T-SEC-097', sec));

test('T-SEC-098 · POST /money/retention/:holdingId/release: the accountant releases retention; zero-role and procurement are refused', async ({ sec }) => runRow('T-SEC-098', sec));

test('T-SEC-099 · POST /money/client-invoices: the accountant raises a tax invoice; zero-role and sales are refused', async ({ sec }) => runRow('T-SEC-099', sec));

test('T-SEC-100 · POST /money/client-invoices/:invoiceId/receipts: the accountant records a receipt; zero-role and sales are refused', async ({ sec }) => runRow('T-SEC-100', sec));

test('T-SEC-101 · POST /money/client-invoices/:invoiceId/cancel: the accountant cancels an invoice nothing was received on; zero-role and sales are refused', async ({ sec }) => runRow('T-SEC-101', sec));
