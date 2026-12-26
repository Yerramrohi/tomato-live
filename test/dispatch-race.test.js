'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { signWebhookPayload } = require('../src/core/auth');
const { createInProcessClient } = require('./helpers/inProcessClient');

const WEBHOOK_SECRET = 'whsec_race_test_secret';

async function startRaceServer(overrides = {}) {
  const app = createApp({
    databasePath: ':memory:',
    nodeEnv: 'test',
    logLevel: 'silent',
    paymentWebhookSecret: WEBHOOK_SECRET,
    enableEvalHooks: true,
    rateLimitEnabled: false,
    dispatchWorkerConcurrency: 8,
    dispatchOfferTimeoutSec: 5,
    dispatchSweepIntervalMs: 100,
    batchEnabled: true,
    batchMaxDetourKm: 3.0,
    ...overrides,
  });

  const { req } = createInProcessClient(app);

  async function createReadyOrder(cust, rest, idx, dropoff = { lat: 12.98, lng: 77.6 }) {
    const created = await req('POST', '/api/orders', {
      headers: { Authorization: `Bearer ${cust.token}`, 'Idempotency-Key': `race-${Date.now()}-${idx}-${Math.random()}` },
      body: { restaurant_id: rest.id, items: [{ name: 'Item', qty: 1, price: 200 }], dropoff },
    });
    assert.equal(created.status, 201);
    const payRaw = JSON.stringify({
      id: `evt_race_${Date.now()}_${idx}_${Math.random()}`,
      type: 'payment.succeeded',
      data: { order_id: created.json.id, amount: 200 },
    });
    const pay = await req('POST', '/api/payments/webhook', {
      rawBody: payRaw,
      headers: { 'X-Signature': signWebhookPayload(payRaw, WEBHOOK_SECRET) },
    });
    assert.equal(pay.status, 200);
    const rdy = await req('POST', `/api/orders/${created.json.id}/status`, {
      headers: { Authorization: `Bearer ${rest.token}` },
      body: { status: 'READY' },
    });
    assert.equal(rdy.status, 200);
    return created.json;
  }

  return {
    app,
    req,
    createReadyOrder,
    async close() {
      app.close();
    },
  };
}

async function waitFor(fn, timeoutMs = 5000, stepMs = 40) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return null;
}

test('G1 Race 1: 15 parallel accept calls on one offer -> exactly 1 wins, zero double assignment', async () => {
  const t = await startRaceServer();
  try {
    const actors = await t.req('POST', '/api/eval/actors', {
      body: { riders: 1, restaurants: 1, customers: 1, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 2 },
    });
    const rider = actors.json.riders[0];
    const rest = actors.json.restaurants[0];
    const cust = actors.json.customers[0];

    await t.createReadyOrder(cust, rest, 0);

    const offer = await waitFor(async () => {
      const r = await t.req('GET', `/api/riders/${rider.id}/offers`, {
        headers: { Authorization: `Bearer ${rider.token}` },
      });
      return r.json?.offers?.[0] || null;
    });
    assert.ok(offer);

    const results = await Promise.all(
      Array.from({ length: 15 }, () =>
        t.req('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
          headers: { Authorization: `Bearer ${rider.token}` },
        })
      )
    );

    const successes = results.filter((r) => r.status === 200);
    const conflicts = results.filter((r) => r.status === 409);
    assert.equal(successes.length, 1, 'Exactly one accept must succeed');
    assert.equal(conflicts.length, 14, 'All 14 competing accepts must receive 409');

    const invariants = t.app.dispatchEngine.checkInvariants();
    assert.equal(invariants.double_assigned_orders, 0);
    assert.equal(invariants.over_capacity_riders, 0);
  } finally {
    await t.close();
  }
});

