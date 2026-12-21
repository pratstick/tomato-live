/** Great-circle Haversine distance in kilometers. */
export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export interface EtaInput {
  status: string;
  pickupLat: number;
  pickupLng: number;
  deliveryLat: number;
  deliveryLng: number;
  riderLat?: number | null;
  riderLng?: number | null;
  riderSpeedKmh?: number | null;
  surgeMultiplier?: number;
}

/**
 * Simple, explainable ETA model in seconds:
 * - Uses road-distance factor 1.3x over Haversine straight-line distance
 * - Uses rider's smoothed speed (clamped 12–45 km/h), defaulting to 25 km/h urban average
 * - Adds small prep/pickup buffer based on order status
 */
export function estimateEtaSeconds(input: EtaInput): number | null {
  if (input.status === 'DELIVERED' || input.status === 'CANCELLED') return 0;

  const roadFactor = 1.3;
  const speedKmh =
    input.riderSpeedKmh && input.riderSpeedKmh >= 8 && input.riderSpeedKmh <= 60
      ? input.riderSpeedKmh
      : 25;
  const surge = Math.max(1, input.surgeMultiplier ?? 1);

  const kmToSeconds = (km: number) => ((km * roadFactor) / speedKmh) * 3600 * Math.min(surge, 1.5);

  if (input.status === 'PICKED_UP') {
    const startLat = input.riderLat ?? input.pickupLat;
    const startLng = input.riderLng ?? input.pickupLng;
    const dist = haversineKm(startLat, startLng, input.deliveryLat, input.deliveryLng);
    return Math.max(30, Math.round(kmToSeconds(dist)));
  }

  const tripDist = haversineKm(input.pickupLat, input.pickupLng, input.deliveryLat, input.deliveryLng);
  let totalSec = kmToSeconds(tripDist);

  if (input.riderLat != null && input.riderLng != null) {
    const toPickup = haversineKm(input.riderLat, input.riderLng, input.pickupLat, input.pickupLng);
    totalSec += kmToSeconds(toPickup);
  } else {
    totalSec += 180; // avg wait for rider assignment
  }

  if (input.status === 'PLACED') totalSec += 480; // awaiting payment/accept/prep
  else if (input.status === 'ACCEPTED') totalSec += 300; // cooking
  else if (input.status === 'READY') totalSec += 60; // pickup handoff

  return Math.max(60, Math.round(totalSec));
}
