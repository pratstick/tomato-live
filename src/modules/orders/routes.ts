import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pool, withTx } from '../../db/pool.js';
import { requireAuth, requireRole } from '../../middleware/auth.js';
import { publishOrderEvent } from '../../redis/client.js';
import { AppError } from '../../utils/errors.js';
import { estimateEtaSeconds } from '../../utils/geo.js';
import { enqueueDispatch } from '../dispatch/queue.js';
import { computeZoneSurgeMultiplier } from '../dispatch/service.js';
import { assertLegalTransition, type OrderStatus } from './stateMachine.js';

const itemSchema = z.object({
  name: z.string().min(1),
  qty: z.number().int().min(1).max(50).default(1),
  price: z.number().min(0),
});

const createOrderSchema = z.object({
  restaurant_id: z.string().uuid(),
  items: z.array(itemSchema).min(1).optional(),
  total: z.number().positive().optional(),
  delivery_lat: z.number().min(-90).max(90).optional(),
  delivery_lng: z.number().min(-180).max(180).optional(),
  dropoff: z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }).optional(),
});

const statusUpdateSchema = z.object({
  status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
  reason: z.string().max(300).optional(),
});

function hashPayload(input: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(input)).digest('hex');
}

function formatOrder(row: Record<string, unknown>, events?: unknown[]) {
  const etaSeconds = estimateEtaSeconds({
    status: String(row.status),
    pickupLat: Number(row.pickup_lat),
    pickupLng: Number(row.pickup_lng),
    deliveryLat: Number(row.delivery_lat),
    deliveryLng: Number(row.delivery_lng),
    riderLat: row.rider_lat != null ? Number(row.rider_lat) : null,
    riderLng: row.rider_lng != null ? Number(row.rider_lng) : null,
    riderSpeedKmh: row.rider_speed_kmh != null ? Number(row.rider_speed_kmh) : null,
    surgeMultiplier: Number(row.surge_multiplier ?? 1),
  });

  return {
    id: row.id,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    rider_id: row.rider_id ?? null,
    status: row.status,
    payment_status: row.payment_status,
    items: row.items,
    subtotal: Number(row.subtotal),
    surge_multiplier: Number(row.surge_multiplier ?? 1),
    total: Number(row.total),
    pickup_lat: Number(row.pickup_lat),
    pickup_lng: Number(row.pickup_lng),
    delivery_lat: Number(row.delivery_lat),
    delivery_lng: Number(row.delivery_lng),
    eta_seconds: etaSeconds,
    delay_reason: row.delay_reason ?? null,
    cancel_reason: row.cancel_reason ?? null,
    ready_at: row.ready_at ?? null,
    assigned_at: row.assigned_at ?? null,
    picked_up_at: row.picked_up_at ?? null,
    delivered_at: row.delivered_at ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    ...(events ? { events } : {}),
  };
}

