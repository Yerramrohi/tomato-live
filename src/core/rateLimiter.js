'use strict';

/**
 * In-memory fixed/sliding hybrid token-bucket rate limiter per (bucket, clientKey).
 * Emits standard X-RateLimit-* headers and cleans expired windows automatically.
 */
class RateLimiter {
  constructor(config) {
    this.enabled = config.rateLimitEnabled;
    this.windowMs = config.rateLimitWindowMs;
    this.buckets = new Map();
    this.blockedCount = 0;

    this._cleanupTimer = setInterval(() => this.cleanup(), Math.max(30000, this.windowMs));
    this._cleanupTimer.unref();
  }

  check(bucketName, key, maxRequests) {
    if (!this.enabled) {
      return {
        allowed: true,
        limit: maxRequests,
        remaining: maxRequests,
        resetAt: Math.ceil((Date.now() + this.windowMs) / 1000),
        retryAfterSec: 0,
      };
    }

    const now = Date.now();
    const compositeKey = `${bucketName}:${key}`;
    let state = this.buckets.get(compositeKey);
    if (!state || now - state.windowStart >= this.windowMs) {
      state = { windowStart: now, count: 0 };
      this.buckets.set(compositeKey, state);
    }

    state.count += 1;
    const resetMs = state.windowStart + this.windowMs;
    const resetAt = Math.ceil(resetMs / 1000);
    const remaining = Math.max(0, maxRequests - state.count);
    const allowed = state.count <= maxRequests;

    if (!allowed) {
      this.blockedCount += 1;
    }

    return {
      allowed,
      limit: maxRequests,
      remaining,
      resetAt,
      retryAfterSec: allowed ? 0 : Math.max(1, Math.ceil((resetMs - now) / 1000)),
    };
  }

  cleanup() {
    const now = Date.now();
    for (const [k, state] of this.buckets.entries()) {
      if (now - state.windowStart >= this.windowMs * 2) {
        this.buckets.delete(k);
      }
    }
  }

  stop() {
    if (this._cleanupTimer) {
      clearInterval(this._cleanupTimer);
      this._cleanupTimer = null;
    }
  }
}

module.exports = { RateLimiter };
