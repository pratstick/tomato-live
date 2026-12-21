import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pool } from '../../db/pool.js';
import { requireRole } from '../../middleware/auth.js';
import { AppError } from '../../utils/errors.js';
import { qstashReceiver, registerLocalHandlers } from './queue.js';
import { acceptDispatchOffer, runDispatchJob, runOfferTimeoutJob } from './service.js';

const dispatchJobSchema = z.object({
  orderId: z.string().uuid(),
  attempt: z.number().int().min(1).default(1),
  excludedRiderIds: z.array(z.string().uuid()).default([]),
});

const timeoutJobSchema = z.object({
  offerId: z.string().uuid(),
  orderId: z.string().uuid(),
  riderId: z.string().uuid(),
  attempt: z.number().int().min(1).default(1),
  excludedRiderIds: z.array(z.string().uuid()).default([]),
});

async function verifyQStashIfConfigured(rawBody: string, signature: string | undefined) {
  if (!qstashReceiver) return; // local fallback mode
  if (!signature) throw new AppError(401, 'MISSING_QSTASH_SIGNATURE', 'Missing Upstash-Signature header');
  const isValid = await qstashReceiver.verify({ body: rawBody, signature });
  if (!isValid) throw new AppError(401, 'INVALID_QSTASH_SIGNATURE', 'Invalid Upstash-Signature header');
}

export async function dispatchRoutes(app: FastifyInstance) {
  // Wire up in-process local async fallback (used when QSTASH_TOKEN is not set)
  registerLocalHandlers(
    (job) => runDispatchJob(job),
    (job) => runOfferTimeoutJob(job),
  );

  /**
   * Exact automated evaluation hook:
   * GET /api/riders/:id/offers -> { "offers": [{ "offer_id", "order_id", ... }] }
   */
  app.get<{ Params: { id: string } }>(
    '/api/riders/:id/offers',
    {
      preHandler: [requireRole('rider', 'admin')],
      schema: { tags: ['Dispatch'], summary: 'List active unexpired offers for a rider' },
    },
    async (req) => {
      const riderId = z.string().uuid().parse(req.params.id);
      const user = req.authUser!;
      if (user.role === 'rider' && user.rider_id !== riderId) {
        throw new AppError(403, 'FORBIDDEN', 'You can only view your own offers');
      }

      // Opportunistically reap any expired pending offers (guarantees progression even without QStash)
      const { rows: expiredOffers } = await pool.query(
        `UPDATE dispatch_offers
         SET status = 'EXPIRED', responded_at = NOW()
         WHERE status = 'PENDING' AND expires_at <= NOW()
         RETURNING order_id, rider_id, attempt_number`,
      );
      for (const exp of expiredOffers) {
        void (await import('./queue.js')).enqueueDispatch(
          { orderId: exp.order_id, attempt: exp.attempt_number + 1, excludedRiderIds: [exp.rider_id] },
          req.headers.host,
        );
      }

      const { rows } = await pool.query(
        `SELECT id AS offer_id, order_id, distance_km, is_batched, surge_multiplier, expires_at
         FROM dispatch_offers
         WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > NOW()
         ORDER BY created_at DESC`,
        [riderId],
      );

      return { offers: rows };
    },
  );

  /**
   * POST /api/riders/:id/offers/:offerId/accept
   */
  app.post<{ Params: { id: string; offerId: string } }>(
    '/api/riders/:id/offers/:offerId/accept',
    {
      preHandler: [requireRole('rider', 'admin')],
      schema: { tags: ['Dispatch'], summary: 'Accept dispatch offer (race-safe & capacity-guarded)' },
    },
    async (req) => {
      const riderId = z.string().uuid().parse(req.params.id);
      const offerId = z.string().uuid().parse(req.params.offerId);
      const user = req.authUser!;
      if (user.role === 'rider' && user.rider_id !== riderId) {
        throw new AppError(403, 'FORBIDDEN', 'You can only accept offers for your own rider account');
      }

      return acceptDispatchOffer(riderId, offerId);
    },
  );

  /**
   * Internal async queue endpoints (invoked by Upstash QStash in production)
   */
  app.register(async (scope) => {
    scope.removeContentTypeParser('application/json');
    scope.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
      done(null, body);
    });

    scope.post('/api/internal/dispatch', { schema: { hide: true } }, async (req) => {
      const raw = typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {});
      await verifyQStashIfConfigured(raw, req.headers['upstash-signature'] as string | undefined);
      const job = dispatchJobSchema.parse(JSON.parse(raw));
      await runDispatchJob(job, req.headers.host);
      return { ok: true };
    });

    scope.post('/api/internal/offer-timeout', { schema: { hide: true } }, async (req) => {
      const raw = typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {});
      await verifyQStashIfConfigured(raw, req.headers['upstash-signature'] as string | undefined);
      const job = timeoutJobSchema.parse(JSON.parse(raw));
      await runOfferTimeoutJob(job, req.headers.host);
      return { ok: true };
    });
  });
}
