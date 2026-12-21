import { describe, expect, it } from 'vitest';
import { estimateEtaSeconds, haversineKm } from '../src/utils/geo.js';

describe('Geo distance and ETA calculations (M5)', () => {
  it('computes accurate Haversine distance', () => {
    // Bangalore MG Road -> Indiranagar (~4 km)
    const d = haversineKm(12.9756, 77.6066, 12.9719, 77.6412);
    expect(d).toBeGreaterThan(3.5);
    expect(d).toBeLessThan(4.2);
  });

  it('returns 0 ETA for terminal orders', () => {
    expect(
      estimateEtaSeconds({
        status: 'DELIVERED',
        pickupLat: 12.97,
        pickupLng: 77.59,
        deliveryLat: 12.98,
        deliveryLng: 77.61,
      }),
    ).toBe(0);
  });

  it('decreases ETA as rider moves closer to dropoff during PICKED_UP', () => {
    const farEta = estimateEtaSeconds({
      status: 'PICKED_UP',
      pickupLat: 12.97,
      pickupLng: 77.59,
      deliveryLat: 12.99,
      deliveryLng: 77.61,
      riderLat: 12.97,
      riderLng: 77.59,
      riderSpeedKmh: 25,
    })!;
    const nearEta = estimateEtaSeconds({
      status: 'PICKED_UP',
      pickupLat: 12.97,
      pickupLng: 77.59,
      deliveryLat: 12.99,
      deliveryLng: 77.61,
      riderLat: 12.989,
      riderLng: 77.609,
      riderSpeedKmh: 25,
    })!;
    expect(nearEta).toBeLessThan(farEta);
  });
});
