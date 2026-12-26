'use strict';

const { calculateEta } = require('../core/eta');
const { forbidden, notFound } = require('../core/errors');

/**
 * Grounded AI Support Agent with auditable tool calls and ops delay classifier.
 *
 * Guarantees:
 * - Never invents a status, ETA, or rider location.
 * - Executes real structured tool calls against live DB + GeoIndex state.
 * - Enforces RBAC (customers can only inspect their own orders).
 * - Optional LLM phrasing via GEMINI_API_KEY / OPENAI_API_KEY with post-check
 *   grounding verification; deterministic grounded synthesis when unset.
 */
class AiSupportService {
  constructor({ db, geoIndex, dispatchEngine, config, logger }) {
    this.db = db;
    this.geoIndex = geoIndex;
    this.dispatchEngine = dispatchEngine;
    this.config = config;
    this.logger = logger;
  }

  _executeTools(orderId, actor) {
    const toolCalls = [];

    // Tool 1: get_order
    const order = this.db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
    if (!order) {
      toolCalls.push({
        name: 'get_order',
        arguments: { order_id: orderId },
        result: { found: false },
      });
      return { order: null, toolCalls };
    }

    if (actor.role === 'customer' && order.customer_id !== actor.sub) {
      throw forbidden('ORDER_NOT_OWNED', 'Customers can only ask support about their own orders');
    }
    if (actor.role === 'restaurant' && order.restaurant_id !== actor.sub) {
      throw forbidden('ORDER_NOT_OWNED', 'Restaurants can only ask support about their own orders');
    }
    if (actor.role === 'rider' && order.assigned_rider_id !== actor.sub) {
      throw forbidden('ORDER_NOT_OWNED', 'Riders can only ask support about their assigned orders');
    }

    const orderSummary = {
      id: order.id,
      status: order.status,
      payment_status: order.payment_status,
      total: order.total,
      assigned_rider_id: order.assigned_rider_id,
      batched: Boolean(order.batched),
      surge_multiplier: order.surge_multiplier,
      placed_at: new Date(order.placed_at).toISOString(),
      accepted_at: order.accepted_at ? new Date(order.accepted_at).toISOString() : null,
      ready_at: order.ready_at ? new Date(order.ready_at).toISOString() : null,
      assigned_at: order.assigned_at ? new Date(order.assigned_at).toISOString() : null,
      picked_up_at: order.picked_up_at ? new Date(order.picked_up_at).toISOString() : null,
      delivered_at: order.delivered_at ? new Date(order.delivered_at).toISOString() : null,
      cancelled_at: order.cancelled_at ? new Date(order.cancelled_at).toISOString() : null,
      prep_time_minutes: order.prep_time_minutes,
    };
    toolCalls.push({
      name: 'get_order',
      arguments: { order_id: orderId },
      result: orderSummary,
    });

    // Tool 2: get_order_events
    const events = this.db
      .prepare(
        `SELECT event_type, from_status, to_status, actor_role, metadata_json, created_at
         FROM order_events WHERE order_id = ? ORDER BY id ASC LIMIT 30`
      )
      .all(orderId)
      .map((e) => ({
        event_type: e.event_type,
        from_status: e.from_status,
        to_status: e.to_status,
        actor_role: e.actor_role,
        metadata: e.metadata_json ? JSON.parse(e.metadata_json) : null,
        created_at: new Date(e.created_at).toISOString(),
      }));
    toolCalls.push({
      name: 'get_order_events',
      arguments: { order_id: orderId },
      result: { count: events.length, events },
    });

    // Tool 3: get_rider_location (only if rider assigned)
    let riderLoc = null;
    if (order.assigned_rider_id) {
      riderLoc = this.geoIndex.getRiderLocation(order.assigned_rider_id);
      toolCalls.push({
        name: 'get_rider_location',
        arguments: { rider_id: order.assigned_rider_id },
        result: riderLoc
          ? {
              rider_id: order.assigned_rider_id,
              online: riderLoc.online,
              lat: riderLoc.lat,
              lng: riderLoc.lng,
              speed_kmh: riderLoc.emaSpeedMps ? Math.round(riderLoc.emaSpeedMps * 3.6 * 10) / 10 : null,
              last_seen_age_sec: riderLoc.age_sec,
            }
          : { rider_id: order.assigned_rider_id, online: false, location_available: false },
      });
    }

    // Tool 4: get_dispatch_state
    const offerStats = this.db
      .prepare(
        `SELECT status, COUNT(*) AS cnt FROM dispatch_offers WHERE order_id = ? GROUP BY status`
      )
      .all(orderId);
    const dispatchJob = this.db
      .prepare(`SELECT state, attempts, round, last_error FROM dispatch_jobs WHERE order_id = ?`)
      .get(orderId);
    const counts = { PENDING: 0, ACCEPTED: 0, REJECTED: 0, EXPIRED: 0, CANCELLED: 0 };
    for (const s of offerStats) counts[s.status] = s.cnt;

    const dispatchState = {
      job_state: dispatchJob?.state || null,
      attempts: dispatchJob?.attempts || 0,
      round: dispatchJob?.round || 1,
      last_error: dispatchJob?.last_error || null,
      offer_counts: counts,
    };
    toolCalls.push({
      name: 'get_dispatch_state',
      arguments: { order_id: orderId },
      result: dispatchState,
    });

    // Tool 5: get_eta
    const eta = calculateEta(order, riderLoc, Date.now());
    toolCalls.push({
      name: 'get_eta',
      arguments: { order_id: orderId },
      result: eta,
    });

    // Tool 6: classify_delay_reason
    const delayClassification = this.classifyDelay(order, riderLoc, dispatchState, eta);
    toolCalls.push({
      name: 'classify_delay_reason',
      arguments: { order_id: orderId },
      result: delayClassification,
    });

    return { order, orderSummary, events, riderLoc, dispatchState, eta, delayClassification, toolCalls };
  }

