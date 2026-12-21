import { env } from '../../config/env.js';
import { pool, withTx } from '../../db/pool.js';
import { publishOrderEvent } from '../../redis/client.js';
import { AppError } from '../../utils/errors.js';
import { haversineKm } from '../../utils/geo.js';
import { findNearbyOnlineRiders } from '../locations/service.js';
import { enqueueDispatch, enqueueOfferTimeout, type DispatchJob, type OfferTimeoutJob } from './queue.js';

/**
 * Bonus: Surge-aware zone multiplier based on live demand/supply ratio.
 * Returns 1.00 normally, scaling smoothly up to 1.50x when ready orders outnumber free riders.
 */
export async function computeZoneSurgeMultiplier(lat: number, lng: number): Promise<number> {
  try {
    const [{ rows: [demand] }, nearby] = await Promise.all([
      pool.query(`SELECT COUNT(*)::int AS cnt FROM orders WHERE status IN ('ACCEPTED', 'READY') AND rider_id IS NULL`),
      findNearbyOnlineRiders(lat, lng, env.DISPATCH_BASE_RADIUS_KM * 2, 50),
    ]);
    const freeRiders = Math.max(1, nearby.length);
    const ratio = (demand?.cnt ?? 0) / freeRiders;
    if (ratio <= 1.0) return 1.0;
    if (ratio <= 2.0) return 1.15;
    if (ratio <= 3.0) return 1.3;
    return 1.5;
  } catch {
    return 1.0;
  }
}

/**
 * Core async dispatch worker logic.
 * Finds the best available nearby rider (supporting 2-order batching + surge radius expansion)
 * and atomically creates ONE pending offer with a 30s expiration timer.
 */
