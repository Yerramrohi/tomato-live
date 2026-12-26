'use strict';

const BASE32 = '0123456789bcdefghjkmnpqrstuvwxyz';
const EARTH_RADIUS_KM = 6371.0088;

function encodeGeohash(lat, lng, precision = 6) {
  let latMin = -90.0;
  let latMax = 90.0;
  let lngMin = -180.0;
  let lngMax = 180.0;
  let isEven = true;
  let bit = 0;
  let ch = 0;
  let hash = '';

  while (hash.length < precision) {
    if (isEven) {
      const mid = (lngMin + lngMax) / 2;
      if (lng >= mid) {
        ch |= 1 << (4 - bit);
        lngMin = mid;
      } else {
        lngMax = mid;
      }
    } else {
      const mid = (latMin + latMax) / 2;
      if (lat >= mid) {
        ch |= 1 << (4 - bit);
        latMin = mid;
      } else {
        latMax = mid;
      }
    }
    isEven = !isEven;
    if (bit < 4) {
      bit += 1;
    } else {
      hash += BASE32[ch];
      bit = 0;
      ch = 0;
    }
  }
  return hash;
}

function decodeGeohashBounds(hash) {
  let latMin = -90.0;
  let latMax = 90.0;
  let lngMin = -180.0;
  let lngMax = 180.0;
  let isEven = true;

  for (let i = 0; i < hash.length; i++) {
    const idx = BASE32.indexOf(hash[i]);
    if (idx === -1) return null;
    for (let mask = 16; mask > 0; mask >>= 1) {
      if (isEven) {
        const mid = (lngMin + lngMax) / 2;
        if (idx & mask) lngMin = mid;
        else lngMax = mid;
      } else {
        const mid = (latMin + latMax) / 2;
        if (idx & mask) latMin = mid;
        else latMax = mid;
      }
      isEven = !isEven;
    }
  }

  return { latMin, latMax, lngMin, lngMax };
}

function getNeighborGeohashes(lat, lng, radiusKm, precision = 6) {
  const center = encodeGeohash(lat, lng, precision);
  const bounds = decodeGeohashBounds(center);
  if (!bounds) return [center];

  const cellLatSpan = bounds.latMax - bounds.latMin;
  const cellLngSpan = bounds.lngMax - bounds.lngMin;

  const latDelta = radiusKm / 111.32;
  const cosLat = Math.max(0.1, Math.cos((lat * Math.PI) / 180));
  const lngDelta = radiusKm / (111.32 * cosLat);

  const stepsLat = Math.min(8, Math.ceil(latDelta / cellLatSpan) + 1);
  const stepsLng = Math.min(8, Math.ceil(lngDelta / cellLngSpan) + 1);

  const set = new Set();
  for (let dLat = -stepsLat; dLat <= stepsLat; dLat++) {
    const sampleLat = Math.max(-89.999, Math.min(89.999, lat + dLat * cellLatSpan));
    for (let dLng = -stepsLng; dLng <= stepsLng; dLng++) {
      let sampleLng = lng + dLng * cellLngSpan;
      if (sampleLng > 180) sampleLng -= 360;
      if (sampleLng < -180) sampleLng += 360;
      set.add(encodeGeohash(sampleLat, sampleLng, precision));
    }
  }
  return Array.from(set);
}

function haversineKm(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

/**
 * Computes marginal detour distance (in km) for batching order B onto a rider
 * currently delivering order A (comparing chained route vs direct route A).
 */
function computeBatchDetourKm(riderPos, orderAPickup, orderADropoff, orderBPickup, orderBDropoff, orderAPickedUp) {
  const directKm = orderAPickedUp
    ? haversineKm(riderPos.lat, riderPos.lng, orderADropoff.lat, orderADropoff.lng)
    : haversineKm(riderPos.lat, riderPos.lng, orderAPickup.lat, orderAPickup.lng) +
      haversineKm(orderAPickup.lat, orderAPickup.lng, orderADropoff.lat, orderADropoff.lng);

  // Option 1: pick B first (if A already picked up, drop A then B or pick B then drop A then B)
  let bestBatchedKm;
  if (orderAPickedUp) {
    const pickBThenDropA =
      haversineKm(riderPos.lat, riderPos.lng, orderBPickup.lat, orderBPickup.lng) +
      haversineKm(orderBPickup.lat, orderBPickup.lng, orderADropoff.lat, orderADropoff.lng) +
      haversineKm(orderADropoff.lat, orderADropoff.lng, orderBDropoff.lat, orderBDropoff.lng);
    const dropAThenPickB =
      haversineKm(riderPos.lat, riderPos.lng, orderADropoff.lat, orderADropoff.lng) +
      haversineKm(orderADropoff.lat, orderADropoff.lng, orderBPickup.lat, orderBPickup.lng) +
      haversineKm(orderBPickup.lat, orderBPickup.lng, orderBDropoff.lat, orderBDropoff.lng);
    bestBatchedKm = Math.min(pickBThenDropA, dropAThenPickB);
  } else {
    const pApBdAdB =
      haversineKm(riderPos.lat, riderPos.lng, orderAPickup.lat, orderAPickup.lng) +
      haversineKm(orderAPickup.lat, orderAPickup.lng, orderBPickup.lat, orderBPickup.lng) +
      haversineKm(orderBPickup.lat, orderBPickup.lng, orderADropoff.lat, orderADropoff.lng) +
      haversineKm(orderADropoff.lat, orderADropoff.lng, orderBDropoff.lat, orderBDropoff.lng);
    const pBpAdAdB =
      haversineKm(riderPos.lat, riderPos.lng, orderBPickup.lat, orderBPickup.lng) +
      haversineKm(orderBPickup.lat, orderBPickup.lng, orderAPickup.lat, orderAPickup.lng) +
      haversineKm(orderAPickup.lat, orderAPickup.lng, orderADropoff.lat, orderADropoff.lng) +
      haversineKm(orderADropoff.lat, orderADropoff.lng, orderBDropoff.lat, orderBDropoff.lng);
    bestBatchedKm = Math.min(pApBdAdB, pBpAdAdB);
  }

  return Math.max(0, bestBatchedKm - directKm);
}

module.exports = {
  encodeGeohash,
  decodeGeohashBounds,
  getNeighborGeohashes,
  haversineKm,
  computeBatchDetourKm,
};
