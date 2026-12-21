import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pool } from '../../db/pool.js';
import { requireAuth } from '../../middleware/auth.js';
import { answerSupportQuestion } from './service.js';

const askSchema = z.object({
  order_id: z.string().uuid(),
  question: z.string().min(2).max(500),
});

export async function supportRoutes(app: FastifyInstance) {
  /**
   * POST /api/support/ask
   * Answers "where is my order?" and "why is it late?" strictly from real order data via tool calls.
   */
  app.post(
    '/api/support/ask',
    {
      preHandler: [requireAuth],
      schema: { tags: ['AI Support'], summary: 'Ask grounded AI support about an order' },
    },
    async (req) => {
      const body = askSchema.parse(req.body);
      return answerSupportQuestion(body.question, body.order_id);
    },
  );

  /**
   * GET /api/ops/delays
   * Delay reason breakdown for operations.
   */
  app.get(
    '/api/ops/delays',
    { schema: { tags: ['Ops'], summary: 'Aggregated delay reasons for operations' } },
    async () => {
      const { rows } = await pool.query(`
        SELECT COALESCE(delay_reason, 'NONE') AS reason, COUNT(*)::int AS count
        FROM orders
        WHERE status NOT IN ('DELIVERED', 'CANCELLED')
        GROUP BY COALESCE(delay_reason, 'NONE')
        ORDER BY count DESC
      `);
      return { delays: rows };
    },
  );
}
