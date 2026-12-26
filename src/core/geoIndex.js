'use strict';

const { encodeGeohash, getNeighborGeohashes, haversineKm } = require('./geohash');

const GEOHASH_PRECISION = 6; // ~1.2km x 0.6km cells
const SURGE_PRECISION = 5;   // ~4.9km x 4.9km demand zones
const DEFAULT_URBAN_SPEED_MPS = 6.1; // ~22 km/h
const MIN_SPEED_MPS = 2.5;
const MAX_SPEED_MPS = 16.0;

/**
 * High-frequency geospatial rider index modeled after Redis GEO + write-behind persistence.
 *
 * Hot path: O(1) Map + geohash bucket update (<10 microseconds per ping).
 * Cold path: dirty riders are batch-flushed to SQLite every `locationFlushIntervalMs`.
 * Offline reaper: riders silent for > `riderOfflineAfterSec` are evicted from the active
 * spatial index and passed to `onRiderOffline(riderId)` so pending offers re-dispatch.
 */
class GeoIndex {
  constructor(db, config, logger) {
    this.db = db;
    this.config = config;
    this.logger = logger;

    /** @type {Map<string, object>} riderId -> live state */
    this.riders = new Map();
    /** @type {Map<string, Set<string>>} geohash6 -> Set<riderId> */
    this.cells = new Map();
    /** @type {Set<string>} riderIds needing async DB flush */
    this.dirty = new Set();
    /** @type {Array<object>} buffered history points for batch insert */
    this.historyBuffer = [];

    this.onRiderOffline = null;
    this._flushTimer = null;
    this._reaperTimer = null;

    // Telemetry
    this.metrics = {
      pingsTotal: 0,
      flushesTotal: 0,
      flushRowsTotal: 0,
      offlineEvictionsTotal: 0,
      nearestQueriesTotal: 0,
      recentPingDurationsUs: [],
    };
  }

  hydrateFromDb() {
    const rows = this.db
      .prepare(
        `SELECT id, capacity, active_orders, online, lat, lng, geohash, heading, speed_mps, ema_speed_mps, last_seen_at
         FROM riders`
      )
      .all();

    const now = Date.now();
    const offlineMs = this.config.riderOfflineAfterSec * 1000;
    for (const r of rows) {
      const stillFresh = r.online === 1 && r.last_seen_at && now - r.last_seen_at <= offlineMs;
      if (r.lat !== null && r.lng !== null && stillFresh) {
        const entry = {
          id: r.id,
          lat: r.lat,
          lng: r.lng,
          geohash: r.geohash || encodeGeohash(r.lat, r.lng, GEOHASH_PRECISION),
          surgeCell: encodeGeohash(r.lat, r.lng, SURGE_PRECISION),
          heading: r.heading ?? null,
          speedMps: r.speed_mps ?? null,
          emaSpeedMps: r.ema_speed_mps ?? DEFAULT_URBAN_SPEED_MPS,
          lastSeenAt: r.last_seen_at,
          online: true,
        };
        this.riders.set(r.id, entry);
        this._addToCell(entry.geohash, r.id);
      } else if (r.online === 1 && !stillFresh) {
        this.db
          .prepare('UPDATE riders SET online = 0, updated_at = ? WHERE id = ?')
          .run(now, r.id);
      }
    }
  }

  start() {
    if (!this._flushTimer) {
      this._flushTimer = setInterval(() => {
        try {
          this.flush();
        } catch (err) {
          this.logger.error('geo_flush_failed', { error: err.message });
        }
      }, this.config.locationFlushIntervalMs);
      this._flushTimer.unref();
    }

    if (!this._reaperTimer) {
      this._reaperTimer = setInterval(() => {
        try {
          this.reapOffline();
        } catch (err) {
          this.logger.error('geo_reaper_failed', { error: err.message });
        }
      }, this.config.locationReaperIntervalMs);
      this._reaperTimer.unref();
    }
  }

  stop() {
    if (this._flushTimer) {
      clearInterval(this._flushTimer);
      this._flushTimer = null;
    }
    if (this._reaperTimer) {
      clearInterval(this._reaperTimer);
      this._reaperTimer = null;
    }
    try {
      this.flush();
    } catch {
      // Ignore on shutdown if DB already closed
    }
  }

  _addToCell(cell, riderId) {
    let set = this.cells.get(cell);
    if (!set) {
      set = new Set();
      this.cells.set(cell, set);
    }
    set.add(riderId);
  }

  _removeFromCell(cell, riderId) {
    const set = this.cells.get(cell);
    if (!set) return;
    set.delete(riderId);
    if (set.size === 0) {
      this.cells.delete(cell);
    }
  }

