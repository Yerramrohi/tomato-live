'use strict';

const { conflict, forbidden } = require('./errors');

const ORDER_STATUS = Object.freeze({
  PLACED: 'PLACED',
  ACCEPTED: 'ACCEPTED',
  READY: 'READY',
  PICKED_UP: 'PICKED_UP',
  DELIVERED: 'DELIVERED',
  CANCELLED: 'CANCELLED',
});

const TERMINAL_STATES = new Set([ORDER_STATUS.DELIVERED, ORDER_STATUS.CANCELLED]);

const ALLOWED_TRANSITIONS = Object.freeze({
  [ORDER_STATUS.PLACED]: Object.freeze([ORDER_STATUS.ACCEPTED, ORDER_STATUS.CANCELLED]),
  [ORDER_STATUS.ACCEPTED]: Object.freeze([ORDER_STATUS.READY, ORDER_STATUS.CANCELLED]),
  [ORDER_STATUS.READY]: Object.freeze([ORDER_STATUS.PICKED_UP, ORDER_STATUS.CANCELLED]),
  [ORDER_STATUS.PICKED_UP]: Object.freeze([ORDER_STATUS.DELIVERED]),
  [ORDER_STATUS.DELIVERED]: Object.freeze([]),
  [ORDER_STATUS.CANCELLED]: Object.freeze([]),
});

const ROLE_TRANSITION_RULES = Object.freeze({
  [`${ORDER_STATUS.PLACED}->${ORDER_STATUS.ACCEPTED}`]: ['restaurant', 'admin', 'system'],
  [`${ORDER_STATUS.PLACED}->${ORDER_STATUS.CANCELLED}`]: ['customer', 'restaurant', 'admin'],
  [`${ORDER_STATUS.ACCEPTED}->${ORDER_STATUS.READY}`]: ['restaurant', 'admin'],
  [`${ORDER_STATUS.ACCEPTED}->${ORDER_STATUS.CANCELLED}`]: ['customer', 'restaurant', 'admin'],
  [`${ORDER_STATUS.READY}->${ORDER_STATUS.PICKED_UP}`]: ['rider', 'admin'],
  [`${ORDER_STATUS.READY}->${ORDER_STATUS.CANCELLED}`]: ['restaurant', 'admin'],
  [`${ORDER_STATUS.PICKED_UP}->${ORDER_STATUS.DELIVERED}`]: ['rider', 'admin'],
});

function isValidStatus(status) {
  return Object.prototype.hasOwnProperty.call(ALLOWED_TRANSITIONS, status);
}

function getAllowedNextStatuses(currentStatus) {
  return ALLOWED_TRANSITIONS[currentStatus] || [];
}

function assertLegalTransition(order, targetStatus, actor) {
  if (!isValidStatus(targetStatus)) {
    throw conflict('UNKNOWN_ORDER_STATUS', `Unknown target status '${targetStatus}'`, {
      target: targetStatus,
      valid_statuses: Object.keys(ALLOWED_TRANSITIONS),
    });
  }

  const allowed = getAllowedNextStatuses(order.status);
  if (!allowed.includes(targetStatus)) {
    throw conflict(
      'INVALID_STATE_TRANSITION',
      `Cannot transition order from ${order.status} to ${targetStatus}`,
      {
        order_id: order.id,
        from: order.status,
        to: targetStatus,
        allowed,
      }
    );
  }

  const ruleKey = `${order.status}->${targetStatus}`;
  const allowedRoles = ROLE_TRANSITION_RULES[ruleKey] || ['admin'];
  if (!allowedRoles.includes(actor.role)) {
    throw forbidden(
      'TRANSITION_NOT_ALLOWED_FOR_ROLE',
      `Role '${actor.role}' cannot transition order from ${order.status} to ${targetStatus}`,
      { from: order.status, to: targetStatus, role: actor.role, allowed_roles: allowedRoles }
    );
  }

  // Payment invariant: order may ONLY be accepted after payment succeeded.
  if (
    order.status === ORDER_STATUS.PLACED &&
    targetStatus === ORDER_STATUS.ACCEPTED &&
    actor.role !== 'system' &&
    order.payment_status !== 'PAID'
  ) {
    throw conflict(
      'PAYMENT_REQUIRED',
      'Order cannot be accepted before payment has succeeded',
      { order_id: order.id, payment_status: order.payment_status }
    );
  }

  // Ownership checks for non-admin actors.
  if (actor.role === 'customer' && order.customer_id !== actor.sub) {
    throw forbidden('ORDER_NOT_OWNED', 'Customer can only act on their own order');
  }
  if (actor.role === 'restaurant' && order.restaurant_id !== actor.sub) {
    throw forbidden('ORDER_NOT_OWNED', 'Restaurant can only act on its own order');
  }
  if (actor.role === 'rider') {
    if (!order.assigned_rider_id) {
      throw conflict('RIDER_NOT_ASSIGNED', 'Order does not have an assigned rider yet', {
        order_id: order.id,
      });
    }
    if (order.assigned_rider_id !== actor.sub) {
      throw forbidden('NOT_ASSIGNED_RIDER', 'Only the assigned rider can update delivery status');
    }
  }
}

module.exports = {
  ORDER_STATUS,
  TERMINAL_STATES,
  ALLOWED_TRANSITIONS,
  isValidStatus,
  getAllowedNextStatuses,
  assertLegalTransition,
};
