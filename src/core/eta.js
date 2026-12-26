'use strict';

const { haversineKm } = require('./geohash');
const { DEFAULT_URBAN_SPEED_MPS } = require('./geoIndex');

const ROAD_TORTUOSITY_FACTOR = 1.35; // Urban road distance vs straight-line
const HANDOFF_BUFFER_MIN = 2.0;
const DROPOFF_BUFFER_MIN = 1.0;
const DISPATCH_WAIT_BUFFER_MIN = 2.5;

/**
 * Computes stage-aware ETA for an order using live rider location & EMA speed.
 */
function calculateEta(order, riderLoc = null, now = Date.now()) {
  if (order.status === 'DELIVERED' || order.status === 'CANCELLED') {
    return {
      eta_minutes: 0,
      eta_seconds: 0,
      distance_remaining_km: 0,
      estimated_arrival_at: order.delivered_at
        ? new Date(order.delivered_at).toISOString()
        : null,
      speed_kmh: 0,
      stage: order.status,
    };
  }

  const speedMps =
    riderLoc && Number.isFinite(riderLoc.emaSpeedMps) && riderLoc.emaSpeedMps > 0
      ? riderLoc.emaSpeedMps
      : DEFAULT_URBAN_SPEED_MPS;
  const speedKmh = Math.round(speedMps * 3.6 * 10) / 10;

  const pickupToDropoffKm =
    haversineKm(order.pickup_lat, order.pickup_lng, order.dropoff_lat, order.dropoff_lng) *
    ROAD_TORTUOSITY_FACTOR;

  const travelMin = (distKm) => (distKm / Math.max(8, speedKmh)) * 60;

  let distanceRemainingKm = pickupToDropoffKm;
  let etaMin = 0;

  if (order.status === 'PLACED') {
    etaMin = 2.0 + (order.prep_time_minutes || 10) + travelMin(pickupToDropoffKm) + DROPOFF_BUFFER_MIN;
  } else if (order.status === 'ACCEPTED') {
    const elapsedPrepMin = order.accepted_at ? (now - order.accepted_at) / 60000 : 0;
    const remainingPrep = Math.max(1.0, (order.prep_time_minutes || 10) - elapsedPrepMin);
    etaMin = remainingPrep + travelMin(pickupToDropoffKm) + DROPOFF_BUFFER_MIN;
  } else if (order.status === 'READY') {
    if (riderLoc && riderLoc.online && Number.isFinite(riderLoc.lat) && Number.isFinite(riderLoc.lng)) {
      const riderToPickupKm =
        haversineKm(riderLoc.lat, riderLoc.lng, order.pickup_lat, order.pickup_lng) *
        ROAD_TORTUOSITY_FACTOR;
      distanceRemainingKm = riderToPickupKm + pickupToDropoffKm;
      etaMin = travelMin(riderToPickupKm) + HANDOFF_BUFFER_MIN + travelMin(pickupToDropoffKm) + DROPOFF_BUFFER_MIN;
    } else {
      etaMin = DISPATCH_WAIT_BUFFER_MIN + travelMin(pickupToDropoffKm) + DROPOFF_BUFFER_MIN;
    }
  } else if (order.status === 'PICKED_UP') {
    if (riderLoc && riderLoc.online && Number.isFinite(riderLoc.lat) && Number.isFinite(riderLoc.lng)) {
      distanceRemainingKm =
        haversineKm(riderLoc.lat, riderLoc.lng, order.dropoff_lat, order.dropoff_lng) *
        ROAD_TORTUOSITY_FACTOR;
    }
    etaMin = travelMin(distanceRemainingKm) + DROPOFF_BUFFER_MIN;
  }

  // Slight batching cushion if rider carries a second order.
  if (order.batched) {
    etaMin += Math.min(4, (order.batch_detour_km || 0) * 2.5);
  }

  const etaMinutes = Math.max(1, Math.round(etaMin * 10) / 10);
  const etaSeconds = Math.round(etaMinutes * 60);

  return {
    eta_minutes: etaMinutes,
    eta_seconds: etaSeconds,
    distance_remaining_km: Math.round(distanceRemainingKm * 100) / 100,
    estimated_arrival_at: new Date(now + etaSeconds * 1000).toISOString(),
    speed_kmh: speedKmh,
    stage: order.status,
  };
}

module.exports = { calculateEta, ROAD_TORTUOSITY_FACTOR };
