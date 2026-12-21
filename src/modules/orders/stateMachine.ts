import type { UserRole } from '../../middleware/auth.js';
import { AppError } from '../../utils/errors.js';

export type OrderStatus =
  | 'PLACED'
  | 'ACCEPTED'
  | 'READY'
  | 'PICKED_UP'
  | 'DELIVERED'
  | 'CANCELLED';

/**
 * Pure, explicit state machine table.
 * Every legal transition lives here — impossible to accidentally allow an illegal jump.
 */
export const ALLOWED_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

export function assertLegalTransition(
  from: OrderStatus,
  to: OrderStatus,
  role: UserRole,
  paymentStatus: string,
): void {
  const allowed = ALLOWED_TRANSITIONS[from] ?? [];
  if (!allowed.includes(to)) {
    throw new AppError(
      409,
      'INVALID_STATE_TRANSITION',
      `Cannot transition order from ${from} to ${to}`,
      { from, to, allowed },
    );
  }

  // M6 invariant: restaurant cannot accept an unpaid order
  if (to === 'ACCEPTED' && paymentStatus !== 'SUCCEEDED') {
    throw new AppError(
      409,
      'PAYMENT_REQUIRED',
      'Order cannot be accepted before payment succeeds',
      { payment_status: paymentStatus },
    );
  }

  // Role guards per target status
  if (to === 'ACCEPTED' || to === 'READY') {
    if (role !== 'restaurant' && role !== 'admin') {
      throw new AppError(403, 'FORBIDDEN', `Only restaurant or admin can mark order ${to}`);
    }
  } else if (to === 'PICKED_UP' || to === 'DELIVERED') {
    if (role !== 'rider' && role !== 'admin') {
      throw new AppError(403, 'FORBIDDEN', `Only assigned rider or admin can mark order ${to}`);
    }
  } else if (to === 'CANCELLED') {
    if (role !== 'customer' && role !== 'restaurant' && role !== 'admin') {
      throw new AppError(403, 'FORBIDDEN', 'Riders cannot cancel orders');
    }
  }
}
