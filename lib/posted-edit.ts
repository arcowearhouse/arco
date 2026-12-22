/**
 * Pure helpers for posted-entry correction (Edit on a posted voucher =
 * corrected entry created + original reversed with a reason).
 *
 * When a corrected receipt / vendor payment carries a SMALLER amount
 * than the original, its allocations can no longer all stand: they are
 * trimmed from the LAST allocation backwards (earlier allocations keep
 * their full amount, which matches how an operator reads the list —
 * the first invoices/purchases stay settled, the tail gives way).
 * Allocations trimmed to zero are dropped. The remainder of the
 * corrected amount above the trimmed allocations stays unapplied,
 * exactly like a fresh receipt/payment.
 */
export function trimAllocations<T extends { amount: number }>(
  allocations: T[],
  maxTotal: number,
): T[] {
  const round = (n: number) => Math.round(n * 100) / 100;
  let remaining = round(Math.max(0, maxTotal));
  const out: T[] = [];
  for (const a of allocations) {
    if (remaining <= 0) break;
    const amt = round(Math.min(Number(a.amount) || 0, remaining));
    if (amt > 0) out.push({ ...a, amount: amt });
    remaining = round(remaining - amt);
  }
  return out;
}

/** Sum of allocation amounts, money-rounded. */
export function allocationsTotal(allocations: { amount: number }[]): number {
  return Math.round(allocations.reduce((s, a) => s + (Number(a.amount) || 0), 0) * 100) / 100;
}
