import type { OrderSummaryData } from './types.ts';

// Mark Card balances are USD cents. Never infer a price from an ambiguous
// display value (a range, another currency, a negative or a missing total).
export function orderAmountCents(order: OrderSummaryData | null | undefined): number | null {
  const figure = order?.total?.figure;
  if (typeof figure !== 'string') return null;
  const match = /^(?:USD\s*|\$)?\s*(\d{1,3}(?:,\d{3})+|\d+)?(?:\.(\d{1,2}))?$/i.exec(figure.trim());
  if (!match || (!match[1] && !match[2])) return null;
  const cents = Number((match[1] ?? '').replaceAll(',', '') || '0') * 100 + Number((match[2] ?? '').padEnd(2, '0'));
  return Number.isSafeInteger(cents) && cents > 0 ? cents : null;
}
