'use strict';

/**
 * Tomato Live Load & Concurrency Simulator (G2 + Evaluation Stress Test)
 *
 * Examples:
 *   node scripts/simulate.js --orders 200 --riders 100
 *   node scripts/simulate.js --orders 300 --riders 100 --url http://localhost:3000
 */

const crypto = require('node:crypto');

function parseArgs(argv) {
  const args = {
    url: process.env.BASE_URL || 'http://127.0.0.1:3000',
    orders: 200,
    riders: 100,
    restaurants: 12,
    customers: 60,
    capacity: 2,
    secret: process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test',
    concurrency: 20,
    centerLat: 12.9716,
    centerLng: 77.5946,
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === '--url' && v) args.url = v.replace(/\/+$/, '');
    else if (k === '--orders' && v) args.orders = Number(v);
    else if (k === '--riders' && v) args.riders = Number(v);
    else if (k === '--restaurants' && v) args.restaurants = Number(v);
    else if (k === '--customers' && v) args.customers = Number(v);
    else if (k === '--capacity' && v) args.capacity = Number(v);
    else if (k === '--secret' && v) args.secret = v;
    else if (k === '--concurrency' && v) args.concurrency = Number(v);
  }
  return args;
}

function signWebhook(rawBody, secret) {
  const ts = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest('hex');
  return `t=${ts},v1=${v1}`;
}

