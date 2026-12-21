import crypto from 'node:crypto';

/**
 * G2 Simulator: spins up N moving riders & M orders against a live or local Tomato Live instance.
 * Usage:
 *   npm run simulate -- --base-url http://localhost:3000 --riders 100 --orders 200
 */
const args = process.argv.slice(2);
const getArg = (name: string, fallback: string) => {
  const idx = args.indexOf(`--${name}`);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
};

const BASE_URL = getArg('base-url', 'http://localhost:3000').replace(/\/$/, '');
const RIDERS = Number(getArg('riders', '100'));
const ORDERS = Number(getArg('orders', '200'));
const SECRET = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';

function signWebhook(rawBody: string): string {
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', SECRET).update(`${t}.${rawBody}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

async function reqJson<T>(path: string, init: RequestInit = {}): Promise<{ status: number; data: T }> {
  const res = await fetch(`${BASE_URL}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init.headers ?? {}) },
  });
  const data = (await res.json().catch(() => ({}))) as T;
  return { status: res.status, data };
}

async function main() {
  console.log(`🍅 Tomato Live Simulator -> ${BASE_URL} (${RIDERS} riders, ${ORDERS} orders)`);
  const t0 = Date.now();

  const actorsRes = await reqJson<{
    riders: Array<{ id: string; token: string; capacity: number }>;
    restaurants: Array<{ id: string; token: string }>;
    customers: Array<{ id: string; token: string }>;
  }>('/api/eval/actors', {
    method: 'POST',
    body: JSON.stringify({
      riders: RIDERS,
      restaurants: 10,
      customers: Math.min(ORDERS, 50),
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: 2,
    }),
  });

  if (actorsRes.status >= 300) {
    throw new Error(`Failed to spawn actors (${actorsRes.status}): ${JSON.stringify(actorsRes.data)}`);
  }

  const { riders, restaurants, customers } = actorsRes.data;
  console.log(`✅ Spawned ${riders.length} riders, ${restaurants.length} restaurants, ${customers.length} customers`);

  // Keep riders moving & sending pings in the background
  const riderCoords = riders.map((_, i) => ({
    lat: 12.9716 + Math.sin(i) * 0.01,
    lng: 77.5946 + Math.cos(i) * 0.01,
  }));
  let stopPings = false;
  const pingLoop = (async () => {
    while (!stopPings) {
      await Promise.allSettled(
        riders.map((r, i) => {
          riderCoords[i].lat += (Math.random() - 0.5) * 0.001;
          riderCoords[i].lng += (Math.random() - 0.5) * 0.001;
          return reqJson(`/api/riders/${r.id}/location`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${r.token}` },
            body: JSON.stringify({ lat: riderCoords[i].lat, lng: riderCoords[i].lng, speed_kmh: 28 }),
          });
        }),
      );
      await new Promise((r) => setTimeout(r, 5000));
    }
  })();

  let created = 0;
  let paid = 0;
  let ready = 0;
  let failed = 0;

  // Create, pay, accept, and mark READY in controlled batches of 20
  const batchSize = 20;
  for (let start = 0; start < ORDERS; start += batchSize) {
    const end = Math.min(ORDERS, start + batchSize);
    await Promise.all(
      Array.from({ length: end - start }, async (_, offset) => {
        const idx = start + offset;
        const customer = customers[idx % customers.length];
        const restaurant = restaurants[idx % restaurants.length];
        const total = 199 + (idx % 5) * 50;

        const orderRes = await reqJson<{ id: string; total: number }>('/api/orders', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${customer.token}`,
            'Idempotency-Key': `sim-${t0}-${idx}`,
          },
          body: JSON.stringify({
            restaurant_id: restaurant.id,
            total,
            delivery_lat: 12.9716 + (Math.random() - 0.5) * 0.03,
            delivery_lng: 77.5946 + (Math.random() - 0.5) * 0.03,
          }),
        });
        if (orderRes.status !== 201) {
          failed++;
          return;
        }
        created++;

        const orderId = orderRes.data.id;
        const rawWebhook = JSON.stringify({
          id: `evt_sim_${t0}_${idx}`,
          type: 'payment.succeeded',
          data: { order_id: orderId, amount: orderRes.data.total },
        });
        const payRes = await reqJson('/api/payments/webhook', {
          method: 'POST',
          headers: { 'X-Signature': signWebhook(rawWebhook) },
          body: rawWebhook,
        });
        if (payRes.status !== 200) return;
        paid++;

        const accRes = await reqJson(`/api/orders/${orderId}/status`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${restaurant.token}` },
          body: JSON.stringify({ status: 'ACCEPTED' }),
        });
        if (accRes.status !== 200) return;

        const rdyRes = await reqJson(`/api/orders/${orderId}/status`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${restaurant.token}` },
          body: JSON.stringify({ status: 'READY' }),
        });
        if (rdyRes.status === 200) ready++;
      }),
    );
  }

  // Let async dispatch assign riders and have them accept offers
  let acceptedOffers = 0;
  for (let round = 0; round < 3; round++) {
    await new Promise((r) => setTimeout(r, 1500));
    await Promise.allSettled(
      riders.map(async (r) => {
        const offersRes = await reqJson<{ offers: Array<{ offer_id: string; order_id: string }> }>(
          `/api/riders/${r.id}/offers`,
          { headers: { Authorization: `Bearer ${r.token}` } },
        );
        for (const o of offersRes.data.offers || []) {
          const acc = await reqJson(`/api/riders/${r.id}/offers/${o.offer_id}/accept`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${r.token}` },
          });
          if (acc.status === 200) acceptedOffers++;
        }
      }),
    );
  }

  stopPings = true;
  await pingLoop;

  const overview = await reqJson<{
    metrics: { double_assignments: number; capacity_violations: number; avg_dispatch_sec: number };
  }>('/api/ops/overview');

  const elapsedSec = ((Date.now() - t0) / 1000).toFixed(1);
  console.log('\n📊 Simulation Summary');
  console.log(`   Elapsed:             ${elapsedSec}s`);
  console.log(`   Orders created:      ${created}/${ORDERS} (failed: ${failed})`);
  console.log(`   Payments succeeded:  ${paid}`);
  console.log(`   Marked READY:        ${ready}`);
  console.log(`   Offers accepted:     ${acceptedOffers}`);
  console.log(`   Double assignments:  ${overview.data.metrics?.double_assignments ?? 'unknown'}`);
  console.log(`   Capacity violations: ${overview.data.metrics?.capacity_violations ?? 'unknown'}`);
  console.log(`   Avg dispatch (s):    ${overview.data.metrics?.avg_dispatch_sec?.toFixed(2) ?? 'n/a'}`);

  if ((overview.data.metrics?.double_assignments ?? 0) > 0) {
    process.exitCode = 1;
    console.error('❌ Double assignment detected!');
  }
  if ((overview.data.metrics?.capacity_violations ?? 0) > 0) {
    process.exitCode = 1;
    console.error('❌ Capacity violation detected!');
  }
}

main().catch((err) => {
  console.error('Simulator failed:', err);
  process.exit(1);
});