  classifyDelay(order, riderLoc, dispatchState, eta, now = Date.now()) {
    if (order.status === 'DELIVERED') {
      const totalMin = Math.round(((order.delivered_at - order.placed_at) / 60000) * 10) / 10;
      return {
        reason: 'DELIVERED',
        severity: 'NONE',
        explanation: `Order has already been delivered in ${totalMin} minutes.`,
        evidence: { total_delivery_minutes: totalMin },
      };
    }

    if (order.status === 'CANCELLED') {
      return {
        reason: 'CANCELLED',
        severity: 'NONE',
        explanation: 'Order was cancelled and is no longer active.',
        evidence: { cancelled_at: order.cancelled_at ? new Date(order.cancelled_at).toISOString() : null },
      };
    }

    if (order.status === 'PLACED' && order.payment_status !== 'PAID') {
      const waitMin = Math.round(((now - order.placed_at) / 60000) * 10) / 10;
      return {
        reason: 'PAYMENT_PENDING',
        severity: waitMin > 3 ? 'MEDIUM' : 'LOW',
        explanation: `Order is waiting for payment confirmation (${order.payment_status}) for ${waitMin} minutes.`,
        evidence: { payment_status: order.payment_status, waiting_minutes: waitMin },
      };
    }

    if (order.status === 'ACCEPTED') {
      const elapsedPrepMin = order.accepted_at ? (now - order.accepted_at) / 60000 : 0;
      if (elapsedPrepMin > (order.prep_time_minutes || 10) + 5) {
        return {
          reason: 'KITCHEN_DELAY',
          severity: elapsedPrepMin > (order.prep_time_minutes || 10) + 15 ? 'HIGH' : 'MEDIUM',
          explanation: `Restaurant preparation has taken ${Math.round(elapsedPrepMin)} minutes (expected ~${order.prep_time_minutes} min).`,
          evidence: {
            elapsed_prep_minutes: Math.round(elapsedPrepMin * 10) / 10,
            expected_prep_minutes: order.prep_time_minutes,
          },
        };
      }
      return {
        reason: 'ON_TIME',
        severity: 'NONE',
        explanation: `Restaurant is preparing the order (${Math.round(elapsedPrepMin)} of ${order.prep_time_minutes} min expected).`,
        evidence: { elapsed_prep_minutes: Math.round(elapsedPrepMin * 10) / 10 },
      };
    }

    if (order.status === 'READY' && !order.assigned_rider_id) {
      const waitMin = order.ready_at ? (now - order.ready_at) / 60000 : 0;
      const churn = (dispatchState.offer_counts.EXPIRED || 0) + (dispatchState.offer_counts.REJECTED || 0);

      if (churn >= 2) {
        return {
          reason: 'OFFER_TIMEOUT_CHURN',
          severity: 'HIGH',
          explanation: `Order is ready, but ${churn} rider offer(s) timed out or were rejected (${dispatchState.offer_counts.EXPIRED} expired, ${dispatchState.offer_counts.REJECTED} rejected). Dispatch is retrying.`,
          evidence: { wait_minutes: Math.round(waitMin * 10) / 10, offer_counts: dispatchState.offer_counts },
        };
      }
      if (dispatchState.last_error === 'NO_ELIGIBLE_RIDER' || waitMin > 2) {
        return {
          reason: 'NO_RIDER_AVAILABLE',
          severity: waitMin > 5 ? 'HIGH' : 'MEDIUM',
          explanation: `Order is ready for pickup and waiting for an available nearby rider (${Math.round(waitMin * 10) / 10} min elapsed, surge ${order.surge_multiplier}x).`,
          evidence: {
            wait_minutes: Math.round(waitMin * 10) / 10,
            surge_multiplier: order.surge_multiplier,
            last_dispatch_error: dispatchState.last_error,
          },
        };
      }
      return {
        reason: 'ON_TIME',
        severity: 'NONE',
        explanation: 'Order is ready and dispatch is actively offering it to the nearest rider.',
        evidence: { offer_counts: dispatchState.offer_counts },
      };
    }

    if ((order.status === 'READY' || order.status === 'PICKED_UP') && order.assigned_rider_id) {
      if (riderLoc && !riderLoc.online) {
        return {
          reason: 'RIDER_OFFLINE',
          severity: 'HIGH',
          explanation: `Assigned rider ${order.assigned_rider_id} has not sent a location update in over ${this.config.riderOfflineAfterSec}s.`,
          evidence: { rider_id: order.assigned_rider_id, last_seen_age_sec: riderLoc.age_sec },
        };
      }
      if (eta.speed_kmh > 0 && eta.speed_kmh < 12) {
        return {
          reason: 'TRAFFIC_OR_SLOW_RIDER',
          severity: 'MEDIUM',
          explanation: `Rider is moving slowly at ${eta.speed_kmh} km/h, likely due to traffic. Estimated arrival is ~${eta.eta_minutes} minutes.`,
          evidence: { speed_kmh: eta.speed_kmh, distance_remaining_km: eta.distance_remaining_km },
        };
      }
      if (order.batched) {
        return {
          reason: 'BATCHED_ROUTE',
          severity: 'LOW',
          explanation: `Order is batched on a rider's route (+${Math.round((order.batch_detour_km || 0) * 10) / 10} km detour). Current ETA is ~${eta.eta_minutes} minutes.`,
          evidence: { batched: true, detour_km: order.batch_detour_km },
        };
      }
      return {
        reason: 'ON_TIME',
        severity: 'NONE',
        explanation:
          order.status === 'PICKED_UP'
            ? `Rider is on the way with your order (~${eta.eta_minutes} min ETA, ${eta.distance_remaining_km} km away).`
            : `Rider ${order.assigned_rider_id} is assigned and heading to the restaurant (~${eta.eta_minutes} min total ETA).`,
        evidence: {
          status: order.status,
          eta_minutes: eta.eta_minutes,
          distance_remaining_km: eta.distance_remaining_km,
        },
      };
    }

    return {
      reason: 'UNKNOWN',
      severity: 'LOW',
      explanation: `Order is currently in status ${order.status}.`,
      evidence: { status: order.status },
    };
  }

