import { Redis } from 'ioredis';
import { env } from '../config/env.js';

// Single shared Redis client (supports Upstash rediss:// URLs out of the box).
export const redis = new Redis(env.REDIS_URL, {
  maxRetriesPerRequest: 2,
  enableReadyCheck: false,
  lazyConnect: true,
  tls: env.REDIS_URL.startsWith('rediss://') ? {} : undefined,
});

redis.on('error', (err) => {
  // Log without crashing the process during transient network blips
  console.error('[redis] error:', err.message);
});

let connectPromise: Promise<void> | null = null;
export async function ensureRedis(): Promise<Redis> {
  if (redis.status === 'ready' || redis.status === 'connecting') return redis;
  if (!connectPromise) {
    connectPromise = redis.connect().finally(() => {
      connectPromise = null;
    });
  }
  await connectPromise;
  return redis;
}

export async function checkRedis(): Promise<boolean> {
  try {
    const client = await ensureRedis();
    const pong = await client.ping();
    return pong === 'PONG';
  } catch {
    return false;
  }
}

export type OrderStreamEvent = {
  type: 'status' | 'location' | 'eta' | 'rider_assigned' | 'offer_sent';
  payload: Record<string, unknown>;
  ts: string;
};

/**
 * Append a live event to a capped Redis Stream for SSE tracking.
 * Using Redis Streams instead of TCP Pub/Sub works reliably on serverless platforms
 * like Vercel because SSE clients can resume via Last-Event-ID without leaking subscribers.
 */
export async function publishOrderEvent(
  orderId: string,
  event: Omit<OrderStreamEvent, 'ts'>,
): Promise<void> {
  try {
    const client = await ensureRedis();
    const key = `stream:order:${orderId}`;
    const full: OrderStreamEvent = { ...event, ts: new Date().toISOString() };
    await client.xadd(key, 'MAXLEN', '~', '200', '*', 'type', full.type, 'data', JSON.stringify(full));
    await client.expire(key, 60 * 60 * 2); // 2-hour TTL for completed orders
  } catch (err) {
    console.error('[redis] publishOrderEvent failed:', (err as Error).message);
  }
}

export async function readOrderEvents(
  orderId: string,
  lastId: string,
): Promise<Array<{ id: string; event: OrderStreamEvent }>> {
  const client = await ensureRedis();
  const key = `stream:order:${orderId}`;
  const start = lastId && lastId !== '0' ? `(${lastId}` : '0-0';
  const rows = await client.xrange(key, start, '+', 'COUNT', '50');
  return rows.map(([id, fields]) => {
    const dataIdx = fields.indexOf('data');
    const raw = dataIdx >= 0 ? fields[dataIdx + 1] : '{}';
    return { id, event: JSON.parse(raw) as OrderStreamEvent };
  });
}
