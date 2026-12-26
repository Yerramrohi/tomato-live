'use strict';

const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');

/**
 * In-process HTTP client that drives app.handleRequest directly without opening TCP sockets.
 * Exercises the complete HTTP middleware, raw-body reader, router, SSE streaming, headers,
 * status codes, and async concurrency inside restricted sandboxes as well as CI.
 */
function createInProcessClient(app) {
  function makeHeadersMap(obj) {
    const map = new Map();
    for (const [k, v] of Object.entries(obj || {})) {
      if (v !== undefined && v !== null) {
        map.set(k.toLowerCase(), String(v));
      }
    }
    return {
      get: (name) => map.get(String(name).toLowerCase()) ?? null,
      has: (name) => map.has(String(name).toLowerCase()),
      entries: () => map.entries(),
    };
  }

  function createReqRes(method, path, headers = {}, rawBuf = Buffer.alloc(0)) {
    const lowerHeaders = {};
    for (const [k, v] of Object.entries(headers)) {
      lowerHeaders[k.toLowerCase()] = String(v);
    }
    if (!lowerHeaders.host) lowerHeaders.host = '127.0.0.1:3000';

    const req = new Readable({
      read() {
        if (rawBuf.length > 0) this.push(rawBuf);
        this.push(null);
      },
    });
    req.method = method.toUpperCase();
    req.url = path;
    req.headers = lowerHeaders;
    req.socket = { remoteAddress: '127.0.0.1' };

    const res = new EventEmitter();
    res.statusCode = 200;
    res.headersSent = false;
    res.writableEnded = false;
    res.destroyed = false;
    const resHeaders = {};
    const chunks = [];
    const streamWaiters = [];

    res.setHeader = (name, val) => {
      resHeaders[String(name).toLowerCase()] = String(val);
    };
    res.getHeader = (name) => resHeaders[String(name).toLowerCase()];
    res.writeHead = (code, hdrs = {}) => {
      res.statusCode = code;
      for (const [k, v] of Object.entries(hdrs)) {
        resHeaders[String(k).toLowerCase()] = String(v);
      }
      res.headersSent = true;
    };
    res.flushHeaders = () => {
      res.headersSent = true;
    };
    res.write = (chunk) => {
      if (res.writableEnded) return false;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      chunks.push(buf);
      for (const w of streamWaiters.splice(0)) w();
      return true;
    };
    res.end = (chunk) => {
      if (chunk !== undefined && chunk !== null) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
        chunks.push(buf);
      }
      res.writableEnded = true;
      res.emit('finish');
      for (const w of streamWaiters.splice(0)) w();
    };
    res.destroy = () => {
      res.destroyed = true;
      res.writableEnded = true;
      res.emit('close');
      for (const w of streamWaiters.splice(0)) w();
    };

    const waitEnd = () =>
      res.writableEnded
        ? Promise.resolve()
        : new Promise((resolve) => {
            res.once('finish', resolve);
            res.once('close', resolve);
          });

    return { req, res, resHeaders, chunks, streamWaiters, waitEnd };
  }

  async function req(method, path, { headers = {}, body = undefined, rawBody = undefined } = {}) {
    let rawBuf = Buffer.alloc(0);
    const hdrs = { ...headers };
    if (rawBody !== undefined) {
      rawBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody), 'utf8');
      if (!hdrs['Content-Type'] && !hdrs['content-type']) hdrs['Content-Type'] = 'application/json';
    } else if (body !== undefined) {
      rawBuf = Buffer.from(JSON.stringify(body), 'utf8');
      if (!hdrs['Content-Type'] && !hdrs['content-type']) hdrs['Content-Type'] = 'application/json';
    }

    const rr = createReqRes(method, path, hdrs, rawBuf);
    const done = rr.waitEnd();
    await app.handleRequest(rr.req, rr.res);
    await done;

    const text = Buffer.concat(rr.chunks).toString('utf8');
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return {
      status: rr.res.statusCode,
      headers: makeHeadersMap(rr.resHeaders),
      json,
      text,
    };
  }

  function openSse(path, headers = {}) {
    const rr = createReqRes('GET', path, headers, Buffer.alloc(0));
    app.handleRequest(rr.req, rr.res);
    return {
      get status() { return rr.res.statusCode; },
      get headers() { return makeHeadersMap(rr.resHeaders); },
      get text() { return Buffer.concat(rr.chunks).toString('utf8'); },
      waitFor(predicate, timeoutMs = 3000) {
        return new Promise((resolve) => {
          let timer = null;
          const check = () => {
            const current = Buffer.concat(rr.chunks).toString('utf8');
            if (predicate(current)) {
              if (timer) clearTimeout(timer);
              resolve(current);
              return true;
            }
            return false;
          };
          if (check()) return;
          timer = setTimeout(() => {
            resolve(Buffer.concat(rr.chunks).toString('utf8'));
          }, timeoutMs);
          const loop = () => {
            if (rr.res.writableEnded || rr.res.destroyed) {
              clearTimeout(timer);
              resolve(Buffer.concat(rr.chunks).toString('utf8'));
              return;
            }
            if (!check()) rr.streamWaiters.push(loop);
          };
          rr.streamWaiters.push(loop);
        });
      },
      close() {
        rr.res.destroy();
      },
    };
  }

  return { req, openSse };
}

module.exports = { createInProcessClient };
