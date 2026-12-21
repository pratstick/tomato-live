import { pool } from '../../db/pool.js';
import { estimateEtaSeconds } from '../../utils/geo.js';
import { getRiderLiveState } from '../locations/service.js';

export type DelayReason =
  | 'NONE'
  | 'PAYMENT_PENDING'
  | 'RESTAURANT_PREP_DELAY'
  | 'NO_RIDER_AVAILABLE'
  | 'OFFER_TIMEOUT_RETRY'
  | 'RIDER_OFFLINE'
  | 'RIDER_TRANSIT_DELAY'
  | 'CANCELLED';

/**
 * Real database-backed tools for the Gemini AI Support agent.
 * The model MUST cite these tool outputs — it can never invent an order status.
 */
export async function toolGetOrder(orderId: string) {
  const { rows: [order] } = await pool.query(
    `SELECT o.id, o.customer_id, o.restaurant_id, o.rider_id, o.status, o.payment_status,
            o.total, o.surge_multiplier, o.delay_reason, o.cancel_reason,
            o.pickup_lat, o.pickup_lng, o.delivery_lat, o.delivery_lng,
            o.ready_at, o.assigned_at, o.picked_up_at, o.delivered_at, o.created_at, o.updated_at,
            r.name AS restaurant_name
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.id = $1`,
    [orderId],
  );
  if (!order) return { found: false, order_id: orderId };

  const riderLive = order.rider_id ? await getRiderLiveState(order.rider_id) : null;
  const etaSeconds = estimateEtaSeconds({
    status: order.status,
    pickupLat: Number(order.pickup_lat),
    pickupLng: Number(order.pickup_lng),
    deliveryLat: Number(order.delivery_lat),
    deliveryLng: Number(order.delivery_lng),
    riderLat: riderLive?.lat ?? null,
    riderLng: riderLive?.lng ?? null,
    riderSpeedKmh: riderLive?.speed_kmh ?? null,
    surgeMultiplier: Number(order.surge_multiplier ?? 1),
  });

  return {
    found: true,
    ...order,
    total: Number(order.total),
    eta_seconds: etaSeconds,
    rider_online: riderLive?.online ?? null,
    rider_location: riderLive?.lat != null ? { lat: riderLive.lat, lng: riderLive.lng } : null,
  };
}

export async function toolGetOrderEvents(orderId: string) {
  const { rows } = await pool.query(
    `SELECT from_status, to_status, actor_role, metadata, created_at
     FROM order_events WHERE order_id = $1 ORDER BY created_at ASC LIMIT 30`,
    [orderId],
  );
  return { order_id: orderId, events: rows };
}

export async function toolClassifyDelay(orderId: string): Promise<{
  delay_reason: DelayReason;
  explanation: string;
  age_minutes: number;
}> {
  const order = await toolGetOrder(orderId);
  if (!order.found) {
    return { delay_reason: 'NONE', explanation: 'Order not found.', age_minutes: 0 };
  }

  const now = Date.now();
  const createdMs = new Date(String(order.created_at)).getTime();
  const ageMinutes = Math.round(((now - createdMs) / 60_000) * 10) / 10;

  let reason: DelayReason = 'NONE';
  let explanation = 'Order is progressing normally.';

  if (order.status === 'CANCELLED') {
    reason = 'CANCELLED';
    explanation = order.cancel_reason
      ? `Order was cancelled: ${order.cancel_reason}.`
      : 'Order was cancelled.';
  } else if (order.status === 'DELIVERED') {
    reason = 'NONE';
    explanation = 'Order has already been delivered.';
  } else if (order.status === 'PLACED' && order.payment_status !== 'SUCCEEDED') {
    reason = 'PAYMENT_PENDING';
    explanation = 'Payment has not succeeded yet, so the restaurant cannot accept the order.';
  } else if (order.status === 'ACCEPTED' && ageMinutes > 10) {
    reason = 'RESTAURANT_PREP_DELAY';
    explanation = `Restaurant is still preparing the order (${ageMinutes} mins elapsed since placement).`;
  } else if (order.status === 'READY' && !order.rider_id) {
    if (order.delay_reason === 'OFFER_TIMEOUT_RETRY') {
      reason = 'OFFER_TIMEOUT_RETRY';
      explanation = 'Previous rider offer timed out after 30s; reassigning to the next nearest rider.';
    } else {
      reason = 'NO_RIDER_AVAILABLE';
      explanation = 'Order is ready at the restaurant, searching for an available nearby rider.';
    }
  } else if (order.rider_id && order.rider_online === false) {
    reason = 'RIDER_OFFLINE';
    explanation = 'Assigned rider has not sent a GPS ping in the last 60 seconds.';
  } else if (order.status === 'PICKED_UP' && order.picked_up_at) {
    const transitMins = (now - new Date(String(order.picked_up_at)).getTime()) / 60_000;
    if (transitMins > 20) {
      reason = 'RIDER_TRANSIT_DELAY';
      explanation = `Rider picked up the order ${Math.round(transitMins)} mins ago and is still in transit.`;
    }
  }

  // Persist classification for ops dashboard visibility
  if (order.status !== 'DELIVERED') {
    await pool.query(
      `UPDATE orders SET delay_reason = $2 WHERE id = $1`,
      [orderId, reason === 'NONE' ? null : reason],
    );
  }

  return { delay_reason: reason, explanation, age_minutes: ageMinutes };
}