export async function runDispatchJob(job: DispatchJob, requestHost?: string): Promise<void> {
  const { rows: [order] } = await pool.query('SELECT * FROM orders WHERE id = $1', [job.orderId]);
  if (!order || order.status !== 'READY' || order.rider_id) {
    return; // Order was already assigned, picked up, or cancelled
  }

  // Skip if an unexpired PENDING offer already exists
  const existing = await pool.query(
    `SELECT id FROM dispatch_offers WHERE order_id = $1 AND status = 'PENDING' AND expires_at > NOW()`,
    [order.id],
  );
  if (existing.rowCount && existing.rowCount > 0) return;

  const pickupLat = Number(order.pickup_lat);
  const pickupLng = Number(order.pickup_lng);
  const deliveryLat = Number(order.delivery_lat);
  const deliveryLng = Number(order.delivery_lng);

  const surge = await computeZoneSurgeMultiplier(pickupLat, pickupLng);
  // Surge expands search radius automatically to find available riders faster
  const radii = surge > 1.2
    ? [env.DISPATCH_BASE_RADIUS_KM * 1.5, env.DISPATCH_MAX_RADIUS_KM]
    : [env.DISPATCH_BASE_RADIUS_KM, env.DISPATCH_BASE_RADIUS_KM * 2, env.DISPATCH_MAX_RADIUS_KM];

  const excludedSet = new Set(job.excludedRiderIds);
  let chosen: { riderId: string; distanceKm: number; isBatched: boolean } | null = null;

  for (const radiusKm of radii) {
    const nearby = await findNearbyOnlineRiders(pickupLat, pickupLng, radiusKm, 40);
    const candidateIds = nearby.map((r) => r.riderId).filter((id) => !excludedSet.has(id));
    if (candidateIds.length === 0) continue;

    // Load capacity, active load, and any current active order for route batching
    const { rows: riderRows } = await pool.query(
      `SELECT r.id, r.capacity, r.active_load,
              ao.pickup_lat AS active_pickup_lat, ao.pickup_lng AS active_pickup_lng,
              ao.delivery_lat AS active_delivery_lat, ao.delivery_lng AS active_delivery_lng
       FROM riders r
       LEFT JOIN LATERAL (
         SELECT o.pickup_lat, o.pickup_lng, o.delivery_lat, o.delivery_lng
         FROM order_assignments oa
         JOIN orders o ON o.id = oa.order_id
         WHERE oa.rider_id = r.id AND oa.status = 'ACTIVE'
         LIMIT 1
       ) ao ON TRUE
       WHERE r.id = ANY($1::uuid[]) AND r.active_load < r.capacity`,
      [candidateIds],
    );

    const byId = new Map(riderRows.map((r) => [r.id as string, r]));
    const scored: Array<{ riderId: string; distanceKm: number; isBatched: boolean; score: number }> = [];

    for (const c of nearby) {
      const row = byId.get(c.riderId);
      if (!row) continue;

      let isBatched = false;
      let score = c.distanceKm;

      // Bonus: Batching up to 2 orders on one route if pickup/dropoff are nearby
      if (row.active_load > 0 && row.active_pickup_lat != null) {
        const pickupDetour = haversineKm(
          Number(row.active_pickup_lat),
          Number(row.active_pickup_lng),
          pickupLat,
          pickupLng,
        );
        const dropoffDetour = haversineKm(
          Number(row.active_delivery_lat),
          Number(row.active_delivery_lng),
          deliveryLat,
          deliveryLng,
        );
        if (pickupDetour <= env.BATCH_MAX_DETOUR_KM && dropoffDetour <= env.BATCH_MAX_DETOUR_KM) {
          isBatched = true;
          score = c.distanceKm * 0.85; // slight route-affinity preference
        } else {
          continue; // skip rider whose current route is going the wrong way
        }
      }

      scored.push({ riderId: c.riderId, distanceKm: c.distanceKm, isBatched, score });
    }

    if (scored.length > 0) {
      scored.sort((a, b) => a.score - b.score);
      chosen = scored[0];
      break;
    }
  }

  if (!chosen) {
    // Classify delay reason for ops & AI support
    await pool.query(
      `UPDATE orders SET delay_reason = 'NO_RIDER_AVAILABLE', updated_at = NOW() WHERE id = $1`,
      [order.id],
    );
    return;
  }

  // Insert offer atomically (partial unique index uniq_pending_offer_per_order prevents duplicates)
  let createdOffer: { id: string; expires_at: string } | null = null;
  try {
    const { rows: [offer] } = await pool.query(
      `INSERT INTO dispatch_offers (
         order_id, rider_id, status, attempt_number, distance_km, is_batched, surge_multiplier, expires_at
       ) VALUES ($1, $2, 'PENDING', $3, $4, $5, $6, NOW() + ($7 || ' seconds')::interval)
       RETURNING id, expires_at`,
      [order.id, chosen.riderId, job.attempt, chosen.distanceKm, chosen.isBatched, surge, env.OFFER_TIMEOUT_SEC],
    );
    createdOffer = offer;
  } catch (err) {
    const pgErr = err as { code?: string };
    if (pgErr.code === '23505') return; // another concurrent worker already created a pending offer
    throw err;
  }

  if (!createdOffer) return;

  await publishOrderEvent(order.id, {
    type: 'offer_sent',
    payload: {
      order_id: order.id,
      offer_id: createdOffer.id,
      rider_id: chosen.riderId,
      distance_km: Number(chosen.distanceKm.toFixed(2)),
      is_batched: chosen.isBatched,
      expires_at: createdOffer.expires_at,
    },
  });

  // Schedule 30-second timeout escalation to the next rider
  await enqueueOfferTimeout(
    {
      offerId: createdOffer.id,
      orderId: order.id,
      riderId: chosen.riderId,
      attempt: job.attempt,
      excludedRiderIds: [...job.excludedRiderIds, chosen.riderId],
    },
    env.OFFER_TIMEOUT_SEC,
    requestHost,
  );
}

/**
 * Fires after OFFER_TIMEOUT_SEC (30s).
 * If offer is still PENDING, marks it EXPIRED and dispatches to the next nearest rider.
 */
export async function runOfferTimeoutJob(job: OfferTimeoutJob, requestHost?: string): Promise<void> {
  const expired = await pool.query(
    `UPDATE dispatch_offers
     SET status = 'EXPIRED', responded_at = NOW()
     WHERE id = $1 AND status = 'PENDING' AND expires_at <= NOW()
     RETURNING id`,
    [job.offerId],
  );

  if (!expired.rowCount || expired.rowCount === 0) return; // already accepted/superseded

  await pool.query(
    `UPDATE orders SET delay_reason = 'OFFER_TIMEOUT_RETRY', updated_at = NOW()
     WHERE id = $1 AND rider_id IS NULL AND status = 'READY'`,
    [job.orderId],
  );

  await enqueueDispatch(
    {
      orderId: job.orderId,
      attempt: job.attempt + 1,
      excludedRiderIds: job.excludedRiderIds,
    },
    requestHost,
  );
}

