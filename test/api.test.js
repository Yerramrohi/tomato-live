'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { signWebhookPayload } = require('../src/core/auth');
const { createInProcessClient } = require('./helpers/inProcessClient');

const WEBHOOK_SECRET = 'whsec_test_suite_secret';

async function startTestServer(overrides = {}) {
  const app = createApp({
    databasePath: ':memory:',
    nodeEnv: 'test',
    logLevel: 'silent',
    paymentWebhookSecret: WEBHOOK_SECRET,
    enableEvalHooks: true,
    rateLimitEnabled: true,
    rateLimitAuthMax: 50,
    rateLimitDefaultMax: 200,
    rateLimitLocationMax: 500,
    riderOfflineAfterSec: 1,
    locationReaperIntervalMs: 250,
    dispatchOfferTimeoutSec: 5,
    dispatchSweepIntervalMs: 150,
    ...overrides,
  });

  const client = createInProcessClient(app);

  return {
    app,
    req: client.req,
    openSse: client.openSse,
    async close() {
      app.close();
    },
  };
}

async function waitFor(fn, timeoutMs = 4000, stepMs = 40) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return null;
}

test('M1: Auth register/login, RBAC, validation, consistent error envelope, and docs', async () => {
  const t = await startTestServer();
  try {
    const reg = await t.req('POST', '/api/auth/register', {
      body: { email: 'alice@example.com', password: 'password123', name: 'Alice', role: 'customer' },
    });
    assert.equal(reg.status, 201);
    assert.ok(reg.json.token);
    assert.equal(reg.json.user.role, 'customer');

    const dup = await t.req('POST', '/api/auth/register', {
      body: { email: 'alice@example.com', password: 'password123', name: 'Alice', role: 'customer' },
    });
    assert.equal(dup.status, 409);
    assert.equal(dup.json.error.code, 'EMAIL_EXISTS');
    assert.ok(dup.json.error.request_id);

    const badLogin = await t.req('POST', '/api/auth/login', {
      body: { email: 'alice@example.com', password: 'wrongpassword' },
    });
    assert.equal(badLogin.status, 401);
    assert.equal(badLogin.json.error.code, 'INVALID_CREDENTIALS');

    const login = await t.req('POST', '/api/auth/login', {
      body: { email: 'alice@example.com', password: 'password123' },
    });
    assert.equal(login.status, 200);
    assert.ok(login.json.token);

    const me = await t.req('GET', '/api/auth/me', {
      headers: { Authorization: `Bearer ${login.json.token}` },
    });
    assert.equal(me.status, 200);
    assert.equal(me.json.email, 'alice@example.com');

    // Missing token -> consistent 401 envelope
    const noAuth = await t.req('GET', '/api/orders');
    assert.equal(noAuth.status, 401);
    assert.ok(noAuth.json.error.code);
    assert.ok(noAuth.json.error.message);

    // OpenAPI spec, docs, dashboard, health
    const spec = await t.req('GET', '/openapi.json');
    assert.equal(spec.status, 200);
    assert.equal(spec.json.openapi, '3.1.0');
    assert.ok(spec.json.paths['/api/orders']);
    assert.ok(spec.json.paths['/api/payments/webhook']);
    assert.ok(spec.json.paths['/api/support/ask']);

    const docs = await t.req('GET', '/docs');
    assert.equal(docs.status, 200);
    assert.match(docs.text, /Tomato Live API Documentation/);

    const dash = await t.req('GET', '/');
    assert.equal(dash.status, 200);
    assert.match(dash.text, /City Dispatch Radar/);

    const health = await t.req('GET', '/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.status, 'ok');
    assert.equal(health.json.invariants.invariants_holding, true);
  } finally {
    await t.close();
  }
});

test('Eval hooks & M2: Idempotent orders, payment-gated accept, strict state machine', async () => {
  const t = await startTestServer();
  try {
    const actors = await t.req('POST', '/api/eval/actors', {
      body: { riders: 2, restaurants: 1, customers: 2, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 2 },
    });
    assert.equal(actors.status, 201);
    assert.equal(actors.json.riders.length, 2);
    assert.equal(actors.json.restaurants.length, 1);
    assert.equal(actors.json.customers.length, 2);
    assert.equal(actors.json.riders[0].capacity, 2);
    assert.ok(actors.json.riders[0].token);
    assert.ok(actors.json.restaurants[0].token);
    assert.ok(actors.json.customers[0].token);

    const cust = actors.json.customers[0];
    const otherCust = actors.json.customers[1];
    const rest = actors.json.restaurants[0];

    const orderPayload = {
      restaurant_id: rest.id,
      items: [{ name: 'Biryani', qty: 2, price: 225 }],
      dropoff: { lat: 12.98, lng: 77.6 },
    };

    // Missing Idempotency-Key -> 400
    const noKey = await t.req('POST', '/api/orders', {
      headers: { Authorization: `Bearer ${cust.token}` },
      body: orderPayload,
    });
    assert.equal(noKey.status, 400);
    assert.equal(noKey.json.error.code, 'MISSING_IDEMPOTENCY_KEY');

    // Create order
    const created = await t.req('POST', '/api/orders', {
      headers: { Authorization: `Bearer ${cust.token}`, 'Idempotency-Key': 'idem-key-1' },
      body: orderPayload,
    });
    assert.equal(created.status, 201);
    assert.equal(created.json.status, 'PLACED');
    assert.equal(created.json.total, 450);
    assert.ok(created.json.id);

    // Replay same key + same payload -> identical order ID
    const replay = await t.req('POST', '/api/orders', {
      headers: { Authorization: `Bearer ${cust.token}`, 'Idempotency-Key': 'idem-key-1' },
      body: orderPayload,
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.json.id, created.json.id);
    assert.equal(replay.headers.get('x-idempotent-replay'), 'true');

    // Same key + DIFFERENT payload -> 409
    const keyConflict = await t.req('POST', '/api/orders', {
      headers: { Authorization: `Bearer ${cust.token}`, 'Idempotency-Key': 'idem-key-1' },
      body: { ...orderPayload, items: [{ name: 'Pizza', qty: 1, price: 500 }] },
    });
    assert.equal(keyConflict.status, 409);
    assert.equal(keyConflict.json.error.code, 'IDEMPOTENCY_KEY_CONFLICT');

    // Other customer cannot view order
    const crossCust = await t.req('GET', `/api/orders/${created.json.id}`, {
      headers: { Authorization: `Bearer ${otherCust.token}` },
    });
    assert.equal(crossCust.status, 403);

    // Illegal jump PLACED -> DELIVERED
    const badJump = await t.req('POST', `/api/orders/${created.json.id}/status`, {
      headers: { Authorization: `Bearer ${rest.token}` },
      body: { status: 'DELIVERED' },
    });
    assert.equal(badJump.status, 409);
    assert.equal(badJump.json.error.code, 'INVALID_STATE_TRANSITION');

    // Restaurant CANNOT accept before payment succeeded
    const earlyAccept = await t.req('POST', `/api/orders/${created.json.id}/status`, {
      headers: { Authorization: `Bearer ${rest.token}` },
      body: { status: 'ACCEPTED' },
    });
    assert.equal(earlyAccept.status, 409);
    assert.equal(earlyAccept.json.error.code, 'PAYMENT_REQUIRED');
  } finally {
    await t.close();
  }
});

test('M6: Payment webhook HMAC verification, forgery/replay/amount protection, and idempotency', async () => {
  const t = await startTestServer();
  try {
    const actors = await t.req('POST', '/api/eval/actors', {
      body: { riders: 1, restaurants: 1, customers: 1, near: { lat: 12.9716, lng: 77.5946 } },
    });
    const cust = actors.json.customers[0];
    const rest = actors.json.restaurants[0];

    const order = await t.req('POST', '/api/orders', {
      headers: { Authorization: `Bearer ${cust.token}`, 'Idempotency-Key': 'pay-test-1' },
      body: { restaurant_id: rest.id, items: [{ name: 'Dosa', qty: 1, price: 150 }], dropoff: { lat: 12.98, lng: 77.6 } },
    });
    assert.equal(order.status, 201);

    const rawBody = JSON.stringify({
      id: 'evt_pay_001',
      type: 'payment.succeeded',
      data: { order_id: order.json.id, amount: 150 },
    });

    // 1. Missing signature -> 401
    const noSig = await t.req('POST', '/api/payments/webhook', { rawBody });
    assert.equal(noSig.status, 401);

    // 2. Forged signature -> 401
    const forged = await t.req('POST', '/api/payments/webhook', {
      rawBody,
      headers: { 'X-Signature': signWebhookPayload(rawBody, 'wrong_secret') },
    });
    assert.equal(forged.status, 401);
    assert.equal(forged.json.error.code, 'INVALID_WEBHOOK_SIGNATURE');

    // 3. Replayed stale timestamp -> 401
    const oldTs = Math.floor(Date.now() / 1000) - 900;
    const stale = await t.req('POST', '/api/payments/webhook', {
      rawBody,
      headers: { 'X-Signature': signWebhookPayload(rawBody, WEBHOOK_SECRET, oldTs) },
    });
    assert.equal(stale.status, 401);
    assert.equal(stale.json.error.code, 'WEBHOOK_TIMESTAMP_EXPIRED');

    // 4. Amount mismatch -> 422
    const badAmountRaw = JSON.stringify({
      id: 'evt_pay_bad_amt',
      type: 'payment.succeeded',
      data: { order_id: order.json.id, amount: 1 },
    });
    const badAmt = await t.req('POST', '/api/payments/webhook', {
      rawBody: badAmountRaw,
      headers: { 'X-Signature': signWebhookPayload(badAmountRaw, WEBHOOK_SECRET) },
    });
    assert.equal(badAmt.status, 422);
    assert.equal(badAmt.json.error.code, 'PAYMENT_AMOUNT_MISMATCH');

    // 5. Valid webhook -> processes & transitions PLACED -> ACCEPTED
    const ok = await t.req('POST', '/api/payments/webhook', {
      rawBody,
      headers: { 'X-Signature': signWebhookPayload(rawBody, WEBHOOK_SECRET) },
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.order_status, 'ACCEPTED');
    assert.equal(ok.json.payment_status, 'PAID');
    assert.equal(ok.json.duplicate, false);

    // 6. Duplicate event_id -> idempotent no-op
    const dup = await t.req('POST', '/api/payments/webhook', {
      rawBody,
      headers: { 'X-Signature': signWebhookPayload(rawBody, WEBHOOK_SECRET) },
    });
    assert.equal(dup.status, 200);
    assert.equal(dup.json.duplicate, true);
    assert.equal(dup.json.idempotent, true);
  } finally {
    await t.close();
  }
});

test('M3, M5, M7: Rider offline detection, live SSE tracking + ETA, and grounded AI support', async () => {
  const t = await startTestServer({ riderOfflineAfterSec: 1, locationReaperIntervalMs: 200 });
  try {
    const actors = await t.req('POST', '/api/eval/actors', {
      body: { riders: 1, restaurants: 1, customers: 1, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 2 },
    });
    const rider = actors.json.riders[0];
    const rest = actors.json.restaurants[0];
    const cust = actors.json.customers[0];

    // Ping rider near restaurant
    await t.req('POST', `/api/riders/${rider.id}/location`, {
      headers: { Authorization: `Bearer ${rider.token}` },
      body: { lat: 12.9717, lng: 77.5947, speed_mps: 7.0 },
    });

    // Place, pay, mark READY
    const orderRes = await t.req('POST', '/api/orders', {
      headers: { Authorization: `Bearer ${cust.token}`, 'Idempotency-Key': 'track-1' },
      body: { restaurant_id: rest.id, items: [{ name: 'Idli', qty: 3, price: 80 }], dropoff: { lat: 12.985, lng: 77.61 } },
    });
    const orderId = orderRes.json.id;

    const payRaw = JSON.stringify({
      id: 'evt_track_1',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 240 },
    });
    await t.req('POST', '/api/payments/webhook', {
      rawBody: payRaw,
      headers: { 'X-Signature': signWebhookPayload(payRaw, WEBHOOK_SECRET) },
    });

    // Open SSE tracking stream
    const sse = t.openSse(`/api/orders/${orderId}/track?token=${encodeURIComponent(cust.token)}`);
    await sse.waitFor((txt) => txt.includes('event: snapshot'), 1000);
    assert.equal(sse.status, 200);
    assert.match(sse.headers.get('content-type'), /text\/event-stream/);

    // Mark READY -> async offer created -> rider accepts
    await t.req('POST', `/api/orders/${orderId}/status`, {
      headers: { Authorization: `Bearer ${rest.token}` },
      body: { status: 'READY' },
    });

    const offer = await waitFor(async () => {
      const r = await t.req('GET', `/api/riders/${rider.id}/offers`, {
        headers: { Authorization: `Bearer ${rider.token}` },
      });
      return r.json?.offers?.[0] || null;
    });
    assert.ok(offer, 'Rider should receive an async dispatch offer');
    assert.equal(offer.order_id, orderId);

    const acc = await t.req('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
      headers: { Authorization: `Bearer ${rider.token}` },
    });
    assert.equal(acc.status, 200);

    // Move rider -> should trigger live location & eta SSE events!
    await t.req('POST', `/api/riders/${rider.id}/location`, {
      headers: { Authorization: `Bearer ${rider.token}` },
      body: { lat: 12.976, lng: 77.601, speed_mps: 6.5 },
    });

    const sseText = await sse.waitFor(
      (txt) => txt.includes('event: location') && txt.includes('event: eta'),
      2500
    );
    sse.close();

    assert.match(sseText, /event: snapshot/);
    assert.match(sseText, /event: assignment/);
    assert.match(sseText, /event: location/);
    assert.match(sseText, /event: eta/);

    // AI Support: real order -> grounded answer with tool calls
    const ask = await t.req('POST', '/api/support/ask', {
      headers: { Authorization: `Bearer ${cust.token}` },
      body: { order_id: orderId, question: 'Where is my order and why is it late?' },
    });
    assert.equal(ask.status, 200);
    assert.equal(ask.json.grounded, true);
    assert.equal(ask.json.status, 'READY');
    assert.ok(ask.json.tool_calls.length >= 4);
    assert.ok(ask.json.delay_classification.reason);
    assert.match(ask.json.answer, /READY/);

    // AI Support: nonexistent order -> refuses to invent status
    const missing = await t.req('POST', '/api/support/ask', {
      headers: { Authorization: `Bearer ${cust.token}` },
      body: { order_id: 'ord_does_not_exist', question: 'Where is my order?' },
    });
    assert.equal(missing.status, 200);
    assert.equal(missing.json.found, false);
    assert.equal(missing.json.status, null);

    // Silent rider goes offline after riderOfflineAfterSec (1s in test config)
    await new Promise((r) => setTimeout(r, 1300));
    const riderProfile = await t.req('GET', `/api/riders/${rider.id}`, {
      headers: { Authorization: `Bearer ${rider.token}` },
    });
    assert.equal(riderProfile.json.online, false);
  } finally {
    await t.close();
  }
});

test('Bonus: Rate limiting emits X-RateLimit-* headers and enforces 429', async () => {
  const t = await startTestServer({ rateLimitEnabled: true, rateLimitAuthMax: 3 });
  try {
    let lastRes;
    for (let i = 0; i < 4; i++) {
      lastRes = await t.req('POST', '/api/auth/login', {
        body: { email: 'nope@example.com', password: 'password123' },
      });
    }
    assert.equal(lastRes.status, 429);
    assert.equal(lastRes.json.error.code, 'RATE_LIMIT_EXCEEDED');
    assert.ok(lastRes.headers.get('x-ratelimit-limit'));
    assert.ok(lastRes.headers.get('retry-after'));
  } finally {
    await t.close();
  }
});