test('G1 Race 2: Offer timeout rejects late accept with 409 OFFER_EXPIRED and moves to next rider', async () => {
  const t = await startRaceServer({ dispatchOfferTimeoutSec: 0.4, dispatchSweepIntervalMs: 80 });
  try {
    const actors = await t.req('POST', '/api/eval/actors', {
      body: { riders: 2, restaurants: 1, customers: 1, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 2 },
    });
    const [r1, r2] = actors.json.riders;
    const rest = actors.json.restaurants[0];
    const cust = actors.json.customers[0];

    // Place r1 closer than r2
    await t.req('POST', `/api/riders/${r1.id}/location`, {
      headers: { Authorization: `Bearer ${r1.token}` },
      body: { lat: rest.lat + 0.0002, lng: rest.lng + 0.0002 },
    });
    await t.req('POST', `/api/riders/${r2.id}/location`, {
      headers: { Authorization: `Bearer ${r2.token}` },
      body: { lat: rest.lat + 0.004, lng: rest.lng + 0.004 },
    });

    const order = await t.createReadyOrder(cust, rest, 1);

    const firstOffer = await waitFor(async () => {
      const r = await t.req('GET', `/api/riders/${r1.id}/offers`, {
        headers: { Authorization: `Bearer ${r1.token}` },
      });
      return r.json?.offers?.[0] || null;
    });
    assert.ok(firstOffer, 'Nearest rider r1 should get first offer');

    // Wait past timeout
    await new Promise((r) => setTimeout(r, 600));

    // Late accept MUST be rejected with 409 OFFER_EXPIRED
    const lateAccept = await t.req('POST', `/api/riders/${r1.id}/offers/${firstOffer.offer_id}/accept`, {
      headers: { Authorization: `Bearer ${r1.token}` },
    });
    assert.equal(lateAccept.status, 409);
    assert.equal(lateAccept.json.error.code, 'OFFER_EXPIRED');

    // Order must automatically move to second rider r2
    const secondOffer = await waitFor(async () => {
      const r = await t.req('GET', `/api/riders/${r2.id}/offers`, {
        headers: { Authorization: `Bearer ${r2.token}` },
      });
      return r.json?.offers?.[0] || null;
    }, 3000);
    assert.ok(secondOffer, 'Order should automatically move to next rider r2');
    assert.equal(secondOffer.order_id, order.id);

    const okAccept = await t.req('POST', `/api/riders/${r2.id}/offers/${secondOffer.offer_id}/accept`, {
      headers: { Authorization: `Bearer ${r2.token}` },
    });
    assert.equal(okAccept.status, 200);
  } finally {
    await t.close();
  }
});

test('G1 Race 3 & Bonus: Strict rider capacity=1 blocks overload, capacity=2 batches 2 orders on one route', async () => {
  const t = await startRaceServer({ batchEnabled: true, batchMaxDetourKm: 4.0 });
  try {
    // Test A: capacity=1 cannot exceed 1 active order
    const cap1Actors = await t.req('POST', '/api/eval/actors', {
      body: { riders: 1, restaurants: 1, customers: 2, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 1 },
    });
    const rSolo = cap1Actors.json.riders[0];
    const rest1 = cap1Actors.json.restaurants[0];
    await t.createReadyOrder(cap1Actors.json.customers[0], rest1, 10, { lat: 12.98, lng: 77.6 });

    const off1 = await waitFor(async () => {
      const r = await t.req('GET', `/api/riders/${rSolo.id}/offers`, {
        headers: { Authorization: `Bearer ${rSolo.token}` },
      });
      return r.json?.offers?.[0] || null;
    });
    assert.ok(off1);
    const acc1 = await t.req('POST', `/api/riders/${rSolo.id}/offers/${off1.offer_id}/accept`, {
      headers: { Authorization: `Bearer ${rSolo.token}` },
    });
    assert.equal(acc1.status, 200);

    // Second order while rSolo is at capacity 1/1 -> MUST NOT be offered to rSolo
    await t.createReadyOrder(cap1Actors.json.customers[1], rest1, 11, { lat: 12.981, lng: 77.601 });
    await new Promise((r) => setTimeout(r, 250));
    const rSoloOffers = await t.req('GET', `/api/riders/${rSolo.id}/offers`, {
      headers: { Authorization: `Bearer ${rSolo.token}` },
    });
    assert.equal(rSoloOffers.json.offers.length, 0, 'Rider at capacity 1/1 must not receive another offer');

    // Test B: Batching on capacity=2 rider on a separate location cluster
    const batchActors = await t.req('POST', '/api/eval/actors', {
      body: { riders: 1, restaurants: 1, customers: 2, near: { lat: 13.2, lng: 77.8 }, rider_capacity: 2 },
    });
    const rBatch = batchActors.json.riders[0];
    const rest2 = batchActors.json.restaurants[0];

    await t.createReadyOrder(batchActors.json.customers[0], rest2, 20, { lat: 13.21, lng: 77.81 });
    const bOff1 = await waitFor(async () => {
      const r = await t.req('GET', `/api/riders/${rBatch.id}/offers`, {
        headers: { Authorization: `Bearer ${rBatch.token}` },
      });
      return r.json?.offers?.[0] || null;
    });
    assert.ok(bOff1);
    await t.req('POST', `/api/riders/${rBatch.id}/offers/${bOff1.offer_id}/accept`, {
      headers: { Authorization: `Bearer ${rBatch.token}` },
    });

    // Nearby second order along same route -> should batch!
    await t.createReadyOrder(batchActors.json.customers[1], rest2, 21, { lat: 13.212, lng: 77.812 });
    const bOff2 = await waitFor(async () => {
      const r = await t.req('GET', `/api/riders/${rBatch.id}/offers`, {
        headers: { Authorization: `Bearer ${rBatch.token}` },
      });
      return r.json?.offers?.[0] || null;
    });
    assert.ok(bOff2, 'Capacity-2 rider on same route should receive batched offer');
    assert.equal(bOff2.batched, true);

    const bAcc2 = await t.req('POST', `/api/riders/${rBatch.id}/offers/${bOff2.offer_id}/accept`, {
      headers: { Authorization: `Bearer ${rBatch.token}` },
    });
    assert.equal(bAcc2.status, 200);
    assert.equal(bAcc2.json.batched, true);
    assert.equal(bAcc2.json.batch_order_ids.length, 2);

    assert.equal(t.app.dispatchEngine.checkInvariants().invariants_holding, true);
  } finally {
    await t.close();
  }
});

