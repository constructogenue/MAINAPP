import type { PurchaseOrderListResponse } from '@cog/contracts';
import { indiaDay } from '@cog/design-system';

/**
 * A vendor's answer to an order, in the words staff read on the order and its pane (CF-PO-07): "Accepted by <vendor> on
 * <day>", or "Rejected by the vendor: <their remarks>, on <day>". `null` while the vendor has not answered this approval.
 */
export function vendorAnswer(order: Pick<PurchaseOrderListResponse['items'][number], 'vendorAcceptance' | 'vendorName'>): string | null {
  const answer = order.vendorAcceptance;
  if (answer === null) return null;
  const day = indiaDay(answer.decidedAt);
  if (answer.decision === 'accepted') return `Accepted by ${order.vendorName ?? 'the vendor'} on ${day}`;
  // the remarks as the vendor wrote them, without a closing full stop the sentence would print before its ", on"
  const why = answer.remarks.trim().replace(/[.\s]+$/, '');
  return why === '' ? `Rejected by the vendor on ${day}` : `Rejected by the vendor: ${why}, on ${day}`;
}