/**
 * Bulletproof offer acceptance inside ONE PostgreSQL transaction:
 * 1. Lock order row FOR UPDATE
 * 2. Lock rider row FOR UPDATE
 * 3. Atomically flip offer PENDING -> ACCEPTED only if expires_at > NOW()
 * 4. Verify order.rider_id IS NULL and order.status === 'READY'
 * 5. Verify rider.active_load < rider.capacity
 * 6. Insert active assignment (guarded by partial unique index uniq_active_assignment_per_order)
 * 7. Increment rider.active_load and assign order.rider_id
 */
export async function acceptDispatchOffer(riderId: string, offerId: string) {
  const result = await withTx(async (client) => {
    const { rows: [offerLookup] } = await client.query(
      'SELECT order_id, rider_id FROM dispatch_offers WHERE id = $1',
      [offerId],
    );
    if (!offerLookup) throw new AppError(404, 'OFFER_NOT_FOUND', 'Offer not found');
    if (offerLookup.rider_id !== riderId) {
      throw new AppError(403, 'FORBIDDEN', 'This offer belongs to another rider');
    }

    // Lock order and rider in deterministic order to avoid deadlocks
    const { rows: [order] } = await client.query(
      'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
      [offerLookup.order_id],
    );
    const { rows: [rider] } = await client.query(
      'SELECT * FROM riders WHERE id = $1 FOR UPDATE',
      [riderId],
    );

    if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    if (!rider) throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider not found');

    if (order.rider_id) {
      throw new AppError(409, 'ORDER_ALREADY_ASSIGNED', 'Order has already been assigned to a rider');
    }
    if (order.status !== 'READY') {
      throw new AppError(409, 'ORDER_NOT_READY', `Order is ${order.status}, cannot accept offer`);
    }

    if (rider.active_load >= rider.capacity) {
      throw new AppError(409, 'RIDER_AT_CAPACITY', 'Rider is already at maximum active order capacity', {
        capacity: rider.capacity,
        active_load: rider.active_load,
      });
    }

    // Conditional state transition: rejects late acceptances even before the timeout job runs!
    const { rows: [accepted] } = await client.query(
      `UPDATE dispatch_offers
       SET status = 'ACCEPTED', responded_at = NOW()
       WHERE id = $1 AND rider_id = $2 AND order_id = $3
         AND status = 'PENDING' AND expires_at > NOW()
       RETURNING *`,
      [offerId, riderId, order.id],
    );

    if (!accepted) {
      throw new AppError(409, 'OFFER_EXPIRED', 'Offer is expired or no longer pending');
    }

    await client.query(
      `INSERT INTO order_assignments (order_id, rider_id, status, is_batched)
       VALUES ($1, $2, 'ACTIVE', $3)`,
      [order.id, riderId, accepted.is_batched],
    );

    await client.query(
      `UPDATE orders
       SET rider_id = $2, assigned_at = NOW(), delay_reason = NULL, updated_at = NOW()
       WHERE id = $1`,
      [order.id, riderId],
    );

    await client.query(
      `UPDATE riders
       SET active_load = active_load + 1, status = 'BUSY'
       WHERE id = $1`,
      [riderId],
    );

    await client.query(
      `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, metadata)
       VALUES ($1, 'READY', 'RIDER_ASSIGNED', $2, 'rider', $3)`,
      [
        order.id,
        riderId,
        JSON.stringify({ offer_id: offerId, is_batched: accepted.is_batched }),
      ],
    );

    return {
      order_id: order.id,
      offer_id: offerId,
      rider_id: riderId,
      is_batched: accepted.is_batched,
      active_load: rider.active_load + 1,
      capacity: rider.capacity,
    };
  });

  await publishOrderEvent(result.order_id, {
    type: 'rider_assigned',
    payload: result,
  });

  return result;
}