test('G1 Race 4: High-concurrency burst (100 riders, 120 orders) -> zero double assignment & zero overload', async () => {
  const t = await startRaceServer({ dispatchWorkerConcurrency: 10 });
  try {
    const actors = await t.req('POST', '/api/eval/actors', {
      body: { riders: 100, restaurants: 10, customers: 40, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 2 },
    });
    const { riders, restaurants, customers } = actors.json;

    // Create 120 READY orders concurrently
    await Promise.all(
      Array.from({ length: 120 }, (_, i) =>
        t.createReadyOrder(
          customers[i % customers.length],
          restaurants[i % restaurants.length],
          i,
          { lat: 12.9716 + (Math.random() - 0.5) * 0.02, lng: 77.5946 + (Math.random() - 0.5) * 0.02 }
        )
      )
    );

    // Let riders poll & accept concurrently until all 120 assigned
    const assignedOrders = new Set();
    const deadline = Date.now() + 8000;
    while (assignedOrders.size < 120 && Date.now() < deadline) {
      await Promise.all(
        riders.map(async (r) => {
          const res = await t.req('GET', `/api/riders/${r.id}/offers`, {
            headers: { Authorization: `Bearer ${r.token}` },
          });
          for (const off of res.json?.offers || []) {
            const acc = await t.req('POST', `/api/riders/${r.id}/offers/${off.offer_id}/accept`, {
              headers: { Authorization: `Bearer ${r.token}` },
            });
            if (acc.status === 200) {
              assert.ok(!assignedOrders.has(off.order_id), `Order ${off.order_id} double assigned!`);
              assignedOrders.add(off.order_id);
            }
          }
        })
      );
      if (assignedOrders.size < 120) {
        await new Promise((r) => setTimeout(r, 80));
      }
    }

    assert.equal(assignedOrders.size, 120, 'All 120 orders should be assigned');
    const invariants = t.app.dispatchEngine.checkInvariants();
    assert.equal(invariants.double_assigned_orders, 0);
    assert.equal(invariants.over_capacity_riders, 0);
    assert.equal(invariants.duplicate_pending_offers, 0);
    assert.equal(invariants.invariants_holding, true);
  } finally {
    await t.close();
  }
});
