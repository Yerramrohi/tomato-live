'use strict';

const crypto = require('node:crypto');
const { encodeGeohash, computeBatchDetourKm, haversineKm } = require('../core/geohash');
const { SURGE_PRECISION } = require('../core/geoIndex');
const { calculateEta } = require('../core/eta');
const { conflict, forbidden, notFound } = require('../core/errors');

function makeId(prefix) {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

/**
 * Async Dispatch Engine driven by a decoupled queue + worker pool.
 *
 * Concurrency & Safety Guarantees:
 * 1. Never runs inside the order HTTP request (strictly enqueued + async worker).
 * 2. Hard DB invariants: partial unique indexes allow at most ONE pending offer
 *    and at most ONE active assignment per order.
 * 3. Rider capacity enforced atomically inside BEGIN IMMEDIATE:
 *    UPDATE riders SET active_orders = active_orders + 1 WHERE online = 1 AND active_orders < capacity.
 * 4. Late accept after timeout is rejected with 409 OFFER_EXPIRED even before reaper ticks.
 * 5. Bonus: Surge-aware zone multiplier + Route-aware 2-order batching.
 */
class DispatchEngine {
  constructor({ db, geoIndex, realtime, config, logger }) {
    this.db = db;
    this.geoIndex = geoIndex;
    this.realtime = realtime;
    this.config = config;
    this.logger = logger;

    this.queue = [];
    this.queuedSet = new Set();
    this.inFlight = new Set();
    this.delayedTimers = new Map();
    this.activeWorkers = 0;
    this._running = false;
    this._sweepTimer = null;

    this.metrics = {
      jobsProcessed: 0,
      offersCreated: 0,
      offersAccepted: 0,
      offersRejected: 0,
      offersExpired: 0,
      lateAcceptsRejected: 0,
      capacityRejects: 0,
      doubleAssignAttemptsPrevented: 0,
      batchedAssignments: 0,
      dispatchLatenciesMs: [],
      noRiderRetries: 0,
    };

    // Re-dispatch orders if a rider holding their pending offer goes offline.
    this.geoIndex.onRiderOffline = (riderId) => {
      this.handleRiderOffline(riderId);
    };
  }

  start() {
    this._running = true;
    this.recoverPendingJobs();
    this._sweepTimer = setInterval(() => {
      try {
        this.sweepExpiredOffers();
        this.sweepDelayedJobs();
      } catch (err) {
        this.logger.error('dispatch_sweep_failed', { error: err.message });
      }
    }, this.config.dispatchSweepIntervalMs);
    this._sweepTimer.unref();
    this._drain();
  }

  stop() {
    this._running = false;
    if (this._sweepTimer) {
      clearInterval(this._sweepTimer);
      this._sweepTimer = null;
    }
    for (const timer of this.delayedTimers.values()) {
      clearTimeout(timer);
    }
    this.delayedTimers.clear();
  }

  recoverPendingJobs() {
    const now = Date.now();
    // Re-enqueue any READY unassigned orders that don't have a pending offer yet.
    const orphanOrders = this.db
      .prepare(
        `SELECT o.id FROM orders o
         WHERE o.status = 'READY'
           AND o.assigned_rider_id IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM dispatch_offers f
             WHERE f.order_id = o.id AND f.status = 'PENDING' AND f.expires_at > ?
           )`
      )
      .all(now);

    for (const row of orphanOrders) {
      this.enqueue(row.id, 0);
    }
  }

  enqueue(orderId, delayMs = 0) {
    if (!orderId) return;
    if (delayMs > 0) {
      if (this.delayedTimers.has(orderId)) return;
      const now = Date.now();
      this.db
        .prepare(
          `INSERT INTO dispatch_jobs (order_id, state, attempts, round, enqueued_at, next_attempt_at, updated_at)
           VALUES (?, 'QUEUED', 0, 1, ?, ?, ?)
           ON CONFLICT(order_id) DO UPDATE SET
             state = CASE WHEN state IN ('ASSIGNED','CANCELLED') THEN state ELSE 'QUEUED' END,
             next_attempt_at = ?,
             updated_at = ?`
        )
        .run(orderId, now, now + delayMs, now, now + delayMs, now);

      const timer = setTimeout(() => {
        this.delayedTimers.delete(orderId);
        if (this._running) {
          this._pushQueue(orderId);
        }
      }, delayMs);
      timer.unref();
      this.delayedTimers.set(orderId, timer);
      return;
    }

    const existingTimer = this.delayedTimers.get(orderId);
    if (existingTimer) {
      clearTimeout(existingTimer);
      this.delayedTimers.delete(orderId);
    }
    this._pushQueue(orderId);
  }

  _pushQueue(orderId) {
    if (this.queuedSet.has(orderId) || this.inFlight.has(orderId)) return;
    this.queuedSet.add(orderId);
    this.queue.push(orderId);
    if (this._running) {
      setImmediate(() => this._drain());
    }
  }

  _drain() {
    while (
      this._running &&
      this.activeWorkers < this.config.dispatchWorkerConcurrency &&
      this.queue.length > 0
    ) {
      const orderId = this.queue.shift();
      this.queuedSet.delete(orderId);
      if (this.inFlight.has(orderId)) continue;

      this.inFlight.add(orderId);
      this.activeWorkers += 1;

      Promise.resolve()
        .then(() => this.processOrderJob(orderId))
        .catch((err) => {
          this.logger.error('dispatch_job_error', { order_id: orderId, error: err.message });
        })
        .finally(() => {
          this.inFlight.delete(orderId);
          this.activeWorkers -= 1;
          if (this._running && this.queue.length > 0) {
            setImmediate(() => this._drain());
          }
        });
    }
  }

  /**
   * Computes live surge multiplier for a restaurant's demand geohash cell.
   */
  getSurgeMultiplierForLocation(lat, lng) {
    if (!this.config.surgeEnabled) return { multiplier: 1.0, cell: encodeGeohash(lat, lng, SURGE_PRECISION), demand: 0, supply: 0 };

    const cell = encodeGeohash(lat, lng, SURGE_PRECISION);
    const demandRows = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM orders
         WHERE status = 'READY' AND assigned_rider_id IS NULL`
      )
      .get();

    // More accurate cell demand check across ready unassigned orders.
    const readyOrders = this.db
      .prepare(`SELECT pickup_lat, pickup_lng FROM orders WHERE status = 'READY' AND assigned_rider_id IS NULL`)
      .all();
    let cellDemand = 0;
    for (const o of readyOrders) {
      if (encodeGeohash(o.pickup_lat, o.pickup_lng, SURGE_PRECISION) === cell) {
        cellDemand += 1;
      }
    }

    const cellSupply = this.geoIndex.countOnlineInSurgeCell(cell);
    const ratio = cellDemand / Math.max(1, cellSupply);

    let multiplier = 1.0;
    if (ratio >= 2.0) multiplier = 2.0;
    else if (ratio >= 1.2) multiplier = 1.6;
    else if (ratio >= 0.8) multiplier = 1.3;
    else if (ratio >= 0.5 && cellDemand >= 2) multiplier = 1.15;

    if (cellDemand >= 5 && cellSupply <= 2) {
      multiplier = Math.max(multiplier, 2.2);
    }

    multiplier = Math.min(this.config.surgeMaxMultiplier, Math.round(multiplier * 100) / 100);
    return {
      multiplier,
      cell,
      demand: cellDemand,
      global_demand: demandRows?.cnt ?? cellDemand,
      supply: cellSupply,
      ratio: Math.round(ratio * 100) / 100,
    };
  }

  getAllSurgeZones() {
    const zones = new Map();
    const readyOrders = this.db
      .prepare(`SELECT pickup_lat, pickup_lng FROM orders WHERE status = 'READY' AND assigned_rider_id IS NULL`)
      .all();

    for (const o of readyOrders) {
      const cell = encodeGeohash(o.pickup_lat, o.pickup_lng, SURGE_PRECISION);
      zones.set(cell, { cell, demand: (zones.get(cell)?.demand || 0) + 1, supply: 0, lat: o.pickup_lat, lng: o.pickup_lng });
    }

    for (const rider of this.geoIndex.getAllActiveRiders()) {
      const cell = rider.surgeCell;
      const existing = zones.get(cell);
      if (existing) {
        existing.supply += 1;
      } else {
        zones.set(cell, { cell, demand: 0, supply: 1, lat: rider.lat, lng: rider.lng });
      }
    }

    const result = [];
    for (const z of zones.values()) {
      const ratio = z.demand / Math.max(1, z.supply);
      let multiplier = 1.0;
      if (this.config.surgeEnabled) {
        if (ratio >= 2.0) multiplier = 2.0;
        else if (ratio >= 1.2) multiplier = 1.6;
        else if (ratio >= 0.8) multiplier = 1.3;
        else if (ratio >= 0.5 && z.demand >= 2) multiplier = 1.15;
        if (z.demand >= 5 && z.supply <= 2) multiplier = Math.max(multiplier, 2.2);
        multiplier = Math.min(this.config.surgeMaxMultiplier, Math.round(multiplier * 100) / 100);
      }
      result.push({
        geohash_zone: z.cell,
        center: { lat: Math.round(z.lat * 10000) / 10000, lng: Math.round(z.lng * 10000) / 10000 },
        demand_ready_orders: z.demand,
        supply_online_riders: z.supply,
        ratio: Math.round(ratio * 100) / 100,
        surge_multiplier: multiplier,
      });
    }
    result.sort((a, b) => b.surge_multiplier - a.surge_multiplier || b.demand_ready_orders - a.demand_ready_orders);
    return result;
  }

  /**
   * Core worker logic: selects the best available rider (considering distance,
   * surge-expanded radius, and route-aware batching) and creates one atomic offer.
   */
  processOrderJob(orderId) {
    const now = Date.now();
    this.metrics.jobsProcessed += 1;

    const order = this.db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
    if (!order || order.status !== 'READY' || order.assigned_rider_id) {
      this.db
        .prepare(`UPDATE dispatch_jobs SET state = ?, updated_at = ? WHERE order_id = ?`)
        .run(order?.assigned_rider_id ? 'ASSIGNED' : 'CANCELLED', now, orderId);
      return null;
    }

    // If an active unexpired pending offer already exists, do nothing.
    const existingOffer = this.db
      .prepare(`SELECT id, expires_at FROM dispatch_offers WHERE order_id = ? AND status = 'PENDING'`)
      .get(orderId);
    if (existingOffer && existingOffer.expires_at > now) {
      return existingOffer;
    }

    const job = this.db.prepare('SELECT * FROM dispatch_jobs WHERE order_id = ?').get(orderId);
    let round = job?.round || 1;

    // Riders already tried in this round (rejected or expired).
    const triedRows = this.db
      .prepare(
        `SELECT DISTINCT rider_id FROM dispatch_offers
         WHERE order_id = ? AND round = ? AND status IN ('REJECTED','EXPIRED')`
      )
      .all(orderId, round);
    const triedSet = new Set(triedRows.map((r) => r.rider_id));

    // Surge dynamically expands search radius during high demand.
    const surgeInfo = this.getSurgeMultiplierForLocation(order.pickup_lat, order.pickup_lng);
    const searchRadiusKm = Math.min(
      this.config.dispatchMaxRadiusKm,
      this.config.dispatchBaseRadiusKm * (1 + (surgeInfo.multiplier - 1) * 0.6)
    );

    const nearby = this.geoIndex.findNearby(order.pickup_lat, order.pickup_lng, searchRadiusKm, 100);

    // Filter out riders who already hold a pending offer on ANY order? No — riders can
    // receive offers if they have remaining capacity, but prefer riders with fewest pending offers
    // and check exact DB capacity + online state.
    const candidates = this._scoreCandidates(order, nearby, triedSet, surgeInfo.multiplier);

    if (candidates.length === 0) {
      // If we skipped riders only because they were tried in this round, check whether
      // starting a new round finds someone (after a brief retry delay).
      this.metrics.noRiderRetries += 1;
      const shouldResetRound = triedSet.size > 0 && nearby.length > 0;
      const nextRound = shouldResetRound ? round + 1 : round;
      const nextAttempt = now + this.config.dispatchRetryDelayMs;

      this.db
        .prepare(
          `INSERT INTO dispatch_jobs (order_id, state, attempts, round, enqueued_at, next_attempt_at, last_error, updated_at)
           VALUES (?, 'QUEUED', 1, ?, ?, ?, 'NO_ELIGIBLE_RIDER', ?)
           ON CONFLICT(order_id) DO UPDATE SET
             state = 'QUEUED',
             attempts = attempts + 1,
             round = ?,
             next_attempt_at = ?,
             last_error = 'NO_ELIGIBLE_RIDER',
             updated_at = ?`
        )
        .run(orderId, nextRound, now, nextAttempt, now, nextRound, nextAttempt, now);

      this.enqueue(orderId, this.config.dispatchRetryDelayMs);
      return null;
    }

    const best = candidates[0];
    const offerId = makeId('off');
    const expiresAt = now + Math.round(this.config.dispatchOfferTimeoutSec * 1000);

    let createdOffer = null;
    try {
      this.db.transaction(() => {
        // Re-check inside atomic write tx.
        const freshOrder = this.db.prepare('SELECT status, assigned_rider_id, ready_at FROM orders WHERE id = ?').get(orderId);
        if (!freshOrder || freshOrder.status !== 'READY' || freshOrder.assigned_rider_id) {
          return;
        }
        const pendingCheck = this.db
          .prepare(`SELECT id FROM dispatch_offers WHERE order_id = ? AND status = 'PENDING'`)
          .get(orderId);
        if (pendingCheck) return;

        // Re-check rider capacity atomically before offering.
        const riderRow = this.db
          .prepare('SELECT id, online, active_orders, capacity FROM riders WHERE id = ?')
          .get(best.rider_id);
        if (!riderRow || riderRow.online !== 1 || riderRow.active_orders >= riderRow.capacity) {
          return;
        }

        this.db
          .prepare(
            `INSERT INTO dispatch_offers
             (id, order_id, rider_id, status, distance_km, detour_km, batched, surge_multiplier, round, offered_at, expires_at)
             VALUES (?, ?, ?, 'PENDING', ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            offerId,
            orderId,
            best.rider_id,
            Math.round(best.distance_km * 1000) / 1000,
            Math.round(best.detour_km * 1000) / 1000,
            best.batched ? 1 : 0,
            surgeInfo.multiplier,
            round,
            now,
            expiresAt
          );

        this.db
          .prepare(`UPDATE orders SET surge_multiplier = ?, updated_at = ? WHERE id = ?`)
          .run(surgeInfo.multiplier, now, orderId);

        this.db
          .prepare(
            `INSERT INTO dispatch_jobs (order_id, state, attempts, round, enqueued_at, next_attempt_at, last_error, updated_at)
             VALUES (?, 'OFFERED', 1, ?, ?, ?, NULL, ?)
             ON CONFLICT(order_id) DO UPDATE SET
               state = 'OFFERED',
               attempts = attempts + 1,
               next_attempt_at = ?,
               last_error = NULL,
               updated_at = ?`
          )
          .run(orderId, round, now, expiresAt, now, expiresAt, now);

        this.db
          .prepare(
            `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_id, actor_role, metadata_json, created_at)
             VALUES (?, 'OFFER_CREATED', 'READY', 'READY', ?, 'system', ?, ?)`
          )
          .run(
            orderId,
            best.rider_id,
            JSON.stringify({
              offer_id: offerId,
              rider_id: best.rider_id,
              distance_km: Math.round(best.distance_km * 1000) / 1000,
              batched: best.batched,
              detour_km: Math.round(best.detour_km * 1000) / 1000,
              surge_multiplier: surgeInfo.multiplier,
              expires_at: new Date(expiresAt).toISOString(),
            }),
            now
          );

        createdOffer = {
          offer_id: offerId,
          order_id: orderId,
          rider_id: best.rider_id,
          distance_km: Math.round(best.distance_km * 1000) / 1000,
          detour_km: Math.round(best.detour_km * 1000) / 1000,
          batched: best.batched,
          surge_multiplier: surgeInfo.multiplier,
          expires_at: new Date(expiresAt).toISOString(),
          ready_at: freshOrder.ready_at,
        };
      });
    } catch (err) {
      if (String(err.message).includes('UNIQUE constraint')) {
        // Another worker created a pending offer concurrently — safe no-op!
        return null;
      }
      throw err;
    }

    if (createdOffer) {
      this.metrics.offersCreated += 1;
      if (createdOffer.ready_at) {
        const latencyMs = Math.max(0, now - createdOffer.ready_at);
        this.metrics.dispatchLatenciesMs.push(latencyMs);
        if (this.metrics.dispatchLatenciesMs.length > 500) {
          this.metrics.dispatchLatenciesMs.shift();
        }
      }
      this.realtime.publishOrderEvent(orderId, 'offer_created', {
        offer_id: createdOffer.offer_id,
        rider_id: createdOffer.rider_id,
        distance_km: createdOffer.distance_km,
        batched: createdOffer.batched,
        surge_multiplier: createdOffer.surge_multiplier,
        expires_at: createdOffer.expires_at,
      });
    }

    return createdOffer;
  }

  _scoreCandidates(order, nearby, triedSet, surgeMultiplier) {
    if (nearby.length === 0) return [];

    // Bulk load DB rider state for candidates in one query.
    const ids = nearby.map((n) => n.rider_id).filter((id) => !triedSet.has(id));
    if (ids.length === 0) return [];

    const placeholders = ids.map(() => '?').join(',');
    const rows = this.db
      .prepare(
        `SELECT id, capacity, active_orders, online FROM riders WHERE id IN (${placeholders})`
      )
      .all(...ids);
    const riderMap = new Map(rows.map((r) => [r.id, r]));

    // Count existing active pending offers per rider to spread load fairly during bursts.
    const pendingRows = this.db
      .prepare(
        `SELECT rider_id, COUNT(*) AS cnt FROM dispatch_offers
         WHERE status = 'PENDING' AND expires_at > ? AND rider_id IN (${placeholders})
         GROUP BY rider_id`
      )
      .all(Date.now(), ...ids);
    const pendingCountMap = new Map(pendingRows.map((r) => [r.rider_id, r.cnt]));

    const scored = [];
    for (const n of nearby) {
      if (triedSet.has(n.rider_id)) continue;
      const r = riderMap.get(n.rider_id);
      if (!r || r.online !== 1 || r.active_orders >= r.capacity) continue;

      const pendingCount = pendingCountMap.get(n.rider_id) || 0;
      let batched = false;
      let detourKm = 0;

      if (r.active_orders > 0) {
        if (!this.config.batchEnabled) continue;

        // Check active order route compatibility (Bonus: Batching 2 orders on one route).
        const activeOrder = this.db
          .prepare(
            `SELECT id, status, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng
             FROM orders
             WHERE assigned_rider_id = ? AND status IN ('READY','PICKED_UP')
             LIMIT 1`
          )
          .get(n.rider_id);

        if (activeOrder) {
          detourKm = computeBatchDetourKm(
            { lat: n.lat, lng: n.lng },
            { lat: activeOrder.pickup_lat, lng: activeOrder.pickup_lng },
            { lat: activeOrder.dropoff_lat, lng: activeOrder.dropoff_lng },
            { lat: order.pickup_lat, lng: order.pickup_lng },
            { lat: order.dropoff_lat, lng: order.dropoff_lng },
            activeOrder.status === 'PICKED_UP'
          );
          if (detourKm > this.config.batchMaxDetourKm) {
            continue;
          }
          batched = true;
        }
      }

      // Score (lower is better):
      // - Base: distance to pickup
      // - Batching bonus: reward riders already heading along the same corridor
      // - Pending-offer penalty: prevent piling 10 simultaneous offers onto one rider
      // - Surge-awareness: slightly tighten penalty for busy riders during surge so load balances
      const pendingPenalty = pendingCount * (surgeMultiplier >= 1.3 ? 1.8 : 1.0);
      const effectiveCost = batched
        ? detourKm * 0.85 + pendingPenalty + 0.15
        : n.distance_km + pendingPenalty;

      scored.push({
        rider_id: n.rider_id,
        distance_km: n.distance_km,
        detour_km: detourKm,
        batched,
        active_orders: r.active_orders,
        capacity: r.capacity,
        pending_offers: pendingCount,
        score: effectiveCost,
      });
    }

    scored.sort((a, b) => a.score - b.score || a.distance_km - b.distance_km);
    return scored;
  }

  /**
   * Atomic offer acceptance inside BEGIN IMMEDIATE.
   * Guarantees zero double assignment, strict rider capacity, and strict timeout rejection.
   */
  acceptOffer(riderId, offerId, actor) {
    if (actor.role === 'rider' && actor.sub !== riderId) {
      throw forbidden('FORBIDDEN', 'Riders can only accept their own offers');
    }

    const now = Date.now();
    let result = null;
    let shouldReenqueueOrderId = null;

    this.db.transaction(() => {
      const offer = this.db.prepare('SELECT * FROM dispatch_offers WHERE id = ?').get(offerId);
      if (!offer) {
        throw notFound('OFFER_NOT_FOUND', `Dispatch offer '${offerId}' was not found`);
      }
      if (offer.rider_id !== riderId) {
        throw forbidden('OFFER_NOT_OWNED', 'This dispatch offer belongs to a different rider');
      }

      // Timeout race check: even if reaper hasn't ticked yet, reject late accept cleanly!
      if (offer.status === 'PENDING' && offer.expires_at <= now) {
        this.db
          .prepare(`UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = ? WHERE id = ? AND status = 'PENDING'`)
          .run(now, offerId);
        this.metrics.offersExpired += 1;
        this.metrics.lateAcceptsRejected += 1;
        shouldReenqueueOrderId = offer.order_id;
        throw conflict(
          'OFFER_EXPIRED',
          'Dispatch offer has expired and can no longer be accepted',
          {
            offer_id: offerId,
            order_id: offer.order_id,
            expired_at: new Date(offer.expires_at).toISOString(),
            server_time: new Date(now).toISOString(),
          }
        );
      }

      if (offer.status === 'EXPIRED') {
        this.metrics.lateAcceptsRejected += 1;
        throw conflict('OFFER_EXPIRED', 'Dispatch offer has already expired', {
          offer_id: offerId,
          order_id: offer.order_id,
          expired_at: new Date(offer.expires_at).toISOString(),
        });
      }

      if (offer.status !== 'PENDING') {
        this.metrics.doubleAssignAttemptsPrevented += 1;
        throw conflict(
          'OFFER_ALREADY_PROCESSED',
          `Dispatch offer is already in state '${offer.status}'`,
          { offer_id: offerId, status: offer.status }
        );
      }

      const order = this.db.prepare('SELECT * FROM orders WHERE id = ?').get(offer.order_id);
      if (!order) {
        throw notFound('ORDER_NOT_FOUND', `Order '${offer.order_id}' not found`);
      }
      if (order.status !== 'READY') {
        this.db
          .prepare(`UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = ? WHERE id = ?`)
          .run(now, offerId);
        throw conflict(
          'ORDER_NOT_READY',
          `Order is in state '${order.status}' and cannot be assigned`,
          { order_id: order.id, status: order.status }
        );
      }
      if (order.assigned_rider_id) {
        this.metrics.doubleAssignAttemptsPrevented += 1;
        throw conflict(
          'ORDER_ALREADY_ASSIGNED',
          'Order has already been assigned to another rider',
          { order_id: order.id, assigned_rider_id: order.assigned_rider_id }
        );
      }

      // Atomic conditional rider capacity reservation.
      const capRes = this.db
        .prepare(
          `UPDATE riders
           SET active_orders = active_orders + 1, version = version + 1, updated_at = ?
           WHERE id = ? AND online = 1 AND active_orders < capacity`
        )
        .run(now, riderId);

      if (capRes.changes !== 1) {
        const riderRow = this.db.prepare('SELECT online, active_orders, capacity FROM riders WHERE id = ?').get(riderId);
        this.db
          .prepare(`UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = ? WHERE id = ?`)
          .run(now, offerId);
        shouldReenqueueOrderId = offer.order_id;
        this.metrics.capacityRejects += 1;
        if (!riderRow || riderRow.online !== 1) {
          throw conflict('RIDER_OFFLINE', 'Rider is currently offline and cannot accept offers', {
            rider_id: riderId,
          });
        }
        throw conflict(
          'RIDER_AT_CAPACITY',
          `Rider has reached maximum capacity (${riderRow.active_orders}/${riderRow.capacity})`,
          { rider_id: riderId, active_orders: riderRow.active_orders, capacity: riderRow.capacity }
        );
      }

      // Claim the offer conditionally.
      const offerRes = this.db
        .prepare(
          `UPDATE dispatch_offers
           SET status = 'ACCEPTED', responded_at = ?
           WHERE id = ? AND rider_id = ? AND status = 'PENDING' AND expires_at > ?`
        )
        .run(now, offerId, riderId, now);

      if (offerRes.changes !== 1) {
        this.metrics.doubleAssignAttemptsPrevented += 1;
        throw conflict('OFFER_RACE_LOST', 'Offer could not be claimed due to concurrent update');
      }

      // Hard invariant: UNIQUE partial index prevents two ACTIVE assignments per order.
      const assignmentId = makeId('asg');
      try {
        this.db
          .prepare(
            `INSERT INTO assignments (id, order_id, rider_id, offer_id, status, batched, detour_km, surge_multiplier, assigned_at)
             VALUES (?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?)`
          )
          .run(
            assignmentId,
            order.id,
            riderId,
            offerId,
            offer.batched ? 1 : 0,
            offer.detour_km || 0,
            offer.surge_multiplier || 1.0,
            now
          );
      } catch (err) {
        if (String(err.message).includes('UNIQUE constraint')) {
          this.metrics.doubleAssignAttemptsPrevented += 1;
          throw conflict('ORDER_ALREADY_ASSIGNED', 'Order was already assigned concurrently');
        }
        throw err;
      }

      // Cancel any other stray offers for this order.
      this.db
        .prepare(
          `UPDATE dispatch_offers
           SET status = 'CANCELLED', responded_at = ?
           WHERE order_id = ? AND id != ? AND status = 'PENDING'`
        )
        .run(now, order.id, offerId);

      // Update order with assigned rider.
      const riderLoc = this.geoIndex.getRiderLocation(riderId);
      const updatedOrderDraft = {
        ...order,
        assigned_rider_id: riderId,
        batched: offer.batched ? 1 : 0,
        batch_detour_km: offer.detour_km || 0,
      };
      const eta = calculateEta(updatedOrderDraft, riderLoc, now);

      this.db
        .prepare(
          `UPDATE orders
           SET assigned_rider_id = ?, batched = ?, batch_detour_km = ?, eta_minutes = ?, assigned_at = ?, updated_at = ?, version = version + 1
           WHERE id = ? AND assigned_rider_id IS NULL`
        )
        .run(
          riderId,
          offer.batched ? 1 : 0,
          offer.detour_km || 0,
          eta.eta_minutes,
          now,
          now,
          order.id
        );

      this.db
        .prepare(`UPDATE dispatch_jobs SET state = 'ASSIGNED', updated_at = ? WHERE order_id = ?`)
        .run(now, order.id);

      this.db
        .prepare(
          `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_id, actor_role, metadata_json, created_at)
           VALUES (?, 'RIDER_ASSIGNED', 'READY', 'READY', ?, ?, ?, ?)`
        )
        .run(
          order.id,
          riderId,
          actor.role,
          JSON.stringify({
            assignment_id: assignmentId,
            offer_id: offerId,
            rider_id: riderId,
            batched: Boolean(offer.batched),
            detour_km: offer.detour_km || 0,
            surge_multiplier: offer.surge_multiplier || 1.0,
            eta_minutes: eta.eta_minutes,
          }),
          now
        );

      // Determine batch peer order IDs if rider carries >1 active orders.
      const batchPeers = this.db
        .prepare(
          `SELECT id FROM orders WHERE assigned_rider_id = ? AND status IN ('READY','PICKED_UP')`
        )
        .all(riderId)
        .map((r) => r.id);

      result = {
        assignment_id: assignmentId,
        offer_id: offerId,
        order_id: order.id,
        rider_id: riderId,
        status: 'ASSIGNED',
        batched: Boolean(offer.batched) || batchPeers.length > 1,
        batch_order_ids: batchPeers,
        detour_km: offer.detour_km || 0,
        surge_multiplier: offer.surge_multiplier || 1.0,
        eta,
        assigned_at: new Date(now).toISOString(),
        rider_location: riderLoc
          ? { lat: riderLoc.lat, lng: riderLoc.lng, online: riderLoc.online }
          : null,
      };
    });

    if (shouldReenqueueOrderId) {
      this.enqueue(shouldReenqueueOrderId, 0);
    }

    if (result) {
      this.metrics.offersAccepted += 1;
      if (result.batched) this.metrics.batchedAssignments += 1;

      this.realtime.publishOrderEvent(result.order_id, 'assignment', {
        assignment_id: result.assignment_id,
        rider_id: result.rider_id,
        batched: result.batched,
        batch_order_ids: result.batch_order_ids,
        surge_multiplier: result.surge_multiplier,
        rider_location: result.rider_location,
        eta: result.eta,
      });
      this.realtime.publishOrderEvent(result.order_id, 'eta', {
        eta: result.eta,
        rider_id: result.rider_id,
      });
    }

    return result;
  }

  rejectOffer(riderId, offerId, actor) {
    if (actor.role === 'rider' && actor.sub !== riderId) {
      throw forbidden('FORBIDDEN', 'Riders can only reject their own offers');
    }

    const now = Date.now();
    let orderId = null;

    this.db.transaction(() => {
      const offer = this.db.prepare('SELECT * FROM dispatch_offers WHERE id = ?').get(offerId);
      if (!offer) throw notFound('OFFER_NOT_FOUND', `Dispatch offer '${offerId}' was not found`);
      if (offer.rider_id !== riderId) {
        throw forbidden('OFFER_NOT_OWNED', 'This dispatch offer belongs to a different rider');
      }
      if (offer.status !== 'PENDING') {
        throw conflict('OFFER_ALREADY_PROCESSED', `Offer is already '${offer.status}'`);
      }

      this.db
        .prepare(`UPDATE dispatch_offers SET status = 'REJECTED', responded_at = ? WHERE id = ?`)
        .run(now, offerId);

      this.db
        .prepare(
          `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_id, actor_role, metadata_json, created_at)
           VALUES (?, 'OFFER_REJECTED', 'READY', 'READY', ?, ?, ?, ?)`
        )
        .run(offer.order_id, riderId, actor.role, JSON.stringify({ offer_id: offerId }), now);

      orderId = offer.order_id;
    });

    this.metrics.offersRejected += 1;
    if (orderId) {
      this.enqueue(orderId, 0);
    }
    return { offer_id: offerId, order_id: orderId, status: 'REJECTED' };
  }

  /**
   * Releases rider capacity when an assigned order is DELIVERED or CANCELLED.
   */
  releaseAssignment(orderId, finalStatus = 'COMPLETED') {
    const now = Date.now();
    const assignment = this.db
      .prepare(`SELECT * FROM assignments WHERE order_id = ? AND status = 'ACTIVE'`)
      .get(orderId);

    if (assignment) {
      this.db
        .prepare(`UPDATE assignments SET status = ?, ended_at = ? WHERE id = ? AND status = 'ACTIVE'`)
        .run(finalStatus, now, assignment.id);

      this.db
        .prepare(
          `UPDATE riders
           SET active_orders = MAX(0, active_orders - 1), version = version + 1, updated_at = ?
           WHERE id = ?`
        )
        .run(now, assignment.rider_id);
    }

    // Cancel any open pending offers if order was cancelled.
    if (finalStatus === 'CANCELLED') {
      this.db
        .prepare(
          `UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = ?
           WHERE order_id = ? AND status = 'PENDING'`
        )
        .run(now, orderId);
      this.db
        .prepare(`UPDATE dispatch_jobs SET state = 'CANCELLED', updated_at = ? WHERE order_id = ?`)
        .run(now, orderId);
    }
  }

  handleRiderOffline(riderId) {
    const now = Date.now();
    const expiredOffers = this.db
      .prepare(
        `SELECT id, order_id FROM dispatch_offers WHERE rider_id = ? AND status = 'PENDING'`
      )
      .all(riderId);

    if (expiredOffers.length === 0) return;

    this.db.transaction(() => {
      const upd = this.db.prepare(
        `UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = ? WHERE id = ? AND status = 'PENDING'`
      );
      for (const off of expiredOffers) {
        upd.run(now, off.id);
      }
    });

    this.metrics.offersExpired += expiredOffers.length;
    for (const off of expiredOffers) {
      this.realtime.publishOrderEvent(off.order_id, 'offer_expired', {
        offer_id: off.id,
        rider_id: riderId,
        reason: 'RIDER_OFFLINE',
      });
      this.enqueue(off.order_id, 0);
    }
  }

  /**
   * Sweeps timed-out pending offers and immediately re-dispatches to the next nearest rider.
   */
  sweepExpiredOffers(now = Date.now()) {
    const expired = this.db
      .prepare(
        `SELECT id, order_id, rider_id FROM dispatch_offers
         WHERE status = 'PENDING' AND expires_at <= ?`
      )
      .all(now);

    if (expired.length === 0) return 0;

    const upd = this.db.prepare(
      `UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = ? WHERE id = ? AND status = 'PENDING'`
    );
    const evStmt = this.db.prepare(
      `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_id, actor_role, metadata_json, created_at)
       VALUES (?, 'OFFER_EXPIRED', 'READY', 'READY', ?, 'system', ?, ?)`
    );

    const changed = [];
    this.db.transaction(() => {
      for (const off of expired) {
        const res = upd.run(now, off.id);
        if (res.changes === 1) {
          evStmt.run(off.order_id, off.rider_id, JSON.stringify({ offer_id: off.id, reason: 'TIMEOUT' }), now);
          changed.push(off);
        }
      }
    });

    this.metrics.offersExpired += changed.length;
    for (const off of changed) {
      this.realtime.publishOrderEvent(off.order_id, 'offer_expired', {
        offer_id: off.id,
        rider_id: off.rider_id,
        reason: 'TIMEOUT',
      });
      this.enqueue(off.order_id, 0);
    }
    return changed.length;
  }

  sweepDelayedJobs(now = Date.now()) {
    const due = this.db
      .prepare(
        `SELECT order_id FROM dispatch_jobs
         WHERE state = 'QUEUED' AND next_attempt_at <= ?
         LIMIT 50`
      )
      .all(now);

    for (const row of due) {
      this._pushQueue(row.order_id);
    }
  }

  getRiderOffers(riderId, includeAll = false) {
    const now = Date.now();
    // Auto-expire stale offers for this rider before responding so state is always crisp.
    this.db
      .prepare(
        `UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = ?
         WHERE rider_id = ? AND status = 'PENDING' AND expires_at <= ?`
      )
      .run(now, riderId, now);

    const rows = includeAll
      ? this.db
          .prepare(
            `SELECT * FROM dispatch_offers WHERE rider_id = ? ORDER BY offered_at DESC LIMIT 100`
          )
          .all(riderId)
      : this.db
          .prepare(
            `SELECT * FROM dispatch_offers
             WHERE rider_id = ? AND status = 'PENDING' AND expires_at > ?
             ORDER BY offered_at ASC`
          )
          .all(riderId, now);

    return rows.map((r) => ({
      offer_id: r.id,
      order_id: r.order_id,
      status: r.status,
      distance_km: r.distance_km,
      detour_km: r.detour_km,
      batched: Boolean(r.batched),
      surge_multiplier: r.surge_multiplier,
      round: r.round,
      offered_at: new Date(r.offered_at).toISOString(),
      expires_at: new Date(r.expires_at).toISOString(),
      remaining_sec: Math.max(0, Math.round((r.expires_at - now) / 100) / 10),
    }));
  }

  checkInvariants() {
    const doubleAssigned = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM (
           SELECT order_id FROM assignments WHERE status = 'ACTIVE'
           GROUP BY order_id HAVING COUNT(*) > 1
         )`
      )
      .get().cnt;

    const overCapacity = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM riders WHERE active_orders > capacity`)
      .get().cnt;

    const duplicatePendingOffers = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM (
           SELECT order_id FROM dispatch_offers WHERE status = 'PENDING'
           GROUP BY order_id HAVING COUNT(*) > 1
         )`
      )
      .get().cnt;

    return {
      double_assigned_orders: doubleAssigned,
      over_capacity_riders: overCapacity,
      duplicate_pending_offers: duplicatePendingOffers,
      invariants_holding: doubleAssigned === 0 && overCapacity === 0 && duplicatePendingOffers === 0,
    };
  }

  getStats() {
    const lat = this.metrics.dispatchLatenciesMs;
    const avgLatencyMs =
      lat.length > 0 ? Math.round((lat.reduce((a, b) => a + b, 0) / lat.length) * 10) / 10 : 0;
    const sorted = [...lat].sort((a, b) => a - b);
    const p95LatencyMs =
      sorted.length > 0 ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] : 0;

    return {
      queue_depth: this.queue.length,
      in_flight_jobs: this.inFlight.size,
      active_workers: this.activeWorkers,
      jobs_processed: this.metrics.jobsProcessed,
      offers_created: this.metrics.offersCreated,
      offers_accepted: this.metrics.offersAccepted,
      offers_rejected: this.metrics.offersRejected,
      offers_expired: this.metrics.offersExpired,
      late_accepts_rejected: this.metrics.lateAcceptsRejected,
      capacity_rejects: this.metrics.capacityRejects,
      double_assign_attempts_prevented: this.metrics.doubleAssignAttemptsPrevented,
      batched_assignments: this.metrics.batchedAssignments,
      no_rider_retries: this.metrics.noRiderRetries,
      avg_dispatch_latency_ms: avgLatencyMs,
      p95_dispatch_latency_ms: p95LatencyMs,
      offer_timeout_sec: this.config.dispatchOfferTimeoutSec,
      batch_enabled: this.config.batchEnabled,
      surge_enabled: this.config.surgeEnabled,
      invariants: this.checkInvariants(),
    };
  }
}

module.exports = { DispatchEngine };
