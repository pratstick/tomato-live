import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { withTx } from '../../db/pool.js';
import { publishOrderEvent } from '../../redis/client.js';
import { AppError } from '../../utils/errors.js';

const webhookSchema = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  data: z.object({
    order_id: z.string().uuid(),
    amount: z.number().nonnegative(),
  }),
});

/**
 * Verify X-Signature header: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<rawBody>")>
 * Uses constant-time comparison to prevent timing attacks.
 */
export function verifyWebhookSignature(
  rawBody: string,
  signatureHeader: string | undefined,
  secret: string,
  maxSkewSec: number,
  nowUnixSec = Math.floor(Date.now() / 1000),
): { valid: boolean; timestamp: number; reason?: string } {
  if (!signatureHeader) return { valid: false, timestamp: 0, reason: 'Missing X-Signature header' };

  const parts = Object.fromEntries(
    signatureHeader
      .split(',')
      .map((p) => p.trim().split('='))
      .filter((kv) => kv.length === 2),
  );

  const tStr = parts.t;
  const v1 = parts.v1;
  if (!tStr || !v1 || !/^\d+$/.test(tStr)) {
    return { valid: false, timestamp: 0, reason: 'Malformed X-Signature header' };
  }

  const timestamp = Number(tStr);
  if (Math.abs(nowUnixSec - timestamp) > maxSkewSec) {
    return { valid: false, timestamp, reason: 'Webhook timestamp outside allowed window' };
  }

  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`)
    .digest('hex');

  const expectedBuf = Buffer.from(expected, 'hex');
  const receivedBuf = Buffer.from(v1, 'hex');
  if (expectedBuf.length !== receivedBuf.length || !crypto.timingSafeEqual(expectedBuf, receivedBuf)) {
    return { valid: false, timestamp, reason: 'Signature mismatch' };
  }

  return { valid: true, timestamp };
}

export async function paymentRoutes(app: FastifyInstance) {
  /**
   * Scoped content-type parser so HMAC is computed over the EXACT raw body bytes,
   * never a re-serialized JSON string.
   */
  app.register(async (scope) => {
    scope.removeContentTypeParser('application/json');
    scope.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
      done(null, body);
    });

    scope.post(
      '/api/payments/webhook',
      { schema: { tags: ['Payments'], summary: 'Signed payment webhook (HMAC-SHA256 + replay guard)' } },
      async (req, reply) => {
        const rawBody = typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {});
        const sigHeader = req.headers['x-signature'] as string | undefined;

        const check = verifyWebhookSignature(
          rawBody,
          sigHeader,
          env.PAYMENT_WEBHOOK_SECRET,
          env.PAYMENT_WEBHOOK_MAX_SKEW_SEC,
        );

        if (!check.valid) {
          throw new AppError(401, 'INVALID_WEBHOOK_SIGNATURE', check.reason ?? 'Invalid webhook signature');
        }

        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(rawBody);
        } catch {
          throw new AppError(400, 'INVALID_JSON', 'Malformed JSON body');
        }

        const event = webhookSchema.parse(parsedJson);

        const result = await withTx(async (client) => {
          // Idempotent replay protection via PRIMARY KEY on event_id
          const insertEvent = await client.query(
            `INSERT INTO payment_webhook_events (event_id, order_id, event_type, amount, signature_timestamp, payload)
             VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (event_id) DO NOTHING
             RETURNING event_id`,
            [event.id, event.data.order_id, event.type, event.data.amount, check.timestamp, rawBody],
          );

          if (insertEvent.rowCount === 0) {
            return { duplicate: true, orderId: event.data.order_id, paymentStatus: null };
          }

          const { rows: [order] } = await client.query(
            'SELECT id, total, payment_status FROM orders WHERE id = $1 FOR UPDATE',
            [event.data.order_id],
          );
          if (!order) {
            throw new AppError(404, 'ORDER_NOT_FOUND', 'Order referenced by payment webhook not found');
          }

          let nextPaymentStatus = order.payment_status as string;

          if (event.type === 'payment.succeeded') {
            if (Math.abs(Number(order.total) - event.data.amount) > 0.01) {
              throw new AppError(400, 'AMOUNT_MISMATCH', 'Payment amount does not match order total', {
                expected: Number(order.total),
                received: event.data.amount,
              });
            }
            nextPaymentStatus = 'SUCCEEDED';
            await client.query(
              `UPDATE orders SET payment_status = 'SUCCEEDED', updated_at = NOW() WHERE id = $1`,
              [order.id],
            );
            await client.query(
              `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, metadata)
               VALUES ($1, NULL, 'PAYMENT_SUCCEEDED', $2, 'system', $3)`,
              [order.id, event.id, JSON.stringify({ amount: event.data.amount, event_id: event.id })],
            );
          } else if (event.type === 'payment.failed') {
            nextPaymentStatus = 'FAILED';
            await client.query(
              `UPDATE orders SET payment_status = 'FAILED', updated_at = NOW() WHERE id = $1`,
              [order.id],
            );
          }

          return { duplicate: false, orderId: order.id, paymentStatus: nextPaymentStatus };
        });

        if (!result.duplicate) {
          await publishOrderEvent(result.orderId, {
            type: 'status',
            payload: { order_id: result.orderId, payment_status: result.paymentStatus, event_type: event.type },
          });
        }

        return reply.status(200).send({
          received: true,
          duplicate: result.duplicate,
          order_id: result.orderId,
          payment_status: result.paymentStatus,
        });
      },
    );
  });
}
