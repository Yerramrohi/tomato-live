'use strict';

const { badRequest } = require('../core/errors');

const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MB

class Router {
  constructor() {
    this.routes = [];
  }

  add(method, pattern, handler) {
    const keys = [];
    const regexStr = pattern
      .replace(/\/+$/, '')
      .replace(/:([A-Za-z0-9_]+)/g, (_, key) => {
        keys.push(key);
        return '([^/]+)';
      });
    const finalRegex = new RegExp(`^${regexStr || '/'}$`);
    this.routes.push({
      method: method.toUpperCase(),
      pattern,
      regex: finalRegex,
      keys,
      handler,
    });
  }

  get(pattern, handler) { this.add('GET', pattern, handler); }
  post(pattern, handler) { this.add('POST', pattern, handler); }
  put(pattern, handler) { this.add('PUT', pattern, handler); }
  patch(pattern, handler) { this.add('PATCH', pattern, handler); }
  delete(pattern, handler) { this.add('DELETE', pattern, handler); }

  match(method, pathname) {
    const normalizedPath = pathname === '/' ? '/' : pathname.replace(/\/+$/, '');
    const upper = method.toUpperCase();
    for (const r of this.routes) {
      if (r.method !== upper) continue;
      const m = r.regex.exec(normalizedPath);
      if (!m) continue;
      const params = {};
      for (let i = 0; i < r.keys.length; i++) {
        params[r.keys[i]] = decodeURIComponent(m[i + 1]);
      }
      return { handler: r.handler, params, pattern: r.pattern };
    }
    return null;
  }
}

function readRawBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;

    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(badRequest('PAYLOAD_TOO_LARGE', `Request body exceeds ${maxBytes} bytes`));
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      resolve(Buffer.concat(chunks));
    });

    req.on('error', (err) => {
      reject(err);
    });
  });
}

function parseJsonBody(rawBuf) {
  if (!rawBuf || rawBuf.length === 0) return {};
  try {
    return JSON.parse(rawBuf.toString('utf8'));
  } catch {
    throw badRequest('INVALID_JSON', 'Request body is not valid JSON');
  }
}

function sendJson(res, statusCode, data, extraHeaders = {}) {
  const payload = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

function getClientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    return xff.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

module.exports = { Router, readRawBody, parseJsonBody, sendJson, getClientIp };