  /**
   * Records a rider GPS ping in O(1) time.
   */
  updateLocation(riderId, { lat, lng, heading = null, speedMps = null, timestamp = Date.now(), recordHistory = true }) {
    const startNs = process.hrtime.bigint();
    const prev = this.riders.get(riderId);
    const newCell = encodeGeohash(lat, lng, GEOHASH_PRECISION);
    const surgeCell = encodeGeohash(lat, lng, SURGE_PRECISION);

    // Estimate speed from consecutive pings when speedMps not explicitly provided.
    let instantSpeed = speedMps !== null && Number.isFinite(speedMps) ? speedMps : null;
    if (instantSpeed === null && prev && prev.lastSeenAt && timestamp > prev.lastSeenAt) {
      const dtSec = (timestamp - prev.lastSeenAt) / 1000;
      if (dtSec >= 0.5 && dtSec <= 120) {
        const distM = haversineKm(prev.lat, prev.lng, lat, lng) * 1000;
        const derived = distM / dtSec;
        if (derived >= 0.5 && derived <= 30) {
          instantSpeed = derived;
        }
      }
    }

    let emaSpeed = prev?.emaSpeedMps ?? DEFAULT_URBAN_SPEED_MPS;
    if (instantSpeed !== null) {
      const clamped = Math.max(MIN_SPEED_MPS, Math.min(MAX_SPEED_MPS, instantSpeed));
      emaSpeed = prev?.emaSpeedMps ? prev.emaSpeedMps * 0.7 + clamped * 0.3 : clamped;
    }

    if (prev && prev.online && prev.geohash !== newCell) {
      this._removeFromCell(prev.geohash, riderId);
    }

    const entry = {
      id: riderId,
      lat,
      lng,
      geohash: newCell,
      surgeCell,
      heading: heading !== null && Number.isFinite(heading) ? heading : prev?.heading ?? null,
      speedMps: instantSpeed !== null ? Math.round(instantSpeed * 100) / 100 : prev?.speedMps ?? null,
      emaSpeedMps: Math.round(emaSpeed * 100) / 100,
      lastSeenAt: timestamp,
      online: true,
    };

    this.riders.set(riderId, entry);
    this._addToCell(newCell, riderId);
    this.dirty.add(riderId);

    if (recordHistory) {
      this.historyBuffer.push({
        riderId,
        lat,
        lng,
        speedMps: entry.speedMps,
        heading: entry.heading,
        recordedAt: timestamp,
      });
      // Prevent unbounded RAM growth under extreme bursts.
      if (this.historyBuffer.length > 5000) {
        this.historyBuffer.splice(0, this.historyBuffer.length - 5000);
      }
    }

    this.metrics.pingsTotal += 1;
    const elapsedUs = Number(process.hrtime.bigint() - startNs) / 1000;
    this.metrics.recentPingDurationsUs.push(elapsedUs);
    if (this.metrics.recentPingDurationsUs.length > 500) {
      this.metrics.recentPingDurationsUs.shift();
    }

    return entry;
  }

  markOffline(riderId, persist = true) {
    const entry = this.riders.get(riderId);
    if (entry) {
      if (entry.online) {
        this._removeFromCell(entry.geohash, riderId);
      }
      entry.online = false;
      this.dirty.delete(riderId);
    }
    if (persist) {
      this.db
        .prepare('UPDATE riders SET online = 0, updated_at = ? WHERE id = ?')
        .run(Date.now(), riderId);
    }
  }

  getRiderLocation(riderId) {
    const entry = this.riders.get(riderId);
    if (!entry) return null;
    const now = Date.now();
    const isFresh = entry.online && now - entry.lastSeenAt <= this.config.riderOfflineAfterSec * 1000;
    return {
      ...entry,
      online: isFresh,
      age_sec: Math.round(((now - entry.lastSeenAt) / 1000) * 10) / 10,
    };
  }

  /**
   * Returns nearby online riders within radiusKm, sorted by Haversine distance.
   */
  findNearby(lat, lng, radiusKm = 5, limit = 50) {
    this.metrics.nearestQueriesTotal += 1;
    const now = Date.now();
    const offlineMs = this.config.riderOfflineAfterSec * 1000;
    const cellKeys = getNeighborGeohashes(lat, lng, radiusKm, GEOHASH_PRECISION);

    const results = [];
    for (const key of cellKeys) {
      const bucket = this.cells.get(key);
      if (!bucket) continue;
      for (const riderId of bucket) {
        const entry = this.riders.get(riderId);
        if (!entry || !entry.online) continue;
        if (now - entry.lastSeenAt > offlineMs) continue;
        const distanceKm = haversineKm(lat, lng, entry.lat, entry.lng);
        if (distanceKm <= radiusKm) {
          results.push({
            rider_id: entry.id,
            lat: entry.lat,
            lng: entry.lng,
            heading: entry.heading,
            speed_mps: entry.speedMps,
            ema_speed_mps: entry.emaSpeedMps,
            last_seen_at: entry.lastSeenAt,
            geohash: entry.geohash,
            surge_cell: entry.surgeCell,
            distance_km: distanceKm,
          });
        }
      }
    }

    results.sort((a, b) => a.distance_km - b.distance_km);
    return results.slice(0, limit);
  }

