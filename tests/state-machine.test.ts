import { describe, expect, it } from 'vitest';
import { assertLegalTransition } from '../src/modules/orders/stateMachine.js';

describe('Order state machine (M2)', () => {
  it('allows legal lifecycle transitions with proper role and payment', () => {
    expect(() => assertLegalTransition('PLACED', 'ACCEPTED', 'restaurant', 'SUCCEEDED')).not.toThrow();
    expect(() => assertLegalTransition('ACCEPTED', 'READY', 'restaurant', 'SUCCEEDED')).not.toThrow();
    expect(() => assertLegalTransition('READY', 'PICKED_UP', 'rider', 'SUCCEEDED')).not.toThrow();
    expect(() => assertLegalTransition('PICKED_UP', 'DELIVERED', 'rider', 'SUCCEEDED')).not.toThrow();
  });

  it('blocks accepting an order before payment succeeds (M6)', () => {
    expect(() => assertLegalTransition('PLACED', 'ACCEPTED', 'restaurant', 'PENDING')).toThrow(
      /payment succeeds/i,
    );
  });

  it('rejects illegal jumps and terminal transitions', () => {
    expect(() => assertLegalTransition('PLACED', 'DELIVERED', 'admin', 'SUCCEEDED')).toThrow(
      /Cannot transition/,
    );
    expect(() => assertLegalTransition('DELIVERED', 'CANCELLED', 'admin', 'SUCCEEDED')).toThrow(
      /Cannot transition/,
    );
    expect(() => assertLegalTransition('PICKED_UP', 'CANCELLED', 'customer', 'SUCCEEDED')).toThrow(
      /Cannot transition/,
    );
  });

  it('enforces role permissions per transition', () => {
    expect(() => assertLegalTransition('PLACED', 'ACCEPTED', 'customer', 'SUCCEEDED')).toThrow(
      /Only restaurant or admin/,
    );
    expect(() => assertLegalTransition('READY', 'PICKED_UP', 'customer', 'SUCCEEDED')).toThrow(
      /Only assigned rider or admin/,
    );
    expect(() => assertLegalTransition('PLACED', 'CANCELLED', 'rider', 'PENDING')).toThrow(
      /Riders cannot cancel/,
    );
  });

  it('allows cancellation before pickup for customer/restaurant/admin', () => {
    expect(() => assertLegalTransition('PLACED', 'CANCELLED', 'customer', 'PENDING')).not.toThrow();
    expect(() => assertLegalTransition('ACCEPTED', 'CANCELLED', 'restaurant', 'SUCCEEDED')).not.toThrow();
    expect(() => assertLegalTransition('READY', 'CANCELLED', 'admin', 'SUCCEEDED')).not.toThrow();
  });
});