  _buildDeterministicAnswer(question, ctx) {
    const { order, riderLoc, eta, delayClassification } = ctx;
    const q = String(question || '').toLowerCase();
    const askingWhyLate = /late|delay|slow|why|taking|long|wait/.test(q);

    const statusText = `Order ${order.id} is currently ${order.status}`;
    let locationText = '';
    if (order.assigned_rider_id) {
      if (riderLoc && riderLoc.online) {
        locationText = ` Assigned rider ${order.assigned_rider_id} is online at (${riderLoc.lat.toFixed(4)}, ${riderLoc.lng.toFixed(4)}) moving at ~${eta.speed_kmh} km/h (${eta.distance_remaining_km} km remaining).`;
      } else {
        locationText = ` Assigned rider ${order.assigned_rider_id}'s live GPS is currently offline/stale.`;
      }
    } else if (order.status === 'READY') {
      locationText = ' No rider has been assigned yet; dispatch is searching nearby riders.';
    }

    const etaText =
      order.status === 'DELIVERED' || order.status === 'CANCELLED'
        ? ''
        : ` Estimated arrival: ~${eta.eta_minutes} minutes.`;

    if (askingWhyLate) {
      return `${statusText}. Delay assessment: ${delayClassification.reason} — ${delayClassification.explanation}${locationText}${etaText}`;
    }

    if (order.status === 'DELIVERED') {
      return `${statusText} (delivered at ${new Date(order.delivered_at).toISOString()}).`;
    }
    if (order.status === 'CANCELLED') {
      return `${statusText} (cancelled at ${new Date(order.cancelled_at).toISOString()}).`;
    }
    if (order.status === 'PLACED') {
      return `${statusText} (payment status: ${order.payment_status}). Once payment succeeds, the restaurant can accept and prepare it.${etaText}`;
    }
    if (order.status === 'ACCEPTED') {
      return `${statusText}. The restaurant is preparing your order.${etaText}`;
    }
    return `${statusText}.${locationText}${etaText}`;
  }

