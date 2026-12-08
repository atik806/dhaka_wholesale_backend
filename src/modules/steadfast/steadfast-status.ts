/**
 * Steadfast Courier statuses and how they map onto our shipment statuses.
 * Pure functions, so the sync rules are easy to test.
 */
export type ShipmentStatus =
  | 'preparing'
  | 'dispatched'
  | 'in_transit'
  | 'delivered'
  | 'delivery_failed'
  | 'returning'
  | 'returned';

/** "Delivered Approval Pending" and "delivered_approval_pending" read the same. */
export function normalizeSteadfastStatus(raw: unknown): string {
  return typeof raw === 'string'
    ? raw
        .trim()
        .toLowerCase()
        .replace(/[\s-]+/g, '_')
    : '';
}

/** Where a Steadfast status should move our shipment, or null to leave it. */
export function shipmentStatusFor(raw: unknown): ShipmentStatus | null {
  const s = normalizeSteadfastStatus(raw);
  if (!s || s === 'unknown' || s.startsWith('unknown_')) return null;
  if (s === 'in_review') return 'dispatched';
  if (s.startsWith('delivered') || s.startsWith('partial_delivered'))
    return 'delivered';
  if (s.startsWith('cancelled')) return 'returning';
  if (['pending', 'hold', 'in_transit', 'out_for_delivery'].includes(s))
    return 'in_transit';
  return null;
}

/** Plain-English label for the admin panel. */
export function steadfastLabel(raw: unknown): string {
  const s = normalizeSteadfastStatus(raw);
  const labels: Record<string, string> = {
    in_review: 'Booked, waiting for pickup',
    pending: 'With the courier',
    hold: 'On hold at the courier',
    delivered_approval_pending: 'Delivered (courier confirming)',
    partial_delivered_approval_pending: 'Partly delivered (courier confirming)',
    cancelled_approval_pending: 'Cancelled (courier confirming)',
    unknown_approval_pending: 'Under review at the courier',
    delivered: 'Delivered',
    partial_delivered: 'Partly delivered',
    cancelled: 'Cancelled, returning to shop',
    unknown: 'Unknown at the courier',
  };
  return labels[s] ?? (s ? s.replaceAll('_', ' ') : 'No status yet');
}

/** Allowed one-step moves, the same rules the database enforces. */
const NEXT: Record<ShipmentStatus, ShipmentStatus[]> = {
  preparing: ['dispatched'],
  dispatched: ['in_transit', 'delivered', 'delivery_failed', 'returning'],
  in_transit: ['delivered', 'delivery_failed', 'returning'],
  delivery_failed: ['in_transit', 'delivered', 'returning'],
  returning: ['returned'],
  returned: [],
  delivered: [],
};

/**
 * The steps from the current shipment status to the courier's status, or an
 * empty list when there is nothing to do or the move is not allowed (for
 * example the courier says "pending" for a parcel we already marked delivered).
 */
export function stepsTo(
  current: ShipmentStatus | null,
  target: ShipmentStatus,
): ShipmentStatus[] {
  if (current === target) return [];
  if (current === null)
    return target === 'preparing'
      ? ['preparing']
      : ['preparing', ...stepsTo('preparing', target)];
  if (NEXT[current].includes(target)) return [target];
  if (current === 'preparing' && NEXT.dispatched.includes(target))
    return ['dispatched', target];
  return [];
}
