'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { loadConfig } = require('./config');
const { createLogger } = require('./core/logger');
const { Database } = require('./db/database');
const {
  AppError,
  badRequest,
  conflict,
  forbidden,
  notFound,
  tooManyRequests,
  unauthorized,
  unprocessable,
  formatErrorBody,
} = require('./core/errors');
const {
  VALID_ROLES,
  signJwt,
  verifyJwt,
  hashPassword,
  verifyPassword,
  extractTokenFromRequest,
  requireRoles,
  verifyWebhookSignature,
  hashPayload,
} = require('./core/auth');
const {
  requireObject,
  requireNonEmptyString,
  validateCoordinates,
  validatePositiveInt,
  validateEmail,
  roundMoney,
  normalizeCreateOrderPayload,
} = require('./core/validation');
const { assertLegalTransition, ORDER_STATUS } = require('./core/stateMachine');
const { encodeGeohash } = require('./core/geohash');
const { GeoIndex, GEOHASH_PRECISION } = require('./core/geoIndex');
const { calculateEta } = require('./core/eta');
const { RateLimiter } = require('./core/rateLimiter');
const { RealtimeGateway } = require('./core/realtime');
const { upgradeToWebSocket } = require('./core/websocket');
const { DispatchEngine } = require('./dispatch/dispatchEngine');
const { AiSupportService } = require('./support/aiSupport');
const { buildOpenApiSpec } = require('./docs/openapi');
const { renderDocsHtml } = require('./docs/swaggerHtml');
const { Router, readRawBody, parseJsonBody, sendJson, getClientIp } = require('./http/router');

