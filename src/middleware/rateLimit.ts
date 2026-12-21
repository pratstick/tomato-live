import type { FastifyReply, FastifyRequest } from 'fastify';
import { env } from '../config/env.js';
import { ensureRedis } from '../redis/client.js';
import { AppError } from '../utils/errors.js';

/**
 * Bonus feature: lightweight Redis-backed fixed-window rate limiter.
 * Exempts internal QStash hooks, payment webhooks, eval setup, and health checks,
 * and grants higher headroom to high-frequency rider GPS pings.
 */
export async function rateLimitHook(req: FastifyRequest, reply: FastifyReply) {
  if (!env.RATE_LIMIT_ENABLED) return;

  const url = req.url.split('?')[0];
  if (
    !url.startsWith('/api/') ||
    url.startsWith('/api/eval/') ||
    url.startsWith('/api/internal/') ||
    url === '/api/payments/webhook' ||
    url.endsWith('/track')
  ) {
    return;
  }

  const isLocationPing = url.endsWith('/location');
  const limit = isLocationPing ? env.RATE_LIMIT_MAX_REQUESTS * 5 : env.RATE_LIMIT_MAX_REQUESTS;
  const windowSec = env.RATE_LIMIT_WINDOW_SEC;
  const windowBucket = Math.floor(Date.now() / (windowSec * 1000));
  const actor = req.authUser?.sub || req.ip || 'anon';
  const key = `rl:${actor}:${isLocationPing ? 'loc' : 'api'}:${windowBucket}`;

  try {
    const client = await ensureRedis();
    const count = await client.incr(key);
    if (count === 1) await client.expire(key, windowSec + 1);

    reply.header('X-RateLimit-Limit', String(limit));
    reply.header('X-RateLimit-Remaining', String(Math.max(0, limit - count)));

    if (count > limit) {
      reply.header('Retry-After', String(windowSec));
      throw new AppError(429, 'RATE_LIMITED', 'Too many requests, please retry shortly', {
        retry_after_sec: windowSec,
      });
    }
  } catch (err) {
    if (err instanceof AppError) throw err;
    // Fail open if Redis is momentarily unreachable so core traffic stays up
  }
}
