import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { pool } from '../../db/pool.js';
import { requireAuth } from '../../middleware/auth.js';
import { readOrderEvents } from '../../redis/client.js';
import { AppError } from '../../utils/errors.js';
import { estimateEtaSeconds } from '../../utils/geo.js';
import { getRiderLiveState } from '../locations/service.js';

function formatSse(event: string, data: unknown, id?: string): string {
  const lines: string[] = [];
  if (id) lines.push(`id: ${id}`);
  lines.push(`event: ${event}`);
  lines.push(`data: ${JSON.stringify(data)}`);
  return `${lines.join('\n')}\n\n`;
}

export async function trackingRoutes(app: FastifyInstance) {
  /**
   * GET /api/orders/:id/track (SSE live stream)
   * Serverless-friendly: streams from Redis Stream (no leaked TCP Pub/Sub connections),
   * sends immediate snapshot, heartbeats every 10s, and retry: 1500 for seamless reconnects.
   */
  app.get<{ Params: { id: string } }>(
    '/api/orders/:id/track',
    {
      preHandler: [requireAuth],
      schema: { tags: ['Tracking'], summary: 'Live SSE stream of order status, rider location, and ETA' },
    },
    async (req, reply) => {
      const orderId = z.string().uuid().parse(req.params.id);
      const { rows: [order] } = await pool.query('SELECT * FROM orders WHERE id = $1', [orderId]);
      if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');

      const user = req.authUser!;
      const allowed =
        user.role === 'admin' ||
        order.customer_id === user.sub ||
        order.restaurant_id === user.restaurant_id ||
        order.rider_id === user.rider_id;
      if (!allowed) throw new AppError(403, 'FORBIDDEN', 'You do not have access to track this order');

      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      reply.raw.write('retry: 1500\n\n');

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

      reply.raw.write(
        formatSse('snapshot', {
          order_id: order.id,
          status: order.status,
          payment_status: order.payment_status,
          rider_id: order.rider_id,
          rider_location: riderLive?.lat != null ? riderLive : null,
          pickup: { lat: Number(order.pickup_lat), lng: Number(order.pickup_lng) },
          delivery: { lat: Number(order.delivery_lat), lng: Number(order.delivery_lng) },
          eta_seconds: etaSeconds,
          delay_reason: order.delay_reason ?? null,
          ts: new Date().toISOString(),
        }),
      );

      let lastEventId =
        (req.headers['last-event-id'] as string | undefined) ||
        ((req.query as Record<string, string>)?.lastEventId ?? '0');

      let closed = false;
      req.raw.on('close', () => {
        closed = true;
      });

      const deadline = Date.now() + 50_000; // close cleanly before Vercel 60s limit; client auto-reconnects
      let lastHeartbeat = Date.now();

      while (!closed && Date.now() < deadline) {
        try {
          const events = await readOrderEvents(orderId, lastEventId);
          for (const item of events) {
            lastEventId = item.id;
            reply.raw.write(formatSse(item.event.type, item.event.payload, item.id));
          }
        } catch {
          // Keep stream alive during transient Redis blips
        }

        if (Date.now() - lastHeartbeat >= 10_000) {
          reply.raw.write(': heartbeat\n\n');
          lastHeartbeat = Date.now();
        }

        await new Promise((r) => setTimeout(r, 1500));
      }

      if (!closed) reply.raw.end();
      return reply;
    },
  );

  /**
   * GET /api/ops/overview (powers the sleek Live Ops Console UI at /)
   */
  app.get(
    '/api/ops/overview',
    { schema: { tags: ['Ops'], summary: 'Live metrics snapshot for the ops command center' } },
    async () => {
      const [orderCounts, riderStats, integrity, recentOrders, activeRiders, restaurants] = await Promise.all([
        pool.query(`
          SELECT
            COUNT(*) FILTER (WHERE status NOT IN ('DELIVERED','CANCELLED'))::int AS active_orders,
            COUNT(*) FILTER (WHERE status = 'READY' AND rider_id IS NULL)::int AS awaiting_dispatch,
            COUNT(*) FILTER (WHERE status = 'DELIVERED')::int AS delivered_orders,
            COUNT(*)::int AS total_orders,
            COALESCE(AVG(EXTRACT(EPOCH FROM (assigned_at - ready_at))) FILTER (WHERE assigned_at IS NOT NULL AND ready_at IS NOT NULL), 0)::float AS avg_dispatch_sec,
            COALESCE(MAX(surge_multiplier), 1.0)::float AS peak_surge
          FROM orders
        `),
        pool.query(`
          SELECT
            COUNT(*) FILTER (WHERE last_seen_at > NOW() - ($1 || ' seconds')::interval)::int AS online_riders,
            COUNT(*)::int AS total_riders
          FROM riders
        `, [env.RIDER_OFFLINE_SEC]),
        pool.query(`
          SELECT
            (SELECT COUNT(*)::int FROM (
               SELECT order_id FROM order_assignments WHERE status = 'ACTIVE'
               GROUP BY order_id HAVING COUNT(*) > 1
             ) d) AS double_assignments,
            (SELECT COUNT(*)::int FROM riders WHERE active_load > capacity) AS capacity_violations
        `),
        pool.query(`
          SELECT o.id, o.status, o.payment_status, o.total, o.rider_id, o.restaurant_id,
                 o.pickup_lat, o.pickup_lng, o.delivery_lat, o.delivery_lng,
                 o.delay_reason, o.surge_multiplier, o.created_at,
                 r.name AS restaurant_name,
                 ri.last_lat AS rider_lat, ri.last_lng AS rider_lng, ri.last_speed_kmh AS rider_speed_kmh
          FROM orders o
          LEFT JOIN restaurants r ON r.id = o.restaurant_id
          LEFT JOIN riders ri ON ri.id = o.rider_id
          ORDER BY o.created_at DESC LIMIT 25
        `),
        pool.query(`
          SELECT id, capacity, active_load, last_lat, last_lng, last_speed_kmh, last_seen_at,
                 CASE WHEN last_seen_at > NOW() - ($1 || ' seconds')::interval
                      THEN CASE WHEN active_load > 0 THEN 'BUSY' ELSE 'ONLINE' END
                      ELSE 'OFFLINE'
                 END AS status
          FROM riders
          WHERE last_lat IS NOT NULL AND last_lng IS NOT NULL
          ORDER BY last_seen_at DESC NULLS LAST LIMIT 150
        `, [env.RIDER_OFFLINE_SEC]),
        pool.query(`SELECT id, name, lat, lng FROM restaurants ORDER BY created_at DESC LIMIT 50`),
      ]);

      return {
        metrics: {
          ...orderCounts.rows[0],
          ...riderStats.rows[0],
          ...integrity.rows[0],
        },
        orders: recentOrders.rows.map((o) => ({
          ...o,
          total: Number(o.total),
          surge_multiplier: Number(o.surge_multiplier),
          eta_seconds: estimateEtaSeconds({
            status: o.status,
            pickupLat: Number(o.pickup_lat),
            pickupLng: Number(o.pickup_lng),
            deliveryLat: Number(o.delivery_lat),
            deliveryLng: Number(o.delivery_lng),
            riderLat: o.rider_lat != null ? Number(o.rider_lat) : null,
            riderLng: o.rider_lng != null ? Number(o.rider_lng) : null,
            riderSpeedKmh: o.rider_speed_kmh != null ? Number(o.rider_speed_kmh) : null,
            surgeMultiplier: Number(o.surge_multiplier ?? 1),
          }),
        })),
        riders: activeRiders.rows,
        restaurants: restaurants.rows,
      };
    },
  );
}