  countOnlineInSurgeCell(surgeCell) {
    const now = Date.now();
    const offlineMs = this.config.riderOfflineAfterSec * 1000;
    let count = 0;
    for (const entry of this.riders.values()) {
      if (entry.online && entry.surgeCell === surgeCell && now - entry.lastSeenAt <= offlineMs) {
        count += 1;
      }
    }
    return count;
  }

  getOnlineCount() {
    const now = Date.now();
    const offlineMs = this.config.riderOfflineAfterSec * 1000;
    let count = 0;
    for (const entry of this.riders.values()) {
      if (entry.online && now - entry.lastSeenAt <= offlineMs) {
        count += 1;
      }
    }
    return count;
  }

  getAllActiveRiders() {
    const now = Date.now();
    const offlineMs = this.config.riderOfflineAfterSec * 1000;
    const out = [];
    for (const entry of this.riders.values()) {
      if (entry.online && now - entry.lastSeenAt <= offlineMs) {
        out.push(entry);
      }
    }
    return out;
  }

  /**
   * Batch-flushes coalesced rider positions + buffered history inside ONE SQLite transaction.
   */
  flush() {
    if (this.dirty.size === 0 && this.historyBuffer.length === 0) return 0;

    const riderIds = Array.from(this.dirty);
    this.dirty.clear();
    const histBatch = this.historyBuffer.splice(0, 1000);
    const now = Date.now();

    const updateStmt = this.db.prepare(
      `UPDATE riders
       SET online = ?, lat = ?, lng = ?, geohash = ?, heading = ?, speed_mps = ?, ema_speed_mps = ?, last_seen_at = ?, updated_at = ?
       WHERE id = ?`
    );
    const histStmt = this.db.prepare(
      `INSERT INTO rider_location_history (rider_id, lat, lng, speed_mps, heading, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    );

    this.db.transaction(() => {
      for (const id of riderIds) {
        const entry = this.riders.get(id);
        if (!entry) continue;
        updateStmt.run(
          entry.online ? 1 : 0,
          entry.lat,
          entry.lng,
          entry.geohash,
          entry.heading,
          entry.speedMps,
          entry.emaSpeedMps,
          entry.lastSeenAt,
          now,
          id
        );
      }
      for (const h of histBatch) {
        histStmt.run(h.riderId, h.lat, h.lng, h.speedMps, h.heading, h.recordedAt);
      }
    });

    this.metrics.flushesTotal += 1;
    this.metrics.flushRowsTotal += riderIds.length;
    return riderIds.length;
  }

  /**
   * Detects riders silent for > riderOfflineAfterSec and marks them offline.
   */
  reapOffline(now = Date.now()) {
    const offlineMs = this.config.riderOfflineAfterSec * 1000;
    const evicted = [];

    for (const [id, entry] of this.riders.entries()) {
      if (entry.online && now - entry.lastSeenAt > offlineMs) {
        entry.online = false;
        this._removeFromCell(entry.geohash, id);
        this.dirty.delete(id);
        evicted.push(id);
      }
    }

    if (evicted.length > 0) {
      const stmt = this.db.prepare('UPDATE riders SET online = 0, updated_at = ? WHERE id = ?');
      this.db.transaction(() => {
        for (const id of evicted) {
          stmt.run(now, id);
        }
      });
      this.metrics.offlineEvictionsTotal += evicted.length;
      if (typeof this.onRiderOffline === 'function') {
        for (const id of evicted) {
          this.onRiderOffline(id);
        }
      }
    }

    return evicted;
  }

  getIngestP95Us() {
    const arr = this.metrics.recentPingDurationsUs;
    if (arr.length === 0) return 0;
    const sorted = [...arr].sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
    return Math.round(sorted[idx] * 10) / 10;
  }

  getStats() {
    return {
      online_riders: this.getOnlineCount(),
      tracked_riders: this.riders.size,
      active_geohash_cells: this.cells.size,
      dirty_buffer_size: this.dirty.size,
      history_buffer_size: this.historyBuffer.length,
      pings_total: this.metrics.pingsTotal,
      flushes_total: this.metrics.flushesTotal,
      flush_rows_total: this.metrics.flushRowsTotal,
      offline_evictions_total: this.metrics.offlineEvictionsTotal,
      nearest_queries_total: this.metrics.nearestQueriesTotal,
      ingest_p95_us: this.getIngestP95Us(),
      offline_threshold_sec: this.config.riderOfflineAfterSec,
    };
  }
}

module.exports = { GeoIndex, GEOHASH_PRECISION, SURGE_PRECISION, DEFAULT_URBAN_SPEED_MPS };
