'use strict';

const crypto = require('node:crypto');
const path = require('node:path');

function toInt(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number.parseInt(String(value), 10);
  return Number.isFinite(n) ? n : fallback;
}

function toFloat(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number.parseFloat(String(value));
  return Number.isFinite(n) ? n : fallback;
}

function toBool(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return fallback;
}

function loadConfig(overrides = {}) {
  const env = process.env;
  const nodeEnv = overrides.nodeEnv ?? env.NODE_ENV ?? 'development';

  // Generate ephemeral random secret only if unset in dev/test so zero secrets are hardcoded.
  const defaultJwtSecret =
    nodeEnv === 'production'
      ? crypto.randomBytes(32).toString('hex')
      : 'dev-ephemeral-' + crypto.randomBytes(16).toString('hex');

  const config = {
    port: overrides.port ?? toInt(env.PORT, 3000),
    host: overrides.host ?? env.HOST ?? '0.0.0.0',
    nodeEnv,
    logLevel: overrides.logLevel ?? env.LOG_LEVEL ?? (nodeEnv === 'test' ? 'error' : 'info'),
    databasePath:
      overrides.databasePath ??
      env.DATABASE_PATH ??
      path.join(process.cwd(), 'data', 'tomato-live.db'),

    jwtSecret: overrides.jwtSecret ?? env.JWT_SECRET ?? defaultJwtSecret,
    jwtExpiresInSec: overrides.jwtExpiresInSec ?? toInt(env.JWT_EXPIRES_IN_SEC, 86400),

    paymentWebhookSecret:
      overrides.paymentWebhookSecret ??
      env.PAYMENT_WEBHOOK_SECRET ??
      'whsec_local_dev_unset',
    paymentWebhookToleranceSec:
      overrides.paymentWebhookToleranceSec ?? toInt(env.PAYMENT_WEBHOOK_TOLERANCE_SEC, 300),

    enableEvalHooks: overrides.enableEvalHooks ?? toBool(env.ENABLE_EVAL_HOOKS, true),

    riderOfflineAfterSec:
      overrides.riderOfflineAfterSec ?? toFloat(env.RIDER_OFFLINE_AFTER_SEC, 60),
    locationFlushIntervalMs:
      overrides.locationFlushIntervalMs ?? toInt(env.LOCATION_FLUSH_INTERVAL_MS, 1000),
    locationReaperIntervalMs:
      overrides.locationReaperIntervalMs ?? toInt(env.LOCATION_REAPER_INTERVAL_MS, 2000),

    dispatchWorkerConcurrency:
      overrides.dispatchWorkerConcurrency ?? toInt(env.DISPATCH_WORKER_CONCURRENCY, 4),
    dispatchOfferTimeoutSec:
      overrides.dispatchOfferTimeoutSec ?? toFloat(env.DISPATCH_OFFER_TIMEOUT_SEC, 30),
    dispatchBaseRadiusKm:
      overrides.dispatchBaseRadiusKm ?? toFloat(env.DISPATCH_BASE_RADIUS_KM, 5),
    dispatchMaxRadiusKm:
      overrides.dispatchMaxRadiusKm ?? toFloat(env.DISPATCH_MAX_RADIUS_KM, 15),
    dispatchRetryDelayMs:
      overrides.dispatchRetryDelayMs ?? toInt(env.DISPATCH_RETRY_DELAY_MS, 1500),
    dispatchSweepIntervalMs:
      overrides.dispatchSweepIntervalMs ?? toInt(env.DISPATCH_SWEEP_INTERVAL_MS, 500),

    batchEnabled: overrides.batchEnabled ?? toBool(env.BATCH_ENABLED, true),
    batchMaxDetourKm: overrides.batchMaxDetourKm ?? toFloat(env.BATCH_MAX_DETOUR_KM, 2.5),

    surgeEnabled: overrides.surgeEnabled ?? toBool(env.SURGE_ENABLED, true),
    surgeMaxMultiplier: overrides.surgeMaxMultiplier ?? toFloat(env.SURGE_MAX_MULTIPLIER, 2.5),

    rateLimitEnabled: overrides.rateLimitEnabled ?? toBool(env.RATE_LIMIT_ENABLED, true),
    rateLimitWindowMs: overrides.rateLimitWindowMs ?? toInt(env.RATE_LIMIT_WINDOW_MS, 60000),
    rateLimitDefaultMax: overrides.rateLimitDefaultMax ?? toInt(env.RATE_LIMIT_DEFAULT_MAX, 300),
    rateLimitLocationMax:
      overrides.rateLimitLocationMax ?? toInt(env.RATE_LIMIT_LOCATION_MAX, 1200),
    rateLimitAuthMax: overrides.rateLimitAuthMax ?? toInt(env.RATE_LIMIT_AUTH_MAX, 60),

    geminiApiKey: overrides.geminiApiKey ?? env.GEMINI_API_KEY ?? '',
    geminiModel: overrides.geminiModel ?? env.GEMINI_MODEL ?? 'gemini-2.0-flash',
    openaiApiKey: overrides.openaiApiKey ?? env.OPENAI_API_KEY ?? '',
    openaiModel: overrides.openaiModel ?? env.OPENAI_MODEL ?? 'gpt-4o-mini',

    seedDemoData: overrides.seedDemoData ?? toBool(env.SEED_DEMO_DATA, false),
    defaultCityCenter: { lat: 12.9716, lng: 77.5946 }, // Bengaluru
    jwtSecretWasGenerated: !(overrides.jwtSecret || env.JWT_SECRET),
    webhookSecretWasUnset: !(overrides.paymentWebhookSecret || env.PAYMENT_WEBHOOK_SECRET),
  };

  return config;
}

module.exports = { loadConfig };
