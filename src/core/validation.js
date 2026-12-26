'use strict';

const { unprocessable, badRequest } = require('./errors');

function requireObject(value, field = 'body') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw badRequest('INVALID_JSON', `${field} must be a JSON object`);
  }
  return value;
}

function requireNonEmptyString(value, field, maxLen = 200) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw unprocessable('VALIDATION_ERROR', `${field} must be a non-empty string`, { field });
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLen) {
    throw unprocessable('VALIDATION_ERROR', `${field} exceeds maximum length of ${maxLen}`, {
      field,
      max_length: maxLen,
    });
  }
  return trimmed;
}

function validateCoordinates(lat, lng, label = 'location') {
  const nLat = Number(lat);
  const nLng = Number(lng);
  if (!Number.isFinite(nLat) || nLat < -90 || nLat > 90) {
    throw unprocessable('INVALID_COORDINATES', `${label}.lat must be a number between -90 and 90`, {
      field: `${label}.lat`,
    });
  }
  if (!Number.isFinite(nLng) || nLng < -180 || nLng > 180) {
    throw unprocessable('INVALID_COORDINATES', `${label}.lng must be a number between -180 and 180`, {
      field: `${label}.lng`,
    });
  }
  return { lat: nLat, lng: nLng };
}

function validatePositiveInt(value, field, min = 1, max = 1000) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw unprocessable(
      'VALIDATION_ERROR',
      `${field} must be an integer between ${min} and ${max}`,
      { field, min, max }
    );
  }
  return n;
}

function validatePositiveNumber(value, field, max = 1_000_000) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0 || n > max) {
    throw unprocessable(
      'VALIDATION_ERROR',
      `${field} must be a positive number <= ${max}`,
      { field }
    );
  }
  return n;
}

function validateEmail(value) {
  const s = requireNonEmptyString(value, 'email', 254).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) {
    throw unprocessable('VALIDATION_ERROR', 'email must be a valid email address', {
      field: 'email',
    });
  }
  return s;
}

function roundMoney(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

function normalizeCreateOrderPayload(body, defaultDropoff) {
  requireObject(body);
  const restaurantId = requireNonEmptyString(body.restaurant_id ?? body.restaurantId, 'restaurant_id', 128);

  let dropoff = null;
  if (body.dropoff && typeof body.dropoff === 'object') {
    dropoff = validateCoordinates(body.dropoff.lat, body.dropoff.lng, 'dropoff');
  } else if (body.delivery_location && typeof body.delivery_location === 'object') {
    dropoff = validateCoordinates(body.delivery_location.lat, body.delivery_location.lng, 'delivery_location');
  } else if (body.deliveryLocation && typeof body.deliveryLocation === 'object') {
    dropoff = validateCoordinates(body.deliveryLocation.lat, body.deliveryLocation.lng, 'deliveryLocation');
  } else if (body.lat !== undefined && body.lng !== undefined) {
    dropoff = validateCoordinates(body.lat, body.lng, 'dropoff');
  } else if (defaultDropoff) {
    dropoff = validateCoordinates(defaultDropoff.lat, defaultDropoff.lng, 'dropoff');
  } else {
    throw unprocessable('VALIDATION_ERROR', 'dropoff coordinates { lat, lng } are required', {
      field: 'dropoff',
    });
  }

  let items = [];
  let computedTotal = 0;
  let allItemsHavePrice = true;

  if (Array.isArray(body.items) && body.items.length > 0) {
    if (body.items.length > 100) {
      throw unprocessable('VALIDATION_ERROR', 'items cannot exceed 100 entries', { field: 'items' });
    }
    items = body.items.map((item, idx) => {
      if (!item || typeof item !== 'object') {
        throw unprocessable('VALIDATION_ERROR', `items[${idx}] must be an object`, {
          field: `items[${idx}]`,
        });
      }
      const name = requireNonEmptyString(item.name ?? item.sku ?? item.item_id ?? `Item ${idx + 1}`, `items[${idx}].name`, 160);
      const qtyRaw = item.qty ?? item.quantity ?? 1;
      const qty = validatePositiveInt(qtyRaw, `items[${idx}].qty`, 1, 100);
      const priceRaw = item.price ?? item.unit_price ?? item.amount;
      if (priceRaw === undefined || priceRaw === null) {
        allItemsHavePrice = false;
        return { name, qty, price: null };
      }
      const price = validatePositiveNumber(priceRaw, `items[${idx}].price`, 100000);
      computedTotal += price * qty;
      return { name, qty, price: roundMoney(price) };
    });
  } else if (body.total === undefined && body.amount === undefined) {
    throw unprocessable('VALIDATION_ERROR', 'Provide non-empty items or a positive total', {
      field: 'items',
    });
  }

  let total;
  if (items.length > 0 && allItemsHavePrice && computedTotal > 0) {
    total = roundMoney(computedTotal);
  } else if (body.total !== undefined || body.amount !== undefined) {
    total = roundMoney(validatePositiveNumber(body.total ?? body.amount, 'total', 1_000_000));
  } else {
    throw unprocessable('VALIDATION_ERROR', 'Order total could not be determined; provide item prices or total', {
      field: 'total',
    });
  }

  const deliveryAddress =
    typeof body.delivery_address === 'string'
      ? body.delivery_address.trim().slice(0, 300)
      : typeof body.address === 'string'
        ? body.address.trim().slice(0, 300)
        : null;

  const prepTimeMinutes =
    body.prep_time_minutes !== undefined
      ? validatePositiveInt(body.prep_time_minutes, 'prep_time_minutes', 1, 120)
      : 10;

  return {
    restaurantId,
    items,
    total,
    dropoff,
    deliveryAddress,
    prepTimeMinutes,
  };
}

module.exports = {
  requireObject,
  requireNonEmptyString,
  validateCoordinates,
  validatePositiveInt,
  validatePositiveNumber,
  validateEmail,
  roundMoney,
  normalizeCreateOrderPayload,
};
