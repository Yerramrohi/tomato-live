'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('customer', 'restaurant', 'rider', 'admin')),
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS restaurants (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  geohash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (owner_user_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS riders (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  capacity INTEGER NOT NULL DEFAULT 2 CHECK(capacity >= 1 AND capacity <= 10),
  active_orders INTEGER NOT NULL DEFAULT 0 CHECK(active_orders >= 0),
  online INTEGER NOT NULL DEFAULT 0 CHECK(online IN (0, 1)),
  lat REAL,
  lng REAL,
  geohash TEXT,
  heading REAL,
  speed_mps REAL,
  ema_speed_mps REAL,
  last_seen_at INTEGER,
  version INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id)
);

CREATE INDEX IF NOT EXISTS idx_riders_online_cap ON riders(online, active_orders, capacity);
CREATE INDEX IF NOT EXISTS idx_riders_geohash ON riders(geohash) WHERE online = 1;

CREATE TABLE IF NOT EXISTS rider_location_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rider_id TEXT NOT NULL,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  speed_mps REAL,
  heading REAL,
  recorded_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_loc_hist_rider_time ON rider_location_history(rider_id, recorded_at DESC);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL,
  restaurant_id TEXT NOT NULL,
  assigned_rider_id TEXT,
  status TEXT NOT NULL CHECK(status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  payment_status TEXT NOT NULL DEFAULT 'PENDING' CHECK(payment_status IN ('PENDING','PAID','FAILED','REFUNDED')),
  items_json TEXT NOT NULL,
  total REAL NOT NULL CHECK(total > 0),
  pickup_lat REAL NOT NULL,
  pickup_lng REAL NOT NULL,
  dropoff_lat REAL NOT NULL,
  dropoff_lng REAL NOT NULL,
  delivery_address TEXT,
  prep_time_minutes INTEGER NOT NULL DEFAULT 10,
  surge_multiplier REAL NOT NULL DEFAULT 1.0,
  batched INTEGER NOT NULL DEFAULT 0,
  batch_detour_km REAL NOT NULL DEFAULT 0,
  eta_minutes REAL,
  placed_at INTEGER NOT NULL,
  accepted_at INTEGER,
  ready_at INTEGER,
  assigned_at INTEGER,
  picked_up_at INTEGER,
  delivered_at INTEGER,
  cancelled_at INTEGER,
  updated_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status, updated_at);
CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_id, placed_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_restaurant ON orders(restaurant_id, placed_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_rider_active ON orders(assigned_rider_id, status);

CREATE TABLE IF NOT EXISTS order_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT,
  actor_id TEXT,
  actor_role TEXT,
  metadata_json TEXT,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (order_id) REFERENCES orders(id)
);

CREATE INDEX IF NOT EXISTS idx_order_events_order ON order_events(order_id, id ASC);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  idempotency_key TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status_code INTEGER NOT NULL,
  response_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (idempotency_key, actor_id)
);

CREATE TABLE IF NOT EXISTS payment_events (
  event_id TEXT PRIMARY KEY,
  order_id TEXT,
  event_type TEXT NOT NULL,
  amount REAL,
  payload_json TEXT NOT NULL,
  signature_ts INTEGER NOT NULL,
  status TEXT NOT NULL,
  processed_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_payment_events_order ON payment_events(order_id);

CREATE TABLE IF NOT EXISTS dispatch_jobs (
  order_id TEXT PRIMARY KEY,
  state TEXT NOT NULL CHECK(state IN ('QUEUED','PROCESSING','OFFERED','ASSIGNED','EXHAUSTED','CANCELLED')),
  attempts INTEGER NOT NULL DEFAULT 0,
  round INTEGER NOT NULL DEFAULT 1,
  enqueued_at INTEGER NOT NULL,
  next_attempt_at INTEGER NOT NULL,
  last_error TEXT,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_dispatch_jobs_state ON dispatch_jobs(state, next_attempt_at);

CREATE TABLE IF NOT EXISTS dispatch_offers (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  rider_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('PENDING','ACCEPTED','REJECTED','EXPIRED','CANCELLED')),
  distance_km REAL NOT NULL,
  detour_km REAL NOT NULL DEFAULT 0,
  batched INTEGER NOT NULL DEFAULT 0,
  surge_multiplier REAL NOT NULL DEFAULT 1.0,
  round INTEGER NOT NULL DEFAULT 1,
  offered_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  responded_at INTEGER
);

-- HARD DB INVARIANT: At most ONE pending offer per order at any instant.
CREATE UNIQUE INDEX IF NOT EXISTS idx_one_pending_offer_per_order
  ON dispatch_offers(order_id) WHERE status = 'PENDING';

CREATE INDEX IF NOT EXISTS idx_offers_rider_pending
  ON dispatch_offers(rider_id, status, expires_at);
CREATE INDEX IF NOT EXISTS idx_offers_order ON dispatch_offers(order_id, offered_at DESC);
CREATE INDEX IF NOT EXISTS idx_offers_expiry ON dispatch_offers(expires_at) WHERE status = 'PENDING';

CREATE TABLE IF NOT EXISTS assignments (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  rider_id TEXT NOT NULL,
  offer_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('ACTIVE','COMPLETED','CANCELLED')),
  batched INTEGER NOT NULL DEFAULT 0,
  detour_km REAL NOT NULL DEFAULT 0,
  surge_multiplier REAL NOT NULL DEFAULT 1.0,
  assigned_at INTEGER NOT NULL,
  ended_at INTEGER
);

-- HARD DB INVARIANT: An order can NEVER have two active assignments simultaneously.
CREATE UNIQUE INDEX IF NOT EXISTS idx_one_active_assignment_per_order
  ON assignments(order_id) WHERE status = 'ACTIVE';

CREATE INDEX IF NOT EXISTS idx_assignments_rider_active
  ON assignments(rider_id) WHERE status = 'ACTIVE';
`;

class Database {
  constructor(dbPath) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      const dir = path.dirname(dbPath);
      fs.mkdirSync(dir, { recursive: true });
    }
    this.conn = new DatabaseSync(dbPath);
    this.conn.exec('PRAGMA journal_mode = WAL;');
    this.conn.exec('PRAGMA synchronous = NORMAL;');
    this.conn.exec('PRAGMA foreign_keys = ON;');
    this.conn.exec('PRAGMA busy_timeout = 5000;');
    this.conn.exec(SCHEMA_SQL);
    this._inTx = false;
  }

  prepare(sql) {
    return this.conn.prepare(sql);
  }

  exec(sql) {
    return this.conn.exec(sql);
  }

  /**
   * Executes fn inside a serialized BEGIN IMMEDIATE write transaction.
   * Nested calls reuse the active transaction (safe re-entrancy).
   */
  transaction(fn) {
    if (this._inTx) {
      return fn();
    }
    this.conn.exec('BEGIN IMMEDIATE;');
    this._inTx = true;
    try {
      const result = fn();
      this.conn.exec('COMMIT;');
      return result;
    } catch (err) {
      try {
        this.conn.exec('ROLLBACK;');
      } catch {
        // Ignore rollback errors if connection already reset
      }
      throw err;
    } finally {
      this._inTx = false;
    }
  }

  close() {
    this.conn.close();
  }
}

module.exports = { Database };