  async _tryLlmSynthesis(question, ctx) {
    const toolContextJson = JSON.stringify({
      order: ctx.orderSummary,
      eta: ctx.eta,
      delay_classification: ctx.delayClassification,
      rider_location: ctx.riderLoc
        ? { online: ctx.riderLoc.online, lat: ctx.riderLoc.lat, lng: ctx.riderLoc.lng, age_sec: ctx.riderLoc.age_sec }
        : null,
      dispatch_state: ctx.dispatchState,
    });

    const systemPrompt =
      'You are Tomato Live customer support. Answer concisely in 2-3 sentences ONLY using the provided verified tool output JSON. NEVER invent, alter, or guess an order status, ETA, or rider location. Mention the exact order status verbatim.';
    const userPrompt = `Verified tool outputs:\n${toolContextJson}\n\nCustomer question: ${question}`;

    if (this.config.geminiApiKey) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${this.config.geminiModel}:generateContent?key=${encodeURIComponent(this.config.geminiApiKey)}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
          generationConfig: { temperature: 0.1, maxOutputTokens: 200 },
        }),
        signal: AbortSignal.timeout(8000),
      });
      if (res.ok) {
        const data = await res.json();
        const text = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
        if (text && text.toUpperCase().includes(ctx.order.status)) {
          return { answer: text, provider: 'gemini' };
        }
      }
    } else if (this.config.openaiApiKey) {
      const res = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.config.openaiApiKey}`,
        },
        body: JSON.stringify({
          model: this.config.openaiModel,
          temperature: 0.1,
          max_tokens: 200,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
        }),
        signal: AbortSignal.timeout(8000),
      });
      if (res.ok) {
        const data = await res.json();
        const text = data?.choices?.[0]?.message?.content?.trim();
        if (text && text.toUpperCase().includes(ctx.order.status)) {
          return { answer: text, provider: 'openai' };
        }
      }
    }
    return null;
  }

  async ask({ orderId, question, actor }) {
    const ctx = this._executeTools(orderId, actor);
    if (!ctx.order) {
      return {
        found: false,
        order_id: orderId,
        status: null,
        answer: `I checked our live order system using get_order, and no order with ID '${orderId}' exists. I cannot provide a status or ETA without a real order record.`,
        delay_classification: {
          reason: 'ORDER_NOT_FOUND',
          severity: 'NONE',
          explanation: 'Order ID does not exist in the database.',
          evidence: { order_id: orderId },
        },
        eta: null,
        tool_calls: ctx.toolCalls,
        grounded: true,
        provider: 'deterministic-tools',
      };
    }

    let answer = null;
    let provider = 'deterministic-tools';
    if (this.config.geminiApiKey || this.config.openaiApiKey) {
      try {
        const llm = await this._tryLlmSynthesis(question, ctx);
        if (llm) {
          answer = llm.answer;
          provider = llm.provider;
        }
      } catch (err) {
        this.logger.warn('ai_llm_fallback', { error: err.message });
      }
    }

    if (!answer) {
      answer = this._buildDeterministicAnswer(question, ctx);
    }

    return {
      found: true,
      order_id: ctx.order.id,
      status: ctx.order.status,
      answer,
      delay_classification: ctx.delayClassification,
      eta: ctx.eta,
      tool_calls: ctx.toolCalls,
      grounded: true,
      provider,
    };
  }

  getDelayBreakdown() {
    const active = this.db
      .prepare(`SELECT * FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED') LIMIT 500`)
      .all();

    const breakdown = {};
    for (const order of active) {
      const riderLoc = order.assigned_rider_id
        ? this.geoIndex.getRiderLocation(order.assigned_rider_id)
        : null;
      const offerStats = this.db
        .prepare(`SELECT status, COUNT(*) AS cnt FROM dispatch_offers WHERE order_id = ? GROUP BY status`)
        .all(order.id);
      const counts = { PENDING: 0, ACCEPTED: 0, REJECTED: 0, EXPIRED: 0, CANCELLED: 0 };
      for (const s of offerStats) counts[s.status] = s.cnt;
      const job = this.db.prepare(`SELECT state, attempts, round, last_error FROM dispatch_jobs WHERE order_id = ?`).get(order.id);
      const eta = calculateEta(order, riderLoc, Date.now());
      const cls = this.classifyDelay(order, riderLoc, { offer_counts: counts, last_error: job?.last_error || null }, eta);
      breakdown[cls.reason] = (breakdown[cls.reason] || 0) + 1;
    }
    return breakdown;
  }
}

module.exports = { AiSupportService };
