# Tomato Live — Order Dispatch & Live Tracking Backend

A production-grade, zero-dependency **Node.js 24** backend engineered for high-concurrency food delivery dispatch, real-time rider location ingestion, atomic concurrency guarantees, signed payment webhooks, SSE/WebSocket live tracking with dynamic ETA, and grounded tool-calling AI support.

- **Live Radar Dashboard**: `/` (dark-mode real-time city radar & telemetry UI)
- **Interactive OpenAPI 3.1 Docs**: `/docs` (self-hosted, zero CDN dependency)
- **OpenAPI Spec JSON**: `/openapi.json`
- **Health & DB Invariants**: `/health`
- **Ops Metrics & Surge Zones**: `/api/ops/metrics` · `/api/ops/surge`

---

## Submission Summary (3 lines)

> Built **Tomato Live**, a zero-dependency Node.js 24 + SQLite WAL backend for async order dispatch, O(1) geohash rider location tracking, SSE/WebSocket live ETA streaming, HMAC-signed payment webhooks, and grounded tool-calling AI support. Concurrency safety is enforced at the database layer with `BEGIN IMMEDIATE` transactions and partial unique indexes, verified under 100-rider/300-order bursts with zero double assignments or capacity violations. Bonus features live: route-aware 2-order batching, geohash surge assignment, and sliding-window rate limiting; next I would shard across PostgreSQL/PostGIS and Redis GEO/Streams for multi-region scale.

---

## Feature Status Matrix