async function api(url, path, options = {}) {
  const res = await fetch(url + path, options);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
}

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function runPool(items, concurrency, fn) {
  let idx = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (idx < items.length) {
      const i = idx++;
      await fn(items[i], i);
    }
  });
  await Promise.all(workers);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const t0 = Date.now();
  console.log(`\n[Tomato Live Simulator] Target=${args.url} | Orders=${args.orders} | Riders=${args.riders} | Capacity=${args.capacity}\n`);

  // 1. Provision actors via eval hook
  const prov = await api(args.url, '/api/eval/actors', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      riders: args.riders,
      restaurants: args.restaurants,
      customers: args.customers,
      near: { lat: args.centerLat, lng: args.centerLng },
      rider_capacity: args.capacity,
    }),
  });
  if (prov.status !== 201 && prov.status !== 200) {
    throw new Error(`Failed to provision eval actors (${prov.status}): ${prov.text}`);
  }
  const { riders, restaurants, customers } = prov.json;
  console.log(`Provisioned ${riders.length} riders, ${restaurants.length} restaurants, ${customers.length} customers.`);

  // 2. Initial GPS scatter + background movement loop
  const riderState = riders.map((r) => ({
    ...r,
    lat: args.centerLat + (Math.random() - 0.5) * 0.04,
    lng: args.centerLng + (Math.random() - 0.5) * 0.04,
    bearing: Math.random() * Math.PI * 2,
  }));

  await runPool(riderState, args.concurrency, async (r) => {
    await api(args.url, `/api/riders/${r.id}/location`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${r.token}` },
      body: JSON.stringify({ lat: r.lat, lng: r.lng, speed_mps: 6.5 }),
    });
  });

  let stopSim = false;
  const stats = {
    placed: 0,
    paid: 0,
    ready: 0,
    assigned: 0,
    pickedUp: 0,
    delivered: 0,
    locationPings: 0,
    errors: 0,
    doubleAssignedDetected: 0,
    capacityViolations: 0,
  };
  const orderAssignments = new Map();
  const riderActive = new Map();

  // Start background rider ping loop (moves riders toward city center / smoothly)
  const moverLoop = (async () => {
    while (!stopSim) {
      await runPool(riderState, args.concurrency, async (r) => {
        if (stopSim) return;
        r.bearing += (Math.random() - 0.5) * 0.4;
        r.lat += Math.cos(r.bearing) * 0.0004;
        r.lng += Math.sin(r.bearing) * 0.0004;
        const res = await api(args.url, `/api/riders/${r.id}/location`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${r.token}` },
          body: JSON.stringify({ lat: r.lat, lng: r.lng, speed_mps: 6.2 + Math.random() * 2.5 }),
        });
        if (res.status === 200) stats.locationPings += 1;
      });
      await sleep(700);
    }
  })();

  // Start background offer-acceptance + delivery completion loop
  const riderById = new Map(riderState.map((r) => [r.id, r]));
  const deliverLoop = (async () => {
    while (!stopSim) {
      await runPool(riderState, args.concurrency, async (r) => {
        if (stopSim) return;
        const offRes = await api(args.url, `/api/riders/${r.id}/offers`, {
          headers: { Authorization: `Bearer ${r.token}` },
        });
        const offers = offRes.json?.offers || [];
        for (const off of offers) {
          const acc = await api(args.url, `/api/riders/${r.id}/offers/${off.offer_id}/accept`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${r.token}` },
          });
          if (acc.status === 200) {
            stats.assigned += 1;
            const prevRider = orderAssignments.get(off.order_id);
            if (prevRider && prevRider !== r.id) stats.doubleAssignedDetected += 1;
            orderAssignments.set(off.order_id, r.id);

            const activeNow = (riderActive.get(r.id) || 0) + 1;
            riderActive.set(r.id, activeNow);
            if (activeNow > r.capacity) stats.capacityViolations += 1;

            // Complete PICKED_UP -> DELIVERED to free capacity for next wave
            await api(args.url, `/api/orders/${off.order_id}/status`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${r.token}` },
              body: JSON.stringify({ status: 'PICKED_UP' }),
            });
            stats.pickedUp += 1;

            await api(args.url, `/api/orders/${off.order_id}/status`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${r.token}` },
              body: JSON.stringify({ status: 'DELIVERED' }),
            });
            stats.delivered += 1;
            riderActive.set(r.id, Math.max(0, (riderActive.get(r.id) || 1) - 1));
          }
        }
      });
      await sleep(250);
    }
  })();

  // 3. Burst-create N orders, sign webhooks, mark READY
  const orderItems = Array.from({ length: args.orders }, (_, i) => i);
  await runPool(orderItems, args.concurrency, async (i) => {
    const cust = customers[i % customers.length];
    const rest = restaurants[i % restaurants.length];
    const total = 180 + (i % 7) * 55;

    const createRes = await api(args.url, '/api/orders', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cust.token}`,
        'Idempotency-Key': `sim-${t0}-${i}`,
      },
      body: JSON.stringify({
        restaurant_id: rest.id,
        items: [{ name: `Dish ${i % 10}`, qty: 1, price: total }],
        dropoff: {
          lat: args.centerLat + (Math.random() - 0.5) * 0.035,
          lng: args.centerLng + (Math.random() - 0.5) * 0.035,
        },
      }),
    });
    if (createRes.status !== 201 && createRes.status !== 200) {
      stats.errors += 1;
      return;
    }
    stats.placed += 1;
    const order = createRes.json;

    // Send signed payment webhook (transitions PLACED -> ACCEPTED)
    const whBody = JSON.stringify({
      id: `evt_sim_${t0}_${i}`,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total },
    });
    const whRes = await api(args.url, '/api/payments/webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Signature': signWebhook(whBody, args.secret),
      },
      body: whBody,
    });
    if (whRes.status === 200) stats.paid += 1;
    else { stats.errors += 1; return; }

    // Restaurant marks order READY (enqueues async dispatch!)
    const rdyRes = await api(args.url, `/api/orders/${order.id}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rest.token}` },
      body: JSON.stringify({ status: 'READY' }),
    });
    if (rdyRes.status === 200) stats.ready += 1;
    else stats.errors += 1;
  });

  console.log(`All ${stats.ready}/${args.orders} orders placed, paid, and marked READY. Waiting for async dispatch completion...`);

  // Wait up to 45s for all orders to be delivered
  const waitStart = Date.now();
  while (stats.delivered < stats.ready && Date.now() - waitStart < 45000) {
    await sleep(500);
  }
  stopSim = true;
  await Promise.allSettled([moverLoop, deliverLoop]);

  const metricsRes = await api(args.url, '/api/ops/metrics');
  const invariants = metricsRes.json?.dispatch?.invariants || {};
  const elapsedSec = Math.round(((Date.now() - t0) / 1000) * 10) / 10;

  console.log('\n==================== SIMULATION SUMMARY ====================');
  console.log(`Elapsed time            : ${elapsedSec}s`);
  console.log(`Orders placed / paid    : ${stats.placed} / ${stats.paid}`);
  console.log(`Orders READY / assigned : ${stats.ready} / ${stats.assigned}`);
  console.log(`Orders delivered        : ${stats.delivered}`);
  console.log(`Location pings ingested : ${stats.locationPings}`);
  console.log(`Client errors           : ${stats.errors}`);
  console.log(`Double assignments (sim): ${stats.doubleAssignedDetected}`);
  console.log(`Capacity violations     : ${stats.capacityViolations}`);
  console.log(`DB invariant check      : ${JSON.stringify(invariants)}`);
  console.log(`Avg dispatch latency    : ${metricsRes.json?.dispatch?.avg_dispatch_latency_ms ?? 'n/a'} ms`);
  console.log(`p95 dispatch latency    : ${metricsRes.json?.dispatch?.p95_dispatch_latency_ms ?? 'n/a'} ms`);
  console.log(`Geo ingest p95          : ${metricsRes.json?.geo?.ingest_p95_us ?? 'n/a'} µs`);
  console.log(`Batched assignments     : ${metricsRes.json?.dispatch?.batched_assignments ?? 0}`);
  console.log('============================================================\n');

  if (stats.doubleAssignedDetected > 0 || stats.capacityViolations > 0 || invariants.invariants_holding === false) {
    console.error('INVARIANT VIOLATION DETECTED!');
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Simulator failed:', err);
  process.exit(1);
});
