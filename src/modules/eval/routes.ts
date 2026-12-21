import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { withTx } from '../../db/pool.js';
import { signToken } from '../../middleware/auth.js';
import { AppError } from '../../utils/errors.js';
import { recordRiderLocation } from '../locations/service.js';

const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(1),
  restaurants: z.number().int().min(0).max(100).default(1),
  customers: z.number().int().min(0).max(500).default(1),
  near: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
  rider_capacity: z.number().int().min(1).max(10).default(2),
});

export async function evalRoutes(app: FastifyInstance) {
  /**
   * Exact automated evaluation hook:
   * POST /api/eval/actors
   * Body: { riders, restaurants, customers, near: { lat, lng }, rider_capacity }
   * Returns: { riders: [{ id, token, capacity }], restaurants: [{ id, token }], customers: [{ id, token }] }
   */
  app.post(
    '/api/eval/actors',
    { schema: { tags: ['Eval'], summary: 'Create test actors (gated by ENABLE_EVAL_HOOKS env flag)' } },
    async (req, reply) => {
      if (!env.ENABLE_EVAL_HOOKS) {
        throw new AppError(404, 'EVAL_DISABLED', 'Eval hooks are disabled on this deployment');
      }

      const body = evalActorsSchema.parse(req.body);
      const created = await withTx(async (client) => {
        const riders: Array<{ id: string; token: string; capacity: number; lat: number; lng: number }> = [];
        const restaurants: Array<{ id: string; token: string; lat: number; lng: number }> = [];
        const customers: Array<{ id: string; token: string }> = [];

        for (let i = 0; i < body.riders; i++) {
          // Small deterministic spread (~200–800m) near `near` so riders are immediately discoverable
          const angle = (i / Math.max(1, body.riders)) * Math.PI * 2;
          const radiusDeg = 0.002 + (i % 5) * 0.0012;
          const lat = body.near.lat + Math.sin(angle) * radiusDeg;
          const lng = body.near.lng + Math.cos(angle) * radiusDeg;

          const { rows: [user] } = await client.query(
            `INSERT INTO users (role, name) VALUES ('rider', $1) RETURNING id`,
            [`Eval Rider ${i + 1}`],
          );
          const { rows: [rider] } = await client.query(
            `INSERT INTO riders (user_id, capacity, active_load, status, last_lat, last_lng, last_seen_at)
             VALUES ($1, $2, 0, 'ONLINE', $3, $4, NOW())
             RETURNING id, capacity`,
            [user.id, body.rider_capacity, lat, lng],
          );

          const token = signToken({ sub: user.id, role: 'rider', rider_id: rider.id });
          riders.push({ id: rider.id, token, capacity: rider.capacity, lat, lng });
        }

        for (let i = 0; i < body.restaurants; i++) {
          const offset = (i - Math.floor(body.restaurants / 2)) * 0.0015;
          const lat = body.near.lat + offset;
          const lng = body.near.lng - offset;

          const { rows: [user] } = await client.query(
            `INSERT INTO users (role, name) VALUES ('restaurant', $1) RETURNING id`,
            [`Eval Restaurant ${i + 1}`],
          );
          const { rows: [rest] } = await client.query(
            `INSERT INTO restaurants (owner_user_id, name, lat, lng)
             VALUES ($1, $2, $3, $4) RETURNING id`,
            [user.id, `Eval Kitchen ${i + 1}`, lat, lng],
          );

          const token = signToken({ sub: user.id, role: 'restaurant', restaurant_id: rest.id });
          restaurants.push({ id: rest.id, token, lat, lng });
        }

        for (let i = 0; i < body.customers; i++) {
          const { rows: [user] } = await client.query(
            `INSERT INTO users (role, name) VALUES ('customer', $1) RETURNING id`,
            [`Eval Customer ${i + 1}`],
          );
          const token = signToken({ sub: user.id, role: 'customer' });
          customers.push({ id: user.id, token });
        }

        return { riders, restaurants, customers };
      });

      // Seed Redis GEO positions in parallel so spawned riders are immediately online
      await Promise.all(
        created.riders.map((r) =>
          recordRiderLocation(r.id, r.lat, r.lng, { skipDbUpdate: true, skipOrderBroadcast: true }),
        ),
      );

      return reply.status(201).send({
        riders: created.riders.map(({ id, token, capacity }) => ({ id, token, capacity })),
        restaurants: created.restaurants.map(({ id, token }) => ({ id, token })),
        customers: created.customers,
      });
    },
  );
}