| Requirement | Status | Implementation |
| :--- | :---: | :--- |
| **M1** Auth, roles (`customer`, `restaurant`, `rider`, `admin`), JWT, validation, consistent errors | Complete | `src/core/auth.js`, `src/core/validation.js`, `src/core/errors.js` |
| **M2** Order state machine (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` + cancel rules) & idempotent creation | Complete | `src/core/stateMachine.js`, `idempotency_keys` table |
| **M3** High-frequency rider location store & 60s silent-rider offline detection | Complete | `src/core/geoIndex.js` (Geohash6 grid + write-behind batch flush + reaper) |
| **M4** Async worker-queue dispatch, 30s timeout failover, zero double assignment, strict capacity | Complete | `src/dispatch/dispatchEngine.js` + partial `UNIQUE` indexes |
| **M5** Live tracking (SSE + WebSocket) with dynamic stage-aware EMA ETA | Complete | `src/core/realtime.js`, `src/core/websocket.js`, `src/core/eta.js` |
| **M6** Signed payment webhook (raw-body HMAC-SHA256, replay window, idempotency, payment-gated accept) | Complete | `POST /api/payments/webhook`, `payment_events` table |
| **M7** AI support (`POST /api/support/ask`) grounded in real tool calls + ops delay classifier | Complete | `src/support/aiSupport.js` (deterministic tool engine + optional Gemini/OpenAI) |
| **G1** Integration tests for dispatch races & timeouts | Complete | `test/dispatch-race.test.js` |
| **G2** Simulator script (200–300 orders, 100 moving riders) | Complete | `scripts/simulate.js` |
| **Bonus 1** Batching 2 orders on one route to one rider | Complete | Detour-bounded corridor scoring in `dispatchEngine.js` |
| **Bonus 2** Surge-aware assignment | Complete | Geohash5 live demand/supply multiplier + dynamic radius |
| **Bonus 3** Rate limiting | Complete | `src/core/rateLimiter.js` (`X-RateLimit-*` + `Retry-After` + `429`) |
| **Docs** OpenAPI 3.1 at `/docs` + `/openapi.json` + Architecture doc | Complete | `src/docs/openapi.js`, `src/docs/swaggerHtml.js`, `ARCHITECTURE.md` |

---

## Quick Start (Local)

**Prerequisites:** Node.js **>= 22.5** (built-in `node:sqlite` supported natively; tested on Node 24.18.0). Zero `npm install` packages required!

```bash
cp .env.example .env
# Edit .env to set JWT_SECRET and PAYMENT_WEBHOOK_SECRET
npm start
```

Open:
- Radar Command Center: http://localhost:3000/
- Interactive API Docs: http://localhost:3000/docs
- Health Check: http://localhost:3000/health

### Docker

```bash
docker compose up --build
```

### Deployment (Render / Railway / Fly.io)

A ready-to-use `render.yaml` and `Dockerfile` are included. Set these environment variables in your deployment dashboard:

| Variable | Recommended Value | Notes |
| :--- | :--- | :--- |
| `NODE_ENV` | `production` | Enables production defaults |
| `ENABLE_EVAL_HOOKS` | `true` | Enables `POST /api/eval/actors` |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | Required for automated evaluation webhook signing (do **not** commit secrets to git) |
| `JWT_SECRET` | *(strong random 32+ bytes)* | Auto-generated on Render |
| `DATABASE_PATH` | `/tmp/tomato-live.db` *(or persistent volume)* | SQLite WAL file location |
| `GEMINI_API_KEY` *(optional)* | *(your key)* | Optional LLM phrasing layer for `/api/support/ask` (deterministic tool engine works without it) |

---

## Required API Contract & Test Hooks

### Core Endpoints

| Method | Path | Auth | Description |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/auth/register` | Public | Register `customer`, `restaurant`, `rider`, or `admin` |
| `POST` | `/api/auth/login` | Public | Obtain HS256 JWT |
| `GET` | `/api/auth/me` | JWT | Return authenticated actor claims |
| `POST` | `/api/orders` | `customer`/`admin` | Create order (requires `Idempotency-Key` header) |
| `GET` | `/api/orders/:id` | Owner/`admin` | Returns order JSON with `id`, `status`, `total`, ETA, events |
| `POST` | `/api/orders/:id/status` | Role-scoped | Strict state transitions; `READY` enqueues async dispatch |
| `POST` | `/api/riders/:id/location` | `rider`/`admin` | High-frequency GPS ingest (`{ lat, lng, heading?, speed_mps? }`) |
| `GET` | `/api/riders/:id/offers` | `rider`/`admin` | Returns `{ offers: [{ offer_id, order_id, ... }] }` |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | `rider`/`admin` | Atomic accept (enforces timeout, capacity, single assignment) |
| `POST` | `/api/riders/:id/offers/:offerId/reject` | `rider`/`admin` | Reject offer and immediately re-dispatch to next rider |
| `GET` | `/api/orders/:id/track` | Owner/`admin` | **SSE** realtime stream (`Authorization` header or `?token=<jwt>`) |
| `GET` | `/ws/orders/:id/track` | Owner/`admin` | **WebSocket** (RFC 6455) realtime tracking channel |
| `POST` | `/api/payments/webhook` | `X-Signature` | Raw-body HMAC-SHA256 webhook (`t=<unix>,v1=<hex>`) |
| `POST` | `/api/support/ask` | JWT | Grounded tool-calling support + ops delay classification |
| `POST` | `/api/eval/actors` | Flag-gated | Provisions riders, restaurants, customers with JWT tokens |
| `GET` | `/docs` | Public | Interactive OpenAPI 3.1 documentation explorer |
| `GET` | `/openapi.json` | Public | OpenAPI 3.1.0 JSON schema |
| `GET` | `/health` | Public | Liveness + live DB invariant status |
| `GET` | `/api/ops/metrics` | Public | Dispatch latency, geo ingest p95, surge, invariant telemetry |
| `GET` | `/api/ops/surge` | Public | Live surge multipliers per geohash5 demand zone |

### Consistent Error Format

All errors (`400`, `401`, `403`, `404`, `409`, `422`, `429`, `500`) share one envelope:

```json
{
  "error": {
    "code": "INVALID_STATE_TRANSITION",
    "message": "Cannot transition order from PLACED to DELIVERED",
    "details": { "order_id": "ord_...", "from": "PLACED", "to": "DELIVERED", "allowed": ["ACCEPTED", "CANCELLED"] },
    "request_id": "req_8a9f2c1b0e3d"
  }
}
```

---

## Test Logins & Provisioning

No hardcoded passwords are checked into the repo. Provision test actors on demand via either:

1. **Standard Auth**: `POST /api/auth/register` with `{ email, password, name, role }`
2. **Eval Hook** (when `ENABLE_EVAL_HOOKS=true`):

```bash
curl -s -X POST http://localhost:3000/api/eval/actors \
  -H "Content-Type: application/json" \
  -d '{"riders":3,"restaurants":1,"customers":1,"near":{"lat":12.9716,"lng":77.5946},"rider_capacity":2}'
```

---

## Testing & Load Simulation

```bash
# Run full unit, integration, security & dispatch concurrency race test suite
npm test

# Run only G1 dispatch race tests
npm run test:race

# Run G2 simulator against a running server (200 orders, 100 moving riders)
npm run simulate

# Run evaluation-scale stress test (300 orders, 100 riders)
node scripts/simulate.js --orders 300 --riders 100 --url http://localhost:3000
```

### Verified Benchmark (300 Orders / 100 Riders / 1,100 GPS Pings)

Measured directly on this codebase:

| Metric | Result |
| :--- | :--- |
| Total wall-clock time (create + pay + dispatch + accept + deliver 300 orders) | **5.56 s** *(eval target: 120 s)* |
| Orders assigned & delivered | **300 / 300 (100%)** |
| Double assignments (`idx_one_active_assignment_per_order`) | **0** |
| Over-capacity riders (`active_orders <= capacity`) | **0** |
| Duplicate pending offers (`idx_one_pending_offer_per_order`) | **0** |
| Avg / p95 dispatch latency (simultaneous 300-order burst) | **1,162 ms / 1,968 ms** |
| GPS ping ingest p95 (in-memory Geohash6 grid) | **21.1 µs** |
| Write-behind coalescing | **1,100 pings → 1 DB flush (100 rows)** |

### Verified Test Coverage
- **M1**: Auth register/login, JWT verification, RBAC, duplicate email `409`, consistent error envelope, OpenAPI `/docs` & `/openapi.json`
- **M2**: Missing `Idempotency-Key` `400`, exact replay returns original order, payload mismatch `409`, illegal transition `409`, payment-gated `ACCEPTED` `409 PAYMENT_REQUIRED`
- **M3**: Geohash nearest-rider lookup, silent-rider offline eviction
- **M5**: SSE `snapshot`, `assignment`, `location`, and `eta` events streamed in real time
- **M6**: Missing signature `401`, forged signature `401`, stale/replayed timestamp `401`, amount mismatch `422`, duplicate `event_id` idempotent no-op
- **M7**: Grounded `tool_calls` trace, exact status verbatim, delay classification, refuses to fabricate nonexistent orders
- **Bonus**: Rate limiting `429` + `X-RateLimit-*` + `Retry-After`, 2-order route batching, surge zones
- **G1 Races**: 15 parallel accepts → 1 wins / 14 `409`; late accept after timeout → `409 OFFER_EXPIRED` + automatic failover to next rider; capacity=1 blocks overload; 100-rider/120-order burst → **0 double assignments, 0 capacity violations**

---

## Environment Configuration

See [`.env.example`](.env.example) for the complete list of documented configuration variables (ports, timeouts, batching detour threshold, surge cap, rate limit buckets, optional LLM keys).

---

## AI Usage Log

This project was developed with AI-assisted coding (Antigravity) for scaffolding, modular implementation, OpenAPI specification drafting, and automated test generation. All concurrency invariants (partial unique indexes, `BEGIN IMMEDIATE` serialization, timeout race rejection), security checks (raw-body HMAC-SHA256 verification, constant-time comparisons, scrypt password hashing), geospatial logic, and test/benchmark runs were verified directly by executing `node --test` and multi-order concurrency simulations.