export async function orderRoutes(app: FastifyInstance) {
  /**
   * POST /api/orders (requires Idempotency-Key header)
   */
  app.post(
    '/api/orders',
    {
      preHandler: [requireRole('customer', 'admin')],
      schema: { tags: ['Orders'], summary: 'Create order (idempotent via Idempotency-Key header)' },
    },
    async (req, reply) => {
      const idempotencyKey = req.headers['idempotency-key'];
      if (typeof idempotencyKey !== 'string' || idempotencyKey.trim().length === 0) {
        throw new AppError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Missing Idempotency-Key header');
      }

      const body = createOrderSchema.parse(req.body);
      const user = req.authUser!;
      const scope = `orders:create:${user.sub}`;
      const reqHash = hashPayload(body);

      const response = await withTx(async (client) => {
        // Check idempotency key first (inside transaction)
        const existingKey = await client.query(
          'SELECT request_hash, response_status, response_body FROM idempotency_keys WHERE scope = $1 AND key = $2 FOR UPDATE',
          [scope, idempotencyKey.trim()],
        );

        if (existingKey.rowCount && existingKey.rowCount > 0) {
          const prev = existingKey.rows[0];
          if (prev.request_hash !== reqHash) {
            throw new AppError(
              409,
              'IDEMPOTENCY_KEY_REUSED',
              'Idempotency-Key was already used with a different request payload',
            );
          }
          return { status: prev.response_status as number, body: prev.response_body, replayed: true };
        }

        // Load restaurant coordinates
        const restRes = await client.query(
          'SELECT id, lat, lng FROM restaurants WHERE id = $1',
          [body.restaurant_id],
        );
        if (restRes.rowCount === 0) {
          throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant not found');
        }
        const rest = restRes.rows[0];

        const items = body.items ?? [{ name: 'Chef Special', qty: 1, price: body.total ?? 250 }];
        const subtotal = Number(
          (body.total ?? items.reduce((sum, i) => sum + i.price * i.qty, 0)).toFixed(2),
        );

        // Bonus: surge-aware pricing multiplier based on live demand/supply ratio
        const surgeMultiplier = await computeZoneSurgeMultiplier(Number(rest.lat), Number(rest.lng));
        // Keep exact total if caller explicitly passed `total` so payment webhook amount matches seamlessly
        const total = body.total != null ? Number(body.total.toFixed(2)) : Number((subtotal * surgeMultiplier).toFixed(2));

        const deliveryLat = body.delivery_lat ?? body.dropoff?.lat ?? Number(rest.lat) + 0.015;
        const deliveryLng = body.delivery_lng ?? body.dropoff?.lng ?? Number(rest.lng) + 0.015;

        const { rows: [order] } = await client.query(
          `INSERT INTO orders (
             customer_id, restaurant_id, status, items, subtotal, surge_multiplier, total,
             pickup_lat, pickup_lng, delivery_lat, delivery_lng, payment_status
           ) VALUES ($1,$2,'PLACED',$3,$4,$5,$6,$7,$8,$9,$10,'PENDING')
           RETURNING *`,
          [
            user.sub,
            rest.id,
            JSON.stringify(items),
            subtotal,
            surgeMultiplier,
            total,
            rest.lat,
            rest.lng,
            deliveryLat,
            deliveryLng,
          ],
        );

        await client.query(
          `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, metadata)
           VALUES ($1, NULL, 'PLACED', $2, $3, $4)`,
          [order.id, user.sub, user.role, JSON.stringify({ total, surge_multiplier: surgeMultiplier })],
        );

        const formatted = formatOrder(order);

        await client.query(
          `INSERT INTO idempotency_keys (scope, key, request_hash, response_status, response_body)
           VALUES ($1, $2, $3, 201, $4)`,
          [scope, idempotencyKey.trim(), reqHash, JSON.stringify(formatted)],
        );

        return { status: 201, body: formatted, replayed: false };
      });

      if (response.replayed) reply.header('X-Idempotent-Replay', 'true');
      return reply.status(response.status).send(response.body);
    },
  );

  /**
   * GET /api/orders (admin/ops listing for the Live Ops UI)
   */
  app.get(
    '/api/orders',
    { preHandler: [requireAuth], schema: { tags: ['Orders'], summary: 'List recent orders (scoped by role)' } },
    async (req) => {
      const user = req.authUser!;
      let query = `
        SELECT o.*, ri.last_lat AS rider_lat, ri.last_lng AS rider_lng, ri.last_speed_kmh AS rider_speed_kmh
        FROM orders o
        LEFT JOIN riders ri ON ri.id = o.rider_id
      `;
      const params: unknown[] = [];

      if (user.role === 'customer') {
        query += ' WHERE o.customer_id = $1';
        params.push(user.sub);
      } else if (user.role === 'restaurant') {
        query += ' WHERE o.restaurant_id = $1';
        params.push(user.restaurant_id ?? user.sub);
      } else if (user.role === 'rider') {
        query += ' WHERE o.rider_id = $1';
        params.push(user.rider_id ?? user.sub);
      }

      query += ' ORDER BY o.created_at DESC LIMIT 100';
      const { rows } = await pool.query(query, params);
      return { orders: rows.map((r) => formatOrder(r)) };
    },
  );

  /**
   * GET /api/orders/:id
   */
  app.get<{ Params: { id: string } }>(
    '/api/orders/:id',
    { preHandler: [requireAuth], schema: { tags: ['Orders'], summary: 'Get order details with ETA and event history' } },
    async (req) => {
      const orderId = z.string().uuid().parse(req.params.id);
      const { rows: [order] } = await pool.query(
        `SELECT o.*, ri.last_lat AS rider_lat, ri.last_lng AS rider_lng, ri.last_speed_kmh AS rider_speed_kmh
         FROM orders o
         LEFT JOIN riders ri ON ri.id = o.rider_id
         WHERE o.id = $1`,
        [orderId],
      );

      if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');

      const user = req.authUser!;
      const allowed =
        user.role === 'admin' ||
        order.customer_id === user.sub ||
        order.restaurant_id === user.restaurant_id ||
        order.rider_id === user.rider_id;
      if (!allowed) throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order');

      const { rows: events } = await pool.query(
        'SELECT from_status, to_status, actor_role, metadata, created_at FROM order_events WHERE order_id = $1 ORDER BY created_at ASC',
        [orderId],
      );

      return formatOrder(order, events);
    },
  );

  /**
   * POST /api/orders/:id/status
   */
  app.post<{ Params: { id: string } }>(
    '/api/orders/:id/status',
    { preHandler: [requireAuth], schema: { tags: ['Orders'], summary: 'Transition order status (strict state machine)' } },
    async (req) => {
      const orderId = z.string().uuid().parse(req.params.id);
      const body = statusUpdateSchema.parse(req.body);
      const user = req.authUser!;

      const { updated, prevStatus, shouldDispatch } = await withTx(async (client) => {
        const { rows: [order] } = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
        if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');

        // Ownership checks (admin bypasses)
        if (user.role === 'customer' && order.customer_id !== user.sub) {
          throw new AppError(403, 'FORBIDDEN', 'Not your order');
        }
        if (user.role === 'restaurant' && user.restaurant_id && order.restaurant_id !== user.restaurant_id) {
          throw new AppError(403, 'FORBIDDEN', 'Not your restaurant order');
        }
        if (user.role === 'rider' && order.rider_id !== user.rider_id) {
          throw new AppError(403, 'FORBIDDEN', 'You are not assigned to this order');
        }

        const fromStatus = order.status as OrderStatus;
        assertLegalTransition(fromStatus, body.status, user.role, order.payment_status);

        // Build timestamp updates cleanly
        const setParts: string[] = ['status = $2', 'updated_at = NOW()'];
        const values: unknown[] = [orderId, body.status];

        if (body.status === 'READY') setParts.push('ready_at = NOW()');
        if (body.status === 'PICKED_UP') setParts.push('picked_up_at = NOW()');
        if (body.status === 'DELIVERED') setParts.push('delivered_at = NOW()');
        if (body.status === 'CANCELLED' && body.reason) {
          values.push(body.reason);
          setParts.push(`cancel_reason = $${values.length}`);
        }

        const { rows: [next] } = await client.query(
          `UPDATE orders SET ${setParts.join(', ')} WHERE id = $1 RETURNING *`,
          values,
        );

        // Free rider capacity atomically when order completes or is cancelled
        if ((body.status === 'DELIVERED' || body.status === 'CANCELLED') && order.rider_id) {
          const assignmentStatus = body.status === 'DELIVERED' ? 'COMPLETED' : 'CANCELLED';
          const closed = await client.query(
            `UPDATE order_assignments SET status = $2, completed_at = NOW()
             WHERE order_id = $1 AND status = 'ACTIVE'
             RETURNING rider_id`,
            [orderId, assignmentStatus],
          );
          if (closed.rowCount && closed.rowCount > 0) {
            await client.query(
              `UPDATE riders
               SET active_load = GREATEST(active_load - 1, 0),
                   status = CASE WHEN active_load - 1 <= 0 AND last_seen_at > NOW() - INTERVAL '60 seconds' THEN 'ONLINE' ELSE status END
               WHERE id = $1`,
              [order.rider_id],
            );
          }
        }

        // Supersede any pending offers if order is cancelled
        if (body.status === 'CANCELLED') {
          await client.query(
            `UPDATE dispatch_offers SET status = 'SUPERSEDED', responded_at = NOW()
             WHERE order_id = $1 AND status = 'PENDING'`,
            [orderId],
          );
        }

        await client.query(
          `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, metadata)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [orderId, fromStatus, body.status, user.sub, user.role, JSON.stringify({ reason: body.reason ?? null })],
        );

        return { updated: next, prevStatus: fromStatus, shouldDispatch: body.status === 'READY' && !next.rider_id };
      });

      // Publish live SSE status event
      await publishOrderEvent(orderId, {
        type: 'status',
        payload: { from: prevStatus, status: updated.status, order_id: orderId },
      });

      // M4: ALWAYS trigger dispatch asynchronously via queue — NEVER inline in the HTTP request!
      if (shouldDispatch) {
        const host = req.headers.host;
        void enqueueDispatch({ orderId, attempt: 1, excludedRiderIds: [] }, host);
      }

      return formatOrder(updated);
    },
  );
}