function makeId(prefix) {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

function createApp(configOverrides = {}) {
  const config = loadConfig(configOverrides);
  const logger = createLogger(config.logLevel);
  const db = new Database(config.databasePath);
  const geoIndex = new GeoIndex(db, config, logger);
  const realtime = new RealtimeGateway();
  const rateLimiter = new RateLimiter(config);
  const dispatchEngine = new DispatchEngine({ db, geoIndex, realtime, config, logger });
  const aiSupport = new AiSupportService({ db, geoIndex, dispatchEngine, config, logger });

  geoIndex.hydrateFromDb();
  geoIndex.start();
  dispatchEngine.start();

  const router = new Router();
  const startedAt = Date.now();
  const publicIndexPath = path.join(__dirname, '..', 'public', 'index.html');
  let cachedDashboardHtml = null;

  // --- Helpers ---
  function serializeOrder(orderRow, includeEvents = false) {
    if (!orderRow) return null;
    const riderLoc = orderRow.assigned_rider_id
      ? geoIndex.getRiderLocation(orderRow.assigned_rider_id)
      : null;
    const eta = calculateEta(orderRow, riderLoc, Date.now());

    const obj = {
      id: orderRow.id,
      status: orderRow.status,
      payment_status: orderRow.payment_status,
      total: orderRow.total,
      customer_id: orderRow.customer_id,
      restaurant_id: orderRow.restaurant_id,
      assigned_rider_id: orderRow.assigned_rider_id,
      items: JSON.parse(orderRow.items_json || '[]'),
      pickup: { lat: orderRow.pickup_lat, lng: orderRow.pickup_lng },
      dropoff: { lat: orderRow.dropoff_lat, lng: orderRow.dropoff_lng },
      delivery_address: orderRow.delivery_address,
      prep_time_minutes: orderRow.prep_time_minutes,
      surge_multiplier: orderRow.surge_multiplier,
      batched: Boolean(orderRow.batched),
      batch_detour_km: orderRow.batch_detour_km || 0,
      eta_minutes: eta.eta_minutes,
      eta,
      rider_location: riderLoc
        ? {
            lat: riderLoc.lat,
            lng: riderLoc.lng,
            online: riderLoc.online,
            heading: riderLoc.heading,
            speed_kmh: riderLoc.emaSpeedMps ? Math.round(riderLoc.emaSpeedMps * 3.6 * 10) / 10 : null,
            last_seen_age_sec: riderLoc.age_sec,
          }
        : null,
      placed_at: new Date(orderRow.placed_at).toISOString(),
      accepted_at: orderRow.accepted_at ? new Date(orderRow.accepted_at).toISOString() : null,
      ready_at: orderRow.ready_at ? new Date(orderRow.ready_at).toISOString() : null,
      assigned_at: orderRow.assigned_at ? new Date(orderRow.assigned_at).toISOString() : null,
      picked_up_at: orderRow.picked_up_at ? new Date(orderRow.picked_up_at).toISOString() : null,
      delivered_at: orderRow.delivered_at ? new Date(orderRow.delivered_at).toISOString() : null,
      cancelled_at: orderRow.cancelled_at ? new Date(orderRow.cancelled_at).toISOString() : null,
      updated_at: new Date(orderRow.updated_at).toISOString(),
    };

    if (includeEvents) {
      obj.events = db
        .prepare(
          `SELECT id, event_type, from_status, to_status, actor_id, actor_role, metadata_json, created_at
           FROM order_events WHERE order_id = ? ORDER BY id ASC`
        )
        .all(orderRow.id)
        .map((e) => ({
          id: e.id,
          event_type: e.event_type,
          from_status: e.from_status,
          to_status: e.to_status,
          actor_id: e.actor_id,
          actor_role: e.actor_role,
          metadata: e.metadata_json ? JSON.parse(e.metadata_json) : null,
          created_at: new Date(e.created_at).toISOString(),
        }));
    }

    return obj;
  }

  function authenticate(req, query = {}) {
    const token = extractTokenFromRequest(req, query);
    return verifyJwt(token, config.jwtSecret);
  }

  function canViewOrder(order, actor) {
    if (actor.role === 'admin') return true;
    if (actor.role === 'customer') return order.customer_id === actor.sub;
    if (actor.role === 'restaurant') return order.restaurant_id === actor.sub;
    if (actor.role === 'rider') {
      if (order.assigned_rider_id === actor.sub) return true;
      const offer = db
        .prepare(`SELECT 1 FROM dispatch_offers WHERE order_id = ? AND rider_id = ? LIMIT 1`)
        .get(order.id, actor.sub);
      return Boolean(offer);
    }
    return false;
  }

  function applyRateLimit(req, res, bucket, maxRequests, identityKey) {
    const result = rateLimiter.check(bucket, identityKey, maxRequests);
    res.setHeader('X-RateLimit-Limit', String(result.limit));
    res.setHeader('X-RateLimit-Remaining', String(result.remaining));
    res.setHeader('X-RateLimit-Reset', String(result.resetAt));
    if (!result.allowed) {
      res.setHeader('Retry-After', String(result.retryAfterSec));
      throw tooManyRequests(
        `Too many requests in '${bucket}' bucket; retry in ${result.retryAfterSec}s`,
        { bucket, retry_after_sec: result.retryAfterSec, limit: result.limit }
      );
    }
  }

  function recordOrderEvent(orderId, eventType, fromStatus, toStatus, actorId, actorRole, metadata = null, now = Date.now()) {
    db.prepare(
      `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_id, actor_role, metadata_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(orderId, eventType, fromStatus, toStatus, actorId, actorRole, metadata ? JSON.stringify(metadata) : null, now);
  }

  function buildOpsSnapshot() {
    const orderCountsRows = db
      .prepare(`SELECT status, COUNT(*) AS cnt FROM orders GROUP BY status`)
      .all();
    const orderCounts = { PLACED: 0, ACCEPTED: 0, READY: 0, PICKED_UP: 0, DELIVERED: 0, CANCELLED: 0 };
    for (const r of orderCountsRows) orderCounts[r.status] = r.cnt;

    const ridersDb = db
      .prepare(`SELECT id, name, capacity, active_orders, online, lat, lng, ema_speed_mps, last_seen_at FROM riders LIMIT 250`)
      .all();

    const riders = ridersDb.map((r) => {
      const live = geoIndex.getRiderLocation(r.id);
      return {
        id: r.id,
        name: r.name,
        capacity: r.capacity,
        active_orders: r.active_orders,
        online: live ? live.online : r.online === 1,
        lat: live ? live.lat : r.lat,
        lng: live ? live.lng : r.lng,
        speed_kmh: live?.emaSpeedMps ? Math.round(live.emaSpeedMps * 3.6 * 10) / 10 : null,
      };
    });

    const restaurants = db
      .prepare(`SELECT id, name, lat, lng FROM restaurants LIMIT 100`)
      .all();

    const activeOrders = db
      .prepare(
        `SELECT id, status, assigned_rider_id, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, batched, surge_multiplier, eta_minutes, total
         FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED') ORDER BY updated_at DESC LIMIT 120`
      )
      .all();

    return {
      timestamp: new Date().toISOString(),
      uptime_sec: Math.round((Date.now() - startedAt) / 1000),
      order_counts: orderCounts,
      riders,
      restaurants,
      active_orders: activeOrders,
      dispatch: dispatchEngine.getStats(),
      geo: geoIndex.getStats(),
      surge_zones: dispatchEngine.getAllSurgeZones(),
      delay_breakdown: aiSupport.getDelayBreakdown(),
      realtime_clients: realtime.getClientCount(),
      rate_limiter_blocked: rateLimiter.blockedCount,
    };
  }

  // --- Routes: UI & Docs ---
  router.get('/', (req, res) => {
    if (!cachedDashboardHtml && fs.existsSync(publicIndexPath)) {
      cachedDashboardHtml = fs.readFileSync(publicIndexPath, 'utf8');
    }
    const html = cachedDashboardHtml || '<h1>Tomato Live Backend Running</h1><p>Visit <a href="/docs">/docs</a></p>';
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });

  router.get('/docs', (req, res) => {
    const html = renderDocsHtml();
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });

  router.get('/openapi.json', (req, res) => {
    const proto = req.headers['x-forwarded-proto'] || 'http';
    const host = req.headers.host || `localhost:${config.port}`;
    sendJson(res, 200, buildOpenApiSpec(`${proto}://${host}`));
  });

  // --- Routes: Health & Ops ---
  router.get('/health', (req, res) => {
    const invariants = dispatchEngine.checkInvariants();
    sendJson(res, 200, {
      status: invariants.invariants_holding ? 'ok' : 'degraded',
      uptime_sec: Math.round((Date.now() - startedAt) / 1000),
      online_riders: geoIndex.getOnlineCount(),
      dispatch_queue_depth: dispatchEngine.queue.length,
      realtime_clients: realtime.getClientCount(),
      eval_hooks_enabled: config.enableEvalHooks,
      invariants,
    });
  });

  router.get('/api/ops/metrics', (req, res) => {
    const totalOrders = db.prepare('SELECT COUNT(*) AS cnt FROM orders').get().cnt;
    const byStatus = db.prepare('SELECT status, COUNT(*) AS cnt FROM orders GROUP BY status').all();
    const statusMap = {};
    for (const r of byStatus) statusMap[r.status] = r.cnt;

    sendJson(res, 200, {
      timestamp: new Date().toISOString(),
      uptime_sec: Math.round((Date.now() - startedAt) / 1000),
      orders: { total: totalOrders, by_status: statusMap },
      dispatch: dispatchEngine.getStats(),
      geo: geoIndex.getStats(),
      surge_zones: dispatchEngine.getAllSurgeZones(),
      delay_breakdown: aiSupport.getDelayBreakdown(),
      realtime: {
        connected_clients: realtime.getClientCount(),
        events_published: realtime.eventsPublished,
      },
      rate_limiter: {
        enabled: config.rateLimitEnabled,
        blocked_total: rateLimiter.blockedCount,
      },
    });
  });

  router.get('/api/ops/surge', (req, res) => {
    sendJson(res, 200, {
      surge_enabled: config.surgeEnabled,
      max_multiplier: config.surgeMaxMultiplier,
      zones: dispatchEngine.getAllSurgeZones(),
    });
  });

  router.get('/api/ops/snapshot', (req, res) => {
    sendJson(res, 200, buildOpsSnapshot());
  });

  router.get('/api/ops/stream', (req, res) => {
    realtime.addOpsClient(res, buildOpsSnapshot());
  });

  // --- Routes: Auth (M1) ---
  router.post('/api/auth/register', async (req, res, ctx) => {
    applyRateLimit(req, res, 'auth', config.rateLimitAuthMax, ctx.ip);
    const body = requireObject(ctx.body);
    const email = validateEmail(body.email);
    const password = requireNonEmptyString(body.password, 'password', 128);
    if (password.length < 6) {
      throw unprocessable('VALIDATION_ERROR', 'password must be at least 6 characters', { field: 'password' });
    }
    const name = requireNonEmptyString(body.name, 'name', 120);
    const role = requireNonEmptyString(body.role, 'role', 32).toLowerCase();
    if (!VALID_ROLES.has(role)) {
      throw unprocessable('VALIDATION_ERROR', `role must be one of: ${Array.from(VALID_ROLES).join(', ')}`, {
        field: 'role',
      });
    }

    const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
    if (existing) {
      throw conflict('EMAIL_EXISTS', 'An account with this email already exists');
    }

    const now = Date.now();
    const userId = makeId(role === 'rider' ? 'rid' : role === 'restaurant' ? 'rest' : role === 'admin' ? 'adm' : 'cust');
    const pwHash = hashPassword(password);
    const coords =
      body.lat !== undefined && body.lng !== undefined
        ? validateCoordinates(body.lat, body.lng, 'location')
        : config.defaultCityCenter;
    const capacity = body.capacity !== undefined ? validatePositiveInt(body.capacity, 'capacity', 1, 10) : 2;

    db.transaction(() => {
      db.prepare(
        `INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES (?, ?, ?, ?, ?, ?)`
      ).run(userId, email, pwHash, name, role, now);

      if (role === 'restaurant') {
        db.prepare(
          `INSERT INTO restaurants (id, owner_user_id, name, lat, lng, geohash, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).run(userId, userId, name, coords.lat, coords.lng, encodeGeohash(coords.lat, coords.lng, GEOHASH_PRECISION), now);
      } else if (role === 'rider') {
        db.prepare(
          `INSERT INTO riders (id, user_id, name, capacity, active_orders, online, lat, lng, geohash, last_seen_at, updated_at)
           VALUES (?, ?, ?, ?, 0, 0, ?, ?, ?, NULL, ?)`
        ).run(userId, userId, name, capacity, coords.lat, coords.lng, encodeGeohash(coords.lat, coords.lng, GEOHASH_PRECISION), now);
      }
    });

    const token = signJwt({ sub: userId, role, name, email }, config.jwtSecret, config.jwtExpiresInSec);
    sendJson(res, 201, {
      token,
      user: { id: userId, email, name, role, ...(role === 'rider' ? { capacity } : {}) },
    });
  });

  router.post('/api/auth/login', async (req, res, ctx) => {
    applyRateLimit(req, res, 'auth', config.rateLimitAuthMax, ctx.ip);
    const body = requireObject(ctx.body);
    const email = validateEmail(body.email);
    const password = requireNonEmptyString(body.password, 'password', 128);

    const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    if (!user || !verifyPassword(password, user.password_hash)) {
      throw unauthorized('INVALID_CREDENTIALS', 'Invalid email or password');
    }

    const token = signJwt(
      { sub: user.id, role: user.role, name: user.name, email: user.email },
      config.jwtSecret,
      config.jwtExpiresInSec
    );
    sendJson(res, 200, {
      token,
      user: { id: user.id, email: user.email, name: user.name, role: user.role },
    });
  });

  router.get('/api/auth/me', (req, res, ctx) => {
    const actor = authenticate(req, ctx.query);
    sendJson(res, 200, {
      id: actor.sub,
      role: actor.role,
      name: actor.name,
      email: actor.email,
    });
  });

  // --- Routes: Eval Test Hooks (exact contract from brief!) ---
  router.post('/api/eval/actors', (req, res, ctx) => {
    if (!config.enableEvalHooks) {
      throw forbidden('EVAL_HOOKS_DISABLED', 'Evaluation hooks are disabled on this server');
    }
    const body = requireObject(ctx.body);
    const riderCount = body.riders !== undefined ? validatePositiveInt(body.riders, 'riders', 0, 500) : 1;
    const restCount = body.restaurants !== undefined ? validatePositiveInt(body.restaurants, 'restaurants', 0, 200) : 1;
    const custCount = body.customers !== undefined ? validatePositiveInt(body.customers, 'customers', 0, 500) : 1;
    const capacity = body.rider_capacity !== undefined ? validatePositiveInt(body.rider_capacity, 'rider_capacity', 1, 10) : 2;
    const near =
      body.near && typeof body.near === 'object'
        ? validateCoordinates(body.near.lat, body.near.lng, 'near')
        : config.defaultCityCenter;

    const now = Date.now();
    const riders = [];
    const restaurants = [];
    const customers = [];
    // Fast placeholder hash for eval-only actors (tokens are issued immediately).
    const evalPwHash = hashPassword(crypto.randomBytes(12).toString('hex'));

    const insertUser = db.prepare(
      `INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES (?, ?, ?, ?, ?, ?)`
    );
    const insertRest = db.prepare(
      `INSERT INTO restaurants (id, owner_user_id, name, lat, lng, geohash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`
    );
    const insertRider = db.prepare(
      `INSERT INTO riders (id, user_id, name, capacity, active_orders, online, lat, lng, geohash, ema_speed_mps, last_seen_at, updated_at)
       VALUES (?, ?, ?, ?, 0, 1, ?, ?, ?, 6.1, ?, ?)`
    );

    db.transaction(() => {
      for (let i = 0; i < riderCount; i++) {
        const id = makeId('rid');
        const name = `Eval Rider ${i + 1}`;
        const email = `${id}@eval.tomato.local`;
        const jitterLat = near.lat + (Math.random() - 0.5) * 0.008;
        const jitterLng = near.lng + (Math.random() - 0.5) * 0.008;
        const gh = encodeGeohash(jitterLat, jitterLng, GEOHASH_PRECISION);

        insertUser.run(id, email, evalPwHash, name, 'rider', now);
        insertRider.run(id, id, name, capacity, jitterLat, jitterLng, gh, now, now);

        const token = signJwt({ sub: id, role: 'rider', name, email }, config.jwtSecret, config.jwtExpiresInSec);
        riders.push({ id, token, capacity, lat: jitterLat, lng: jitterLng });
      }

      for (let i = 0; i < restCount; i++) {
        const id = makeId('rest');
        const name = `Eval Kitchen ${i + 1}`;
        const email = `${id}@eval.tomato.local`;
        const jitterLat = near.lat + (Math.random() - 0.5) * 0.004;
        const jitterLng = near.lng + (Math.random() - 0.5) * 0.004;
        const gh = encodeGeohash(jitterLat, jitterLng, GEOHASH_PRECISION);

        insertUser.run(id, email, evalPwHash, name, 'restaurant', now);
        insertRest.run(id, id, name, jitterLat, jitterLng, gh, now);

        const token = signJwt({ sub: id, role: 'restaurant', name, email }, config.jwtSecret, config.jwtExpiresInSec);
        restaurants.push({ id, token, lat: jitterLat, lng: jitterLng });
      }

      for (let i = 0; i < custCount; i++) {
        const id = makeId('cust');
        const name = `Eval Customer ${i + 1}`;
        const email = `${id}@eval.tomato.local`;
        insertUser.run(id, email, evalPwHash, name, 'customer', now);

        const token = signJwt({ sub: id, role: 'customer', name, email }, config.jwtSecret, config.jwtExpiresInSec);
        customers.push({ id, token });
      }
    });

    // Register eval riders in hot GeoIndex immediately.
    for (const r of riders) {
      geoIndex.updateLocation(r.id, { lat: r.lat, lng: r.lng, speedMps: 6.1, timestamp: now, recordHistory: false });
    }

    sendJson(res, 201, { riders, restaurants, customers });
  });

  // --- Routes: Orders (M2) ---
  router.post('/api/orders', (req, res, ctx) => {
    const actor = authenticate(req, ctx.query);
    requireRoles(actor, 'customer', 'admin');
    applyRateLimit(req, res, 'orders', config.rateLimitDefaultMax, actor.sub);

    const idempotencyKeyRaw = req.headers['idempotency-key'];
    const idempotencyKey = typeof idempotencyKeyRaw === 'string' ? idempotencyKeyRaw.trim() : '';
    if (!idempotencyKey) {
      throw badRequest('MISSING_IDEMPOTENCY_KEY', 'Idempotency-Key header is required for POST /api/orders');
    }
    if (idempotencyKey.length > 160) {
      throw unprocessable('VALIDATION_ERROR', 'Idempotency-Key must be <= 160 characters');
    }

    const requestHash = hashPayload(ctx.body);
    const existingKey = db
      .prepare(`SELECT * FROM idempotency_keys WHERE idempotency_key = ? AND actor_id = ?`)
      .get(idempotencyKey, actor.sub);

    if (existingKey) {
      if (existingKey.request_hash !== requestHash) {
        throw conflict(
          'IDEMPOTENCY_KEY_CONFLICT',
          'Idempotency-Key was already used with a different request payload'
        );
      }
      res.setHeader('X-Idempotent-Replay', 'true');
      return sendJson(res, 200, JSON.parse(existingKey.response_json));
    }

    const payload = normalizeCreateOrderPayload(ctx.body);
    const restaurant = db.prepare('SELECT * FROM restaurants WHERE id = ?').get(payload.restaurantId);
    if (!restaurant) {
      throw notFound('RESTAURANT_NOT_FOUND', `Restaurant '${payload.restaurantId}' was not found`);
    }

    const now = Date.now();
    const orderId = makeId('ord');
    const surgeInfo = dispatchEngine.getSurgeMultiplierForLocation(restaurant.lat, restaurant.lng);
    const eta = calculateEta(
      {
        status: ORDER_STATUS.PLACED,
        pickup_lat: restaurant.lat,
        pickup_lng: restaurant.lng,
        dropoff_lat: payload.dropoff.lat,
        dropoff_lng: payload.dropoff.lng,
        prep_time_minutes: payload.prepTimeMinutes,
        batched: 0,
        batch_detour_km: 0,
      },
      null,
      now
    );

    let responsePayload = null;
    try {
      db.transaction(() => {
        // Re-check inside atomic write tx to prevent parallel duplicate race.
        const raced = db
          .prepare(`SELECT * FROM idempotency_keys WHERE idempotency_key = ? AND actor_id = ?`)
          .get(idempotencyKey, actor.sub);
        if (raced) {
          if (raced.request_hash !== requestHash) {
            throw conflict('IDEMPOTENCY_KEY_CONFLICT', 'Idempotency-Key reused with different payload');
          }
          responsePayload = { replay: true, body: JSON.parse(raced.response_json) };
          return;
        }

        db.prepare(
          `INSERT INTO orders
           (id, customer_id, restaurant_id, assigned_rider_id, status, payment_status, items_json, total,
            pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, delivery_address, prep_time_minutes,
            surge_multiplier, eta_minutes, placed_at, updated_at)
           VALUES (?, ?, ?, NULL, 'PLACED', 'PENDING', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          orderId,
          actor.sub,
          restaurant.id,
          JSON.stringify(payload.items),
          payload.total,
          restaurant.lat,
          restaurant.lng,
          payload.dropoff.lat,
          payload.dropoff.lng,
          payload.deliveryAddress,
          payload.prepTimeMinutes,
          surgeInfo.multiplier,
          eta.eta_minutes,
          now,
          now
        );

        recordOrderEvent(
          orderId,
          'ORDER_PLACED',
          null,
          ORDER_STATUS.PLACED,
          actor.sub,
          actor.role,
          { total: payload.total, surge_multiplier: surgeInfo.multiplier },
          now
        );

        const orderRow = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
        const body = serializeOrder(orderRow, true);

        db.prepare(
          `INSERT INTO idempotency_keys (idempotency_key, actor_id, request_hash, status_code, response_json, created_at)
           VALUES (?, ?, ?, 201, ?, ?)`
        ).run(idempotencyKey, actor.sub, requestHash, JSON.stringify(body), now);

        responsePayload = { replay: false, body };
      });
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw err;
    }

    if (responsePayload.replay) {
      res.setHeader('X-Idempotent-Replay', 'true');
      return sendJson(res, 200, responsePayload.body);
    }

    realtime.publishOrderEvent(orderId, 'status', {
      status: ORDER_STATUS.PLACED,
      payment_status: 'PENDING',
      surge_multiplier: surgeInfo.multiplier,
      eta,
    });
    sendJson(res, 201, responsePayload.body);
  });

  router.get('/api/orders', (req, res, ctx) => {
    const actor = authenticate(req, ctx.query);
    let rows;
    if (actor.role === 'admin') {
      rows = db.prepare('SELECT * FROM orders ORDER BY placed_at DESC LIMIT 100').all();
    } else if (actor.role === 'customer') {
      rows = db.prepare('SELECT * FROM orders WHERE customer_id = ? ORDER BY placed_at DESC LIMIT 100').all(actor.sub);
    } else if (actor.role === 'restaurant') {
      rows = db.prepare('SELECT * FROM orders WHERE restaurant_id = ? ORDER BY placed_at DESC LIMIT 100').all(actor.sub);
    } else {
      rows = db.prepare('SELECT * FROM orders WHERE assigned_rider_id = ? ORDER BY placed_at DESC LIMIT 100').all(actor.sub);
    }
    sendJson(res, 200, { orders: rows.map((r) => serializeOrder(r, false)) });
  });

  router.get('/api/orders/:id', (req, res, ctx) => {
    const actor = authenticate(req, ctx.query);
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(ctx.params.id);
    if (!order) {
      throw notFound('ORDER_NOT_FOUND', `Order '${ctx.params.id}' was not found`);
    }
    if (!canViewOrder(order, actor)) {
      throw forbidden('ORDER_NOT_OWNED', 'You do not have access to this order');
    }
    sendJson(res, 200, serializeOrder(order, true));
  });

  router.post('/api/orders/:id/status', (req, res, ctx) => {
    const actor = authenticate(req, ctx.query);
    applyRateLimit(req, res, 'status', config.rateLimitDefaultMax, actor.sub);
    const body = requireObject(ctx.body);
    const targetStatus = requireNonEmptyString(body.status, 'status', 32).toUpperCase();
    const now = Date.now();

    let updatedOrder = null;
    let shouldDispatch = false;

    db.transaction(() => {
      const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(ctx.params.id);
      if (!order) {
        throw notFound('ORDER_NOT_FOUND', `Order '${ctx.params.id}' was not found`);
      }

      assertLegalTransition(order, targetStatus, actor);

      const colTime =
        targetStatus === ORDER_STATUS.ACCEPTED ? 'accepted_at'
        : targetStatus === ORDER_STATUS.READY ? 'ready_at'
        : targetStatus === ORDER_STATUS.PICKED_UP ? 'picked_up_at'
        : targetStatus === ORDER_STATUS.DELIVERED ? 'delivered_at'
        : targetStatus === ORDER_STATUS.CANCELLED ? 'cancelled_at'
        : null;

      const riderLoc = order.assigned_rider_id ? geoIndex.getRiderLocation(order.assigned_rider_id) : null;
      const eta = calculateEta({ ...order, status: targetStatus }, riderLoc, now);

      if (colTime) {
        db.prepare(
          `UPDATE orders SET status = ?, ${colTime} = ?, eta_minutes = ?, updated_at = ?, version = version + 1 WHERE id = ?`
        ).run(targetStatus, now, eta.eta_minutes, now, order.id);
      } else {
        db.prepare(
          `UPDATE orders SET status = ?, eta_minutes = ?, updated_at = ?, version = version + 1 WHERE id = ?`
        ).run(targetStatus, eta.eta_minutes, now, order.id);
      }

      recordOrderEvent(order.id, 'STATUS_CHANGED', order.status, targetStatus, actor.sub, actor.role, body.reason ? { reason: String(body.reason).slice(0, 200) } : null, now);

      if (targetStatus === ORDER_STATUS.READY) {
        // Persist dispatch job inside the same transaction so crashes never lose work.
        db.prepare(
          `INSERT INTO dispatch_jobs (order_id, state, attempts, round, enqueued_at, next_attempt_at, updated_at)
           VALUES (?, 'QUEUED', 0, 1, ?, ?, ?)
           ON CONFLICT(order_id) DO NOTHING`
        ).run(order.id, now, now, now);
        shouldDispatch = true;
      } else if (targetStatus === ORDER_STATUS.DELIVERED) {
        dispatchEngine.releaseAssignment(order.id, 'COMPLETED');
      } else if (targetStatus === ORDER_STATUS.CANCELLED) {
        dispatchEngine.releaseAssignment(order.id, 'CANCELLED');
      }

      updatedOrder = db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id);
    });

    const serialized = serializeOrder(updatedOrder, true);
    realtime.publishOrderEvent(serialized.id, 'status', {
      status: serialized.status,
      assigned_rider_id: serialized.assigned_rider_id,
      eta: serialized.eta,
    });

    // Enqueue onto async worker queue AFTER HTTP response state commit (NEVER inline dispatch!).
    if (shouldDispatch) {
      dispatchEngine.enqueue(serialized.id, 0);
    }

    sendJson(res, 200, serialized);
  });

  // --- Routes: Realtime SSE Tracking (M5) ---
  router.get('/api/orders/:id/track', (req, res, ctx) => {
    const actor = authenticate(req, ctx.query);
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(ctx.params.id);
    if (!order) {
      throw notFound('ORDER_NOT_FOUND', `Order '${ctx.params.id}' was not found`);
    }
    if (!canViewOrder(order, actor)) {
      throw forbidden('ORDER_NOT_OWNED', 'You do not have access to track this order');
    }

    const lastEventId = req.headers['last-event-id'] || ctx.query.last_event_id || null;
    const snapshot = serializeOrder(order, true);
    realtime.addOrderSseClient(order.id, res, snapshot, lastEventId);
  });

  // --- Routes: Riders & Dispatch (M3 + M4) ---
  router.get('/api/riders/nearby', (req, res, ctx) => {
    const actor = authenticate(req, ctx.query);
    requireRoles(actor, 'admin', 'restaurant', 'customer');
    const coords = validateCoordinates(ctx.query.lat, ctx.query.lng, 'query');
    const radiusKm = ctx.query.radius_km ? Math.min(25, Math.max(0.2, Number(ctx.query.radius_km))) : 5;
    const riders = geoIndex.findNearby(coords.lat, coords.lng, radiusKm, 50);
    sendJson(res, 200, { count: riders.length, radius_km: radiusKm, riders });
  });

  router.get('/api/riders/:id', (req, res, ctx) => {
    const actor = authenticate(req, ctx.query);
    if (actor.role === 'rider' && actor.sub !== ctx.params.id) {
      throw forbidden('FORBIDDEN', 'Riders can only view their own profile');
    }
    const rider = db.prepare('SELECT * FROM riders WHERE id = ?').get(ctx.params.id);
    if (!rider) throw notFound('RIDER_NOT_FOUND', `Rider '${ctx.params.id}' was not found`);
    const live = geoIndex.getRiderLocation(rider.id);
    sendJson(res, 200, {
      id: rider.id,
      name: rider.name,
      capacity: rider.capacity,
      active_orders: rider.active_orders,
      online: live ? live.online : rider.online === 1,
      location: live
        ? { lat: live.lat, lng: live.lng, heading: live.heading, speed_mps: live.speedMps, age_sec: live.age_sec }
        : null,
    });
  });

  router.post('/api/riders/:id/location', (req, res, ctx) => {
    const actor = authenticate(req, ctx.query);
    requireRoles(actor, 'rider', 'admin');
    const riderId = ctx.params.id;
    if (actor.role === 'rider' && actor.sub !== riderId) {
      throw forbidden('FORBIDDEN', 'Riders can only update their own location');
    }
    applyRateLimit(req, res, 'location', config.rateLimitLocationMax, riderId);

    const rider = db.prepare('SELECT id, online, active_orders, capacity FROM riders WHERE id = ?').get(riderId);
    if (!rider) {
      throw notFound('RIDER_NOT_FOUND', `Rider '${riderId}' was not found`);
    }

    const body = requireObject(ctx.body);
    const coords = validateCoordinates(body.lat, body.lng, 'body');
    const heading = body.heading !== undefined && body.heading !== null ? Number(body.heading) : null;
    const speedMps = body.speed_mps !== undefined && body.speed_mps !== null ? Number(body.speed_mps) : null;
    const ts = Date.now();

    const entry = geoIndex.updateLocation(riderId, {
      lat: coords.lat,
      lng: coords.lng,
      heading: Number.isFinite(heading) ? heading : null,
      speedMps: Number.isFinite(speedMps) ? speedMps : null,
      timestamp: ts,
    });

    // If rider was previously offline in DB, mark online immediately so dispatch can pick them up.
    if (rider.online !== 1) {
      db.prepare('UPDATE riders SET online = 1, lat = ?, lng = ?, geohash = ?, last_seen_at = ?, updated_at = ? WHERE id = ?')
        .run(coords.lat, coords.lng, entry.geohash, ts, ts, riderId);
    }

    // Broadcast live location + recalculated ETA to all active orders assigned to this rider.
    if (rider.active_orders > 0) {
      const activeOrders = db
        .prepare(`SELECT * FROM orders WHERE assigned_rider_id = ? AND status IN ('READY','PICKED_UP')`)
        .all(riderId);

      for (const order of activeOrders) {
        const eta = calculateEta(order, entry, ts);
        realtime.publishOrderEvent(order.id, 'location', {
          rider_id: riderId,
          lat: entry.lat,
          lng: entry.lng,
          heading: entry.heading,
          speed_kmh: eta.speed_kmh,
          eta,
        });
        realtime.publishOrderEvent(order.id, 'eta', {
          rider_id: riderId,
          eta,
        });
      }
    }

    sendJson(res, 200, {
      rider_id: riderId,
      online: true,
      lat: entry.lat,
      lng: entry.lng,
      geohash: entry.geohash,
      speed_kmh: Math.round(entry.emaSpeedMps * 3.6 * 10) / 10,
      recorded_at: new Date(ts).toISOString(),
    });
  });

  router.post('/api/riders/:id/offline', (req, res, ctx) => {
    const actor = authenticate(req, ctx.query);
    requireRoles(actor, 'rider', 'admin');
    const riderId = ctx.params.id;
    if (actor.role === 'rider' && actor.sub !== riderId) {
      throw forbidden('FORBIDDEN', 'Riders can only go offline themselves');
    }
    geoIndex.markOffline(riderId, true);
    dispatchEngine.handleRiderOffline(riderId);
    sendJson(res, 200, { rider_id: riderId, online: false });
  });

  // Exact test hook contract: GET /api/riders/:id/offers
  router.get('/api/riders/:id/offers', (req, res, ctx) => {
    const actor = authenticate(req, ctx.query);
    requireRoles(actor, 'rider', 'admin');
    const riderId = ctx.params.id;
    if (actor.role === 'rider' && actor.sub !== riderId) {
      throw forbidden('FORBIDDEN', 'Riders can only view their own offers');
    }
    const includeAll = ctx.query.include_all === 'true';
    const offers = dispatchEngine.getRiderOffers(riderId, includeAll);
    sendJson(res, 200, { offers });
  });

  router.post('/api/riders/:id/offers/:offerId/accept', (req, res, ctx) => {
    const actor = authenticate(req, ctx.query);
    requireRoles(actor, 'rider', 'admin');
    const result = dispatchEngine.acceptOffer(ctx.params.id, ctx.params.offerId, actor);
    sendJson(res, 200, result);
  });

  router.post('/api/riders/:id/offers/:offerId/reject', (req, res, ctx) => {
    const actor = authenticate(req, ctx.query);
    requireRoles(actor, 'rider', 'admin');
    const result = dispatchEngine.rejectOffer(ctx.params.id, ctx.params.offerId, actor);
    sendJson(res, 200, result);
  });

  // --- Routes: Payments Webhook (M6) ---
  router.post('/api/payments/webhook', (req, res, ctx) => {
    // 1. Verify HMAC-SHA256 signature against EXACT raw body + replay window.
    const sigHeader = req.headers['x-signature'];
    const verified = verifyWebhookSignature(
      ctx.rawBody,
      sigHeader,
      config.paymentWebhookSecret,
      config.paymentWebhookToleranceSec
    );

    const body = requireObject(ctx.body);
    const eventId = requireNonEmptyString(body.id, 'id', 160);
    const eventType = requireNonEmptyString(body.type, 'type', 80);
    const data = requireObject(body.data, 'data');
    const orderId = requireNonEmptyString(data.order_id, 'data.order_id', 128);
    const amount = data.amount !== undefined && data.amount !== null ? roundMoney(Number(data.amount)) : null;

    // 2. Idempotency check on event_id.
    const prior = db.prepare('SELECT * FROM payment_events WHERE event_id = ?').get(eventId);
    if (prior) {
      return sendJson(res, 200, {
        received: true,
        duplicate: true,
        idempotent: true,
        event_id: eventId,
        order_id: prior.order_id,
        status: prior.status,
      });
    }

    const now = Date.now();
    let result = null;
    let publishStatusEvent = null;

    db.transaction(() => {
      // Re-check inside atomic write tx.
      const raced = db.prepare('SELECT * FROM payment_events WHERE event_id = ?').get(eventId);
      if (raced) {
        result = {
          received: true,
          duplicate: true,
          idempotent: true,
          event_id: eventId,
          order_id: raced.order_id,
          status: raced.status,
        };
        return;
      }

      const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
      if (!order) {
        throw notFound('ORDER_NOT_FOUND', `Order '${orderId}' not found`);
      }

      if (amount !== null) {
        if (!Number.isFinite(amount) || amount <= 0) {
          throw unprocessable('INVALID_PAYMENT_AMOUNT', 'Payment amount must be a positive number');
        }
        if (Math.abs(amount - roundMoney(order.total)) > 0.01) {
          throw unprocessable(
            'PAYMENT_AMOUNT_MISMATCH',
            `Payment amount (${amount}) does not match order total (${order.total})`,
            { expected_total: order.total, received_amount: amount }
          );
        }
      }

      let outcomeStatus = 'IGNORED';
      if (eventType === 'payment.succeeded') {
        outcomeStatus = 'PROCESSED';
        if (order.status === ORDER_STATUS.PLACED) {
          db.prepare(
            `UPDATE orders SET payment_status = 'PAID', status = 'ACCEPTED', accepted_at = ?, updated_at = ?, version = version + 1 WHERE id = ?`
          ).run(now, now, orderId);
          recordOrderEvent(
            orderId,
            'PAYMENT_SUCCEEDED',
            ORDER_STATUS.PLACED,
            ORDER_STATUS.ACCEPTED,
            'payment_webhook',
            'system',
            { event_id: eventId, amount: amount ?? order.total },
            now
          );
          publishStatusEvent = { status: ORDER_STATUS.ACCEPTED, payment_status: 'PAID' };
        } else {
          db.prepare(
            `UPDATE orders SET payment_status = 'PAID', updated_at = ?, version = version + 1 WHERE id = ?`
          ).run(now, orderId);
          recordOrderEvent(
            orderId,
            'PAYMENT_SUCCEEDED',
            order.status,
            order.status,
            'payment_webhook',
            'system',
            { event_id: eventId, amount: amount ?? order.total },
            now
          );
        }
      } else if (eventType === 'payment.failed') {
        outcomeStatus = 'PAYMENT_FAILED';
        db.prepare(
          `UPDATE orders SET payment_status = 'FAILED', updated_at = ?, version = version + 1 WHERE id = ?`
        ).run(now, orderId);
        recordOrderEvent(
          orderId,
          'PAYMENT_FAILED',
          order.status,
          order.status,
          'payment_webhook',
          'system',
          { event_id: eventId, amount: amount ?? order.total },
          now
        );
      }

      db.prepare(
        `INSERT INTO payment_events (event_id, order_id, event_type, amount, payload_json, signature_ts, status, processed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(eventId, orderId, eventType, amount, ctx.rawBody.toString('utf8'), verified.timestamp, outcomeStatus, now);

      const fresh = db.prepare('SELECT id, status, payment_status, total FROM orders WHERE id = ?').get(orderId);
      result = {
        received: true,
        duplicate: false,
        event_id: eventId,
        order_id: fresh.id,
        order_status: fresh.status,
        payment_status: fresh.payment_status,
        status: outcomeStatus,
      };
    });

    if (publishStatusEvent) {
      realtime.publishOrderEvent(orderId, 'status', publishStatusEvent);
    }

    sendJson(res, 200, result);
  });

  // --- Routes: AI Support (M7) ---
  router.post('/api/support/ask', async (req, res, ctx) => {
    const actor = authenticate(req, ctx.query);
    applyRateLimit(req, res, 'support', config.rateLimitAuthMax, actor.sub);
    const body = requireObject(ctx.body);
    const orderId = requireNonEmptyString(body.order_id ?? body.orderId, 'order_id', 128);
    const question = requireNonEmptyString(body.question ?? body.message ?? body.query ?? 'Where is my order?', 'question', 500);

    const response = await aiSupport.ask({ orderId, question, actor });
    sendJson(res, 200, response);
  });

  // --- Main HTTP handler ---
  async function handleRequest(req, res) {
    const requestId = `req_${crypto.randomBytes(6).toString('hex')}`;
    const startMs = Date.now();
    res.setHeader('X-Request-Id', requestId);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Idempotency-Key, X-Signature, Last-Event-ID');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const query = Object.fromEntries(url.searchParams.entries());
    const ip = getClientIp(req);

    const matched = router.match(req.method, url.pathname);
    if (!matched) {
      const { statusCode, body } = formatErrorBody(
        notFound('ROUTE_NOT_FOUND', `Route ${req.method} ${url.pathname} not found`),
        requestId
      );
      return sendJson(res, statusCode, body);
    }

    try {
      let rawBody = Buffer.alloc(0);
      let body = {};
      if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH') {
        rawBody = await readRawBody(req);
        if (rawBody.length > 0) {
          body = parseJsonBody(rawBody);
        }
      }

      await matched.handler(req, res, {
        params: matched.params,
        query,
        rawBody,
        body,
        ip,
        requestId,
      });

      if (config.logLevel === 'debug') {
        logger.debug('http_request', {
          request_id: requestId,
          method: req.method,
          path: url.pathname,
          status: res.statusCode,
          duration_ms: Date.now() - startMs,
        });
      }
    } catch (err) {
      if (!(err instanceof AppError)) {
        logger.error('unhandled_error', {
          request_id: requestId,
          method: req.method,
          path: url.pathname,
          error: err.message,
          stack: err.stack,
        });
      }
      if (!res.headersSent) {
        const { statusCode, body } = formatErrorBody(err, requestId);
        sendJson(res, statusCode, body);
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  }

  function handleUpgrade(req, socket) {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const match = /^\/ws\/orders\/([^/]+)\/track$/.exec(url.pathname);
    if (!match) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }

    const orderId = decodeURIComponent(match[1]);
    const query = Object.fromEntries(url.searchParams.entries());
    try {
      const actor = authenticate(req, query);
      const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
      if (!order) {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        socket.destroy();
        return;
      }
      if (!canViewOrder(order, actor)) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }

      const snapshot = serializeOrder(order, true);
      let removeClient = () => {};
      const ws = upgradeToWebSocket(req, socket, () => removeClient());
      if (ws) {
        removeClient = realtime.addOrderWsClient(orderId, ws, snapshot);
      }
    } catch {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
    }
  }

  function close() {
    dispatchEngine.stop();
    geoIndex.stop();
    realtime.closeAll();
    rateLimiter.stop();
    db.close();
  }

  return {
    config,
    logger,
    db,
    geoIndex,
    realtime,
    rateLimiter,
    dispatchEngine,
    aiSupport,
    handleRequest,
    handleUpgrade,
    close,
  };
}

module.exports = { createApp };
