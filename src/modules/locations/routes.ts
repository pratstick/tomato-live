import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { pool } from '../../db/pool.js';
import { requireRole } from '../../middleware/auth.js';
import { AppError } from '../../utils/errors.js';
import { findNearbyOnlineRiders, recordRiderLocation } from './service.js';

const locationSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  speed_kmh: z.number().min(0).max(120).optional(),
  heading: z.number().min(0).max(360).optional(),
});

export async function locationRoutes(app: FastifyInstance) {
  /**
   * POST /api/riders/:id/location
   */
  app.post<{ Params: { id: string } }>(
    '/api/riders/:id/location',
    {
      preHandler: [requireRole('rider', 'admin')],
      schema: { tags: ['Locations'], summary: 'Ingest rider GPS ping (Redis GEO + 60s heartbeat)' },
    },
    async (req) => {
      const riderId = z.string().uuid().parse(req.params.id);
      const user = req.authUser!;
      if (user.role === 'rider' && user.rider_id !== riderId) {
        throw new AppError(403, 'FORBIDDEN', 'You can only update your own rider location');
      }

      const body = locationSchema.parse(req.body);
      await recordRiderLocation(riderId, body.lat, body.lng, {
        speedKmh: body.speed_kmh,
        heading: body.heading,
      });

      return { ok: true, rider_id: riderId, online_ttl_sec: env.RIDER_OFFLINE_SEC };
    },
  );

  /**
   * GET /api/riders/nearby (ops/debug helper)
   */
  app.get(
    '/api/riders/nearby',
    { schema: { tags: ['Locations'], summary: 'Query nearest online riders within radius' } },
    async (req) => {
      const q = z
        .object({
          lat: z.coerce.number().min(-90).max(90),
          lng: z.coerce.number().min(-180).max(180),
          radius_km: z.coerce.number().positive().max(50).default(5),
        })
        .parse(req.query);

      const riders = await findNearbyOnlineRiders(q.lat, q.lng, q.radius_km);
      return { count: riders.length, riders };
    },
  );

  /**
   * GET /api/riders (ops snapshot for the Live Ops map)
   */
  app.get(
    '/api/riders',
    { schema: { tags: ['Locations'], summary: 'List riders with live online status and active load' } },
    async () => {
      const { rows } = await pool.query(
        `SELECT id, capacity, active_load, last_lat, last_lng, last_speed_kmh, last_seen_at,
                CASE WHEN last_seen_at > NOW() - ($1 || ' seconds')::interval
                     THEN CASE WHEN active_load > 0 THEN 'BUSY' ELSE 'ONLINE' END
                     ELSE 'OFFLINE'
                END AS status
         FROM riders
         ORDER BY last_seen_at DESC NULLS LAST
         LIMIT 200`,
        [env.RIDER_OFFLINE_SEC],
      );
      return { riders: rows };
    },
  );
}
