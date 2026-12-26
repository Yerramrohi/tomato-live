'use strict';

function buildOpenApiSpec(serverUrl = '/') {
  const errorSchema = {
    type: 'object',
    properties: {
      error: {
        type: 'object',
        required: ['code', 'message', 'request_id'],
        properties: {
          code: { type: 'string', example: 'INVALID_STATE_TRANSITION' },
          message: { type: 'string', example: 'Cannot transition order from PLACED to DELIVERED' },
          details: { type: 'object' },
          request_id: { type: 'string', example: 'req_4f82a19bc31d' },
        },
      },
    },
  };

  return {
    openapi: '3.1.0',
    info: {
      title: 'Tomato Live — Order Dispatch & Live Tracking API',
      version: '1.0.0',
      description:
        'Production-grade backend for real-time food delivery dispatch: strict order state machine, idempotent order creation, high-frequency geohash location store with 60s offline detection, async worker-queue dispatch with atomic concurrency locks, SSE/WebSocket live tracking with dynamic ETA, HMAC-SHA256 signed payment webhooks with replay protection, grounded tool-calling AI support, route-aware 2-order batching, surge-aware assignment, and sliding-window rate limiting.',
    },
    servers: [{ url: serverUrl, description: 'Current deployment' }],
    tags: [
      { name: 'Auth', description: 'JWT registration, login, and role inspection' },
      { name: 'Orders', description: 'Idempotent order lifecycle & strict state machine' },
      { name: 'Payments', description: 'HMAC-SHA256 signed webhook processing' },
      { name: 'Riders', description: 'High-frequency location pings & offer acceptance' },
      { name: 'Tracking', description: 'Realtime SSE & WebSocket tracking with dynamic ETA' },
      { name: 'AI Support', description: 'Grounded tool-calling support & delay classification' },
      { name: 'Eval Hooks', description: 'Automated evaluation actor provisioning (flag-gated)' },
      { name: 'Ops', description: 'Health, live surge zones, and concurrency invariants' },
    ],
    components: {
      securitySchemes: {
        BearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
        },
      },
      schemas: {
        ErrorResponse: errorSchema,
        Coordinates: {
          type: 'object',
          required: ['lat', 'lng'],
          properties: {
            lat: { type: 'number', minimum: -90, maximum: 90, example: 12.9716 },
            lng: { type: 'number', minimum: -180, maximum: 180, example: 77.5946 },
          },
        },
        Order: {
          type: 'object',
          required: ['id', 'status', 'total'],
          properties: {
            id: { type: 'string', example: 'ord_9a2f4b...' },
            status: {
              type: 'string',
              enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
            },
            payment_status: { type: 'string', enum: ['PENDING', 'PAID', 'FAILED', 'REFUNDED'] },
            total: { type: 'number', example: 450 },
            customer_id: { type: 'string' },
            restaurant_id: { type: 'string' },
            assigned_rider_id: { type: ['string', 'null'] },
            surge_multiplier: { type: 'number', example: 1.0 },
            batched: { type: 'boolean' },
            batch_detour_km: { type: 'number' },
            eta_minutes: { type: ['number', 'null'] },
            eta: { type: 'object' },
            pickup: { $ref: '#/components/schemas/Coordinates' },
            dropoff: { $ref: '#/components/schemas/Coordinates' },
            items: { type: 'array', items: { type: 'object' } },
            events: { type: 'array', items: { type: 'object' } },
          },
        },
      },
    },
    paths: {
      '/health': {
        get: {
          tags: ['Ops'],
          summary: 'Health check',
          responses: { '200': { description: 'Service healthy' } },
        },
      },
      '/api/auth/register': {
        post: {
          tags: ['Auth'],
          summary: 'Register a customer, restaurant, rider, or admin',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['email', 'password', 'name', 'role'],
                  properties: {
                    email: { type: 'string', format: 'email' },
                    password: { type: 'string', minLength: 6 },
                    name: { type: 'string' },
                    role: { type: 'string', enum: ['customer', 'restaurant', 'rider', 'admin'] },
                    capacity: { type: 'integer', minimum: 1, maximum: 10, default: 2 },
                    lat: { type: 'number' },
                    lng: { type: 'number' },
                  },
                },
              },
            },
          },
          responses: {
            '201': { description: 'User created with JWT token' },
            '409': { description: 'Email already exists', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
          },
        },
      },
      '/api/auth/login': {
        post: {
          tags: ['Auth'],
          summary: 'Login and obtain JWT',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['email', 'password'],
                  properties: { email: { type: 'string' }, password: { type: 'string' } },
                },
              },
            },
          },
          responses: { '200': { description: 'JWT issued' }, '401': { description: 'Invalid credentials' } },
        },
      },
      '/api/auth/me': {
        get: {
          tags: ['Auth'],
          summary: 'Current authenticated principal',
          security: [{ BearerAuth: [] }],
          responses: { '200': { description: 'Actor claims' } },
        },
      },
      '/api/orders': {
        post: {
          tags: ['Orders'],
          summary: 'Create an order (idempotent via Idempotency-Key header)',
          security: [{ BearerAuth: [] }],
          parameters: [
            {
              name: 'Idempotency-Key',
              in: 'header',
              required: true,
              schema: { type: 'string' },
              description: 'Client-generated unique key ensuring duplicate retries never create duplicate orders',
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['restaurant_id'],
                  properties: {
                    restaurant_id: { type: 'string' },
                    items: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          name: { type: 'string' },
                          qty: { type: 'integer' },
                          price: { type: 'number' },
                        },
                      },
                    },
                    dropoff: { $ref: '#/components/schemas/Coordinates' },
                    total: { type: 'number' },
                    delivery_address: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: {
            '201': { description: 'Order created', content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } } },
            '200': { description: 'Idempotent replay returning original order' },
            '409': { description: 'Idempotency key reused with a different payload' },
          },
        },
        get: {
          tags: ['Orders'],
          summary: 'List orders scoped to authenticated actor',
          security: [{ BearerAuth: [] }],
          responses: { '200': { description: 'Order list' } },
        },
      },
      '/api/orders/{id}': {
        get: {
          tags: ['Orders'],
          summary: 'Get full order details, live ETA, rider location, and audit events',
          security: [{ BearerAuth: [] }],
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Order JSON', content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } } },
            '404': { description: 'Order not found' },
          },
        },
      },
      '/api/orders/{id}/status': {
        post: {
          tags: ['Orders'],
          summary: 'Transition order state (strict state machine; READY enqueues async dispatch)',
          security: [{ BearerAuth: [] }],
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['status'],
                  properties: {
                    status: {
                      type: 'string',
                      enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
                    },
                  },
                },
              },
            },
          },
          responses: {
            '200': { description: 'Transition succeeded' },
            '409': { description: 'Illegal transition or payment required' },
          },
        },
      },
      '/api/orders/{id}/track': {
        get: {
          tags: ['Tracking'],
          summary: 'Realtime Server-Sent Events (SSE) tracking stream with live rider location & ETA',
          description: 'Accepts Authorization: Bearer <jwt> OR ?token=<jwt>. Also supports WebSocket at ws://<host>/ws/orders/{id}/track.',
          security: [{ BearerAuth: [] }],
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'token', in: 'query', required: false, schema: { type: 'string' } },
            { name: 'Last-Event-ID', in: 'header', required: false, schema: { type: 'string' } },
          ],
          responses: { '200': { description: 'text/event-stream emitting snapshot, status, assignment, location, eta events' } },
        },
      },
      '/api/riders/{id}/location': {
        post: {
          tags: ['Riders'],
          summary: 'Ingest rider GPS ping (O(1) spatial index update + coalesced write-behind)',
          security: [{ BearerAuth: [] }],
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['lat', 'lng'],
                  properties: {
                    lat: { type: 'number' },
                    lng: { type: 'number' },
                    heading: { type: 'number' },
                    speed_mps: { type: 'number' },
                  },
                },
              },
            },
          },
          responses: { '200': { description: 'Location ingested' } },
        },
      },
      '/api/riders/{id}/offers': {
        get: {
          tags: ['Riders'],
          summary: 'List pending dispatch offers for a rider',
          security: [{ BearerAuth: [] }],
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'include_all', in: 'query', schema: { type: 'boolean' } },
          ],
          responses: { '200': { description: '{ offers: [{ offer_id, order_id, ... }] }' } },
        },
      },
      '/api/riders/{id}/offers/{offerId}/accept': {
        post: {
          tags: ['Riders'],
          summary: 'Atomically accept a dispatch offer (enforces timeout, capacity, single assignment)',
          security: [{ BearerAuth: [] }],
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'offerId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Offer accepted and order assigned' },
            '409': { description: 'OFFER_EXPIRED, RIDER_AT_CAPACITY, or ORDER_ALREADY_ASSIGNED' },
          },
        },
      },
      '/api/riders/{id}/offers/{offerId}/reject': {
        post: {
          tags: ['Riders'],
          summary: 'Reject a dispatch offer and immediately re-dispatch to next rider',
          security: [{ BearerAuth: [] }],
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'offerId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: { '200': { description: 'Offer rejected and order re-queued' } },
        },
      },
      '/api/payments/webhook': {
        post: {
          tags: ['Payments'],
          summary: 'Signed payment webhook (HMAC-SHA256 + timestamp replay window + idempotency)',
          parameters: [
            {
              name: 'X-Signature',
              in: 'header',
              required: true,
              schema: { type: 'string' },
              description: 'Format: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>',
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['id', 'type', 'data'],
                  properties: {
                    id: { type: 'string' },
                    type: { type: 'string', enum: ['payment.succeeded', 'payment.failed'] },
                    data: {
                      type: 'object',
                      properties: {
                        order_id: { type: 'string' },
                        amount: { type: 'number' },
                      },
                    },
                  },
                },
              },
            },
          },
          responses: {
            '200': { description: 'Webhook processed (or idempotent duplicate acknowledged)' },
            '401': { description: 'Missing, forged, or expired HMAC signature' },
            '422': { description: 'Payment amount mismatch' },
          },
        },
      },
      '/api/support/ask': {
        post: {
          tags: ['AI Support'],
          summary: 'Grounded AI support assistant backed by real tool calls + ops delay classifier',
          security: [{ BearerAuth: [] }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['order_id', 'question'],
                  properties: {
                    order_id: { type: 'string' },
                    question: { type: 'string', example: 'Where is my order and why is it late?' },
                  },
                },
              },
            },
          },
          responses: { '200': { description: 'Grounded answer with auditable tool_calls and delay_classification' } },
        },
      },
      '/api/eval/actors': {
        post: {
          tags: ['Eval Hooks'],
          summary: 'Provision riders, restaurants, and customers near coordinates (ENABLE_EVAL_HOOKS=true)',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    riders: { type: 'integer', default: 1 },
                    restaurants: { type: 'integer', default: 1 },
                    customers: { type: 'integer', default: 1 },
                    near: { $ref: '#/components/schemas/Coordinates' },
                    rider_capacity: { type: 'integer', default: 2 },
                  },
                },
              },
            },
          },
          responses: { '201': { description: 'Provisioned actors with signed JWT tokens' } },
        },
      },
      '/api/ops/metrics': {
        get: {
          tags: ['Ops'],
          summary: 'Live dispatch metrics, geo store stats, rate limiter & hard invariant checks',
          responses: { '200': { description: 'Telemetry snapshot' } },
        },
      },
      '/api/ops/surge': {
        get: {
          tags: ['Ops'],
          summary: 'Live surge multipliers by geohash demand zone',
          responses: { '200': { description: 'Active surge zones' } },
        },
      },
    },
  };
}

module.exports = { buildOpenApiSpec };
