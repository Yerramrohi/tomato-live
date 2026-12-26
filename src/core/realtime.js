'use strict';

/**
 * Realtime pub/sub gateway supporting both Server-Sent Events (SSE)
 * and RFC 6455 WebSocket clients with sequence IDs, reconnect replay ring buffer,
 * and periodic keep-alive heartbeats.
 */
class RealtimeGateway {
  constructor() {
    /** @type {Map<string, Set<object>>} orderId -> Set<client> */
    this.orderClients = new Map();
    /** @type {Map<string, Array<object>>} orderId -> recent event ring buffer */
    this.orderReplay = new Map();
    /** @type {Set<object>} global dashboard SSE clients */
    this.opsClients = new Set();

    this.seq = 0;
    this.eventsPublished = 0;

    this._heartbeatTimer = setInterval(() => this.sendHeartbeats(), 15000);
    this._heartbeatTimer.unref();
  }

  _nextId() {
    this.seq += 1;
    return this.seq;
  }

  _formatSse(id, event, data) {
    return `id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  }

  addOrderSseClient(orderId, res, snapshotPayload, lastEventId = null) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();

    const client = {
      type: 'sse',
      send: (id, event, data) => {
        if (res.writableEnded || res.destroyed) return false;
        res.write(this._formatSse(id, event, data));
        return true;
      },
      heartbeat: () => {
        if (res.writableEnded || res.destroyed) return false;
        res.write(`: heartbeat ${Date.now()}\n\n`);
        return true;
      },
      close: () => {
        if (!res.writableEnded) res.end();
      },
    };

    let set = this.orderClients.get(orderId);
    if (!set) {
      set = new Set();
      this.orderClients.set(orderId, set);
    }
    set.add(client);

    // Emit initial snapshot immediately on subscribe.
    const snapId = this._nextId();
    client.send(snapId, 'snapshot', snapshotPayload);

    // Catch up missed events if client reconnected with Last-Event-ID.
    if (lastEventId !== null && Number.isFinite(Number(lastEventId))) {
      const sinceId = Number(lastEventId);
      const history = this.orderReplay.get(orderId) || [];
      for (const item of history) {
        if (item.id > sinceId) {
          client.send(item.id, item.event, item.data);
        }
      }
    }

    const cleanup = () => {
      const s = this.orderClients.get(orderId);
      if (s) {
        s.delete(client);
        if (s.size === 0) this.orderClients.delete(orderId);
      }
    };

    res.on('close', cleanup);
    res.on('error', cleanup);
    return client;
  }

  addOrderWsClient(orderId, wsSender, snapshotPayload) {
    const client = {
      type: 'ws',
      send: (id, event, data) => {
        try {
          wsSender.send(JSON.stringify({ id, event, data }));
          return true;
        } catch {
          return false;
        }
      },
      heartbeat: () => {
        try {
          wsSender.ping();
          return true;
        } catch {
          return false;
        }
      },
      close: () => {
        try {
          wsSender.close();
        } catch {
          // ignore
        }
      },
    };

    let set = this.orderClients.get(orderId);
    if (!set) {
      set = new Set();
      this.orderClients.set(orderId, set);
    }
    set.add(client);

    client.send(this._nextId(), 'snapshot', snapshotPayload);

    return () => {
      const s = this.orderClients.get(orderId);
      if (s) {
        s.delete(client);
        if (s.size === 0) this.orderClients.delete(orderId);
      }
    };
  }

  addOpsClient(res, initialPayload) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();

    const client = {
      send: (id, event, data) => {
        if (res.writableEnded || res.destroyed) return false;
        res.write(this._formatSse(id, event, data));
        return true;
      },
      heartbeat: () => {
        if (res.writableEnded || res.destroyed) return false;
        res.write(`: heartbeat ${Date.now()}\n\n`);
        return true;
      },
      close: () => {
        if (!res.writableEnded) res.end();
      },
    };

    this.opsClients.add(client);
    client.send(this._nextId(), 'snapshot', initialPayload);

    const cleanup = () => this.opsClients.delete(client);
    res.on('close', cleanup);
    res.on('error', cleanup);
    return client;
  }

  publishOrderEvent(orderId, event, data) {
    const id = this._nextId();
    const payload = {
      order_id: orderId,
      event,
      timestamp: new Date().toISOString(),
      ...data,
    };

    // Store in replay buffer (last 50 events per order).
    let ring = this.orderReplay.get(orderId);
    if (!ring) {
      ring = [];
      this.orderReplay.set(orderId, ring);
    }
    ring.push({ id, event, data: payload });
    if (ring.length > 50) ring.shift();
    if (this.orderReplay.size > 2000) {
      const oldestKey = this.orderReplay.keys().next().value;
      this.orderReplay.delete(oldestKey);
    }

    const clients = this.orderClients.get(orderId);
    if (clients) {
      for (const c of Array.from(clients)) {
        if (!c.send(id, event, payload)) {
          clients.delete(c);
        }
      }
      if (clients.size === 0) this.orderClients.delete(orderId);
    }

    // Mirror compact event onto ops dashboard stream.
    this.publishOpsEvent('order_event', payload);
    this.eventsPublished += 1;
    return id;
  }

  publishOpsEvent(event, data) {
    if (this.opsClients.size === 0) return;
    const id = this._nextId();
    for (const c of Array.from(this.opsClients)) {
      if (!c.send(id, event, data)) {
        this.opsClients.delete(c);
      }
    }
  }

  sendHeartbeats() {
    for (const [orderId, clients] of this.orderClients.entries()) {
      for (const c of Array.from(clients)) {
        if (!c.heartbeat()) clients.delete(c);
      }
      if (clients.size === 0) this.orderClients.delete(orderId);
    }
    for (const c of Array.from(this.opsClients)) {
      if (!c.heartbeat()) this.opsClients.delete(c);
    }
  }

  getClientCount() {
    let count = this.opsClients.size;
    for (const s of this.orderClients.values()) count += s.size;
    return count;
  }

  closeAll() {
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
    for (const clients of this.orderClients.values()) {
      for (const c of clients) c.close();
    }
    this.orderClients.clear();
    for (const c of this.opsClients) c.close();
    this.opsClients.clear();
  }
}

module.exports = { RealtimeGateway };
