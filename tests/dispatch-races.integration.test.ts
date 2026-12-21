import { describe, expect, it } from 'vitest';

const BASE_URL = process.env.LIVE_TEST_URL;

/**
 * G1 Integration tests for dispatch concurrency races.
 * Run against a live DB/Redis server by setting:
 *   LIVE_TEST_URL=http://localhost:3000 npm test
 */
describe.skipIf(!BASE_URL)('Dispatch race integration tests (G1)', () => {
  it('allows only 1 winner when 15 concurrent accepts hit the same offer', async () => {
    const actorsRes = await fetch(`${BASE_URL}/api/eval/actors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
      }),
    });
    const actors = (await actorsRes.json()) as {
      riders: Array<{ id: string; token: string }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    };

    const orderRes = await fetch(`${BASE_URL}/api/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${actors.customers[0].token}`,
        'Idempotency-Key': `race-${Date.now()}`,
      },
      body: JSON.stringify({ restaurant_id: actors.restaurants[0].id, total: 250 }),
    });
    const order = (await orderRes.json()) as { id: string; total: number };

    const crypto = await import('node:crypto');
    const raw = JSON.stringify({
      id: `evt_race_${Date.now()}`,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total },
    });
    const t = Math.floor(Date.now() / 1000);
    const v1 = crypto
      .createHmac('sha256', process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test')
      .update(`${t}.${raw}`)
      .digest('hex');

    await fetch(`${BASE_URL}/api/payments/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Signature': `t=${t},v1=${v1}` },
      body: raw,
    });

    await fetch(`${BASE_URL}/api/orders/${order.id}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${actors.restaurants[0].token}` },
      body: JSON.stringify({ status: 'ACCEPTED' }),
    });
    await fetch(`${BASE_URL}/api/orders/${order.id}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${actors.restaurants[0].token}` },
      body: JSON.stringify({ status: 'READY' }),
    });

    await new Promise((r) => setTimeout(r, 1500));
    const offersRes = await fetch(`${BASE_URL}/api/riders/${actors.riders[0].id}/offers`, {
      headers: { Authorization: `Bearer ${actors.riders[0].token}` },
    });
    const offers = (await offersRes.json()) as { offers: Array<{ offer_id: string }> };
    expect(offers.offers.length).toBeGreaterThan(0);

    const offerId = offers.offers[0].offer_id;
    const attempts = await Promise.all(
      Array.from({ length: 15 }, () =>
        fetch(`${BASE_URL}/api/riders/${actors.riders[0].id}/offers/${offerId}/accept`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${actors.riders[0].token}` },
        }),
      ),
    );

    const wins = attempts.filter((r) => r.status === 200).length;
    const conflicts = attempts.filter((r) => r.status === 409).length;
    expect(wins).toBe(1);
    expect(conflicts).toBe(14);
  }, 30_000);
});
