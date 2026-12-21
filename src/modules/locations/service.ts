import { env } from '../../config/env.js';
import { pool } from '../../db/pool.js';
import { ensureRedis, publishOrderEvent } from '../../redis/client.js';
import { estimateEtaSeconds } from '../../utils/geo.js';

const RIDER_GEO_KEY = 'riders:geo';

export interface NearbyRider {
  riderId: string;
  distanceKm: number;
  lat: number;
  lng: number;
}

/**
 * High-frequency rider GPS ping handler (every 5 seconds).
 * Writes to Redis GEO + 60s TTL heartbeat key in a single pipeline.
 * Postgres is only updated lightly for durability/UI reads — never blocking the hot path.
 */
export async function recordRiderLocation(
  riderId: string,
  lat: number,
  lng: number,
  opts: { speedKmh?: number; heading?: number; skipDbUpdate?: boolean; skipOrderBroadcast?: boolean } = {},
): Promise<void> {
  const client = await ensureRedis();
  const nowIso = new Date().toISOString();
  const aliveKey = `rider:alive:${riderId}`;
  const metaKey = `rider:meta:${riderId}`;

  const pipe = client.pipeline();
  pipe.geoadd(RIDER_GEO_KEY, lng, lat, riderId);
  pipe.set(aliveKey, nowIso, 'EX', env.RIDER_OFFLINE_SEC);
  pipe.hset(metaKey, {
    lat: String(lat),
    lng: String(lng),
    speed_kmh: String(opts.speedKmh ?? 25),
    heading: String(opts.heading ?? 0),
    updated_at: nowIso,
  });
  pipe.expire(metaKey, env.RIDER_OFFLINE_SEC * 5);
  await pipe.exec();

  if (!opts.skipDbUpdate) {
    // Best-effort lightweight update for ops map & AI support lookups
    await pool.query(
      `UPDATE riders
       SET last_lat = $2,
           last_lng = $3,
           last_speed_kmh = COALESCE($4, last_speed_kmh),
           last_seen_at = NOW(),
           status = CASE WHEN active_load > 0 THEN 'BUSY' ELSE 'ONLINE' END
       WHERE id = $1`,
      [riderId, lat, lng, opts.speedKmh ?? null],
    );
  }

  if (!opts.skipOrderBroadcast) {
    // Broadcast live location + recomputed ETA to any orders currently assigned to this rider
    const { rows: activeOrders } = await pool.query(
      `SELECT id, status, pickup_lat, pickup_lng, delivery_lat, delivery_lng, surge_multiplier
       FROM orders
       WHERE rider_id = $1 AND status IN ('READY', 'PICKED_UP')`,
      [riderId],
    );

    await Promise.all(
      activeOrders.map((order) => {
        const etaSeconds = estimateEtaSeconds({
          status: order.status,
          pickupLat: Number(order.pickup_lat),
          pickupLng: Number(order.pickup_lng),
          deliveryLat: Number(order.delivery_lat),
          deliveryLng: Number(order.delivery_lng),
          riderLat: lat,
          riderLng: lng,
          riderSpeedKmh: opts.speedKmh ?? 25,
          surgeMultiplier: Number(order.surge_multiplier ?? 1),
        });
        return publishOrderEvent(order.id, {
          type: 'location',
          payload: {
            order_id: order.id,
            rider_id: riderId,
            lat,
            lng,
            speed_kmh: opts.speedKmh ?? 25,
            eta_seconds: etaSeconds,
          },
        });
      }),
    );
  }
}

/**
 * Find nearest ONLINE riders within radiusKm using Redis GEOSEARCH.
 * Filters out any rider whose 60s heartbeat key has expired (lazy offline eviction).
 */
export async function findNearbyOnlineRiders(
  lat: number,
  lng: number,
  radiusKm: number,
  count = 30,
): Promise<NearbyRider[]> {
  const client = await ensureRedis();
  const raw = (await client.geosearch(
    RIDER_GEO_KEY,
    'FROMLONLAT',
    lng,
    lat,
    'BYRADIUS',
    radiusKm,
    'km',
    'ASC',
    'COUNT',
    count,
    'WITHDIST',
    'WITHCOORD',
  )) as Array<[string, string, [string, string]]>;

  if (!raw || raw.length === 0) return [];

  const aliveKeys = raw.map(([id]) => `rider:alive:${id}`);
  const aliveValues = await client.mget(...aliveKeys);

  const online: NearbyRider[] = [];
  const staleIds: string[] = [];

  for (let i = 0; i < raw.length; i++) {
    const [riderId, distStr, [coordLng, coordLat]] = raw[i];
    if (aliveValues[i]) {
      online.push({
        riderId,
        distanceKm: Number(distStr),
        lat: Number(coordLat),
        lng: Number(coordLng),
      });
    } else {
      staleIds.push(riderId);
    }
  }

  // Lazy cleanup: remove expired riders from the GEO index & mark OFFLINE in Postgres
  if (staleIds.length > 0) {
    await client.zrem(RIDER_GEO_KEY, ...staleIds);
    await pool.query(
      `UPDATE riders SET status = 'OFFLINE' WHERE id = ANY($1::uuid[]) AND status != 'OFFLINE'`,
      [staleIds],
    );
  }

  return online;
}

export async function getRiderLiveState(riderId: string): Promise<{
  online: boolean;
  lat: number | null;
  lng: number | null;
  speed_kmh: number | null;
  updated_at: string | null;
}> {
  try {
    const client = await ensureRedis();
    const [alive, meta] = await Promise.all([
      client.get(`rider:alive:${riderId}`),
      client.hgetall(`rider:meta:${riderId}`),
    ]);
    if (meta && meta.lat && meta.lng) {
      return {
        online: Boolean(alive),
        lat: Number(meta.lat),
        lng: Number(meta.lng),
        speed_kmh: meta.speed_kmh ? Number(meta.speed_kmh) : null,
        updated_at: meta.updated_at ?? null,
      };
    }
  } catch {
    // Fall back to Postgres snapshot below
  }

  const { rows: [rider] } = await pool.query(
    `SELECT last_lat, last_lng, last_speed_kmh, last_seen_at,
            (last_seen_at > NOW() - ($2 || ' seconds')::interval) AS online
     FROM riders WHERE id = $1`,
    [riderId, env.RIDER_OFFLINE_SEC],
  );
  if (!rider) return { online: false, lat: null, lng: null, speed_kmh: null, updated_at: null };
  return {
    online: Boolean(rider.online),
    lat: rider.last_lat != null ? Number(rider.last_lat) : null,
    lng: rider.last_lng != null ? Number(rider.last_lng) : null,
    speed_kmh: rider.last_speed_kmh != null ? Number(rider.last_speed_kmh) : null,
    updated_at: rider.last_seen_at ? new Date(rider.last_seen_at).toISOString() : null,
  };
}
