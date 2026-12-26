'use strict';

function renderDocsHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Tomato Live — API Docs (OpenAPI 3.1)</title>
  <style>
    :root {
      --bg: #0b0f17;
      --panel: #121826;
      --panel-2: #182133;
      --border: #26324a;
      --text: #e6edf7;
      --muted: #8ea0bf;
      --accent: #ff4d4f;
      --get: #38bdf8;
      --post: #34d399;
      --put: #fbbf24;
      --del: #f87171;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
    }
    header {
      padding: 20px 32px;
      background: linear-gradient(135deg, #161d2f 0%, #0f172a 100%);
      border-bottom: 1px solid var(--border);
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 16px;
    }
    .brand { display: flex; align-items: center; gap: 12px; }
    .dot {
      width: 14px; height: 14px; border-radius: 50%;
      background: var(--accent);
      box-shadow: 0 0 14px var(--accent);
    }
    h1 { margin: 0; font-size: 20px; letter-spacing: -0.02em; }
    .sub { color: var(--muted); font-size: 13px; margin-top: 2px; }
    .actions { display: flex; gap: 10px; align-items: center; }
    .btn {
      padding: 8px 14px; border-radius: 8px; border: 1px solid var(--border);
      background: var(--panel-2); color: var(--text); text-decoration: none;
      font-size: 13px; cursor: pointer; font-weight: 500;
    }
    .btn:hover { border-color: var(--accent); }
    .btn-primary { background: var(--accent); border-color: var(--accent); color: #fff; }
    .container { max-width: 1120px; margin: 24px auto; padding: 0 24px 60px; }
    .auth-bar {
      background: var(--panel); border: 1px solid var(--border); border-radius: 12px;
      padding: 14px 18px; margin-bottom: 24px; display: flex; gap: 12px; align-items: center; flex-wrap: wrap;
    }
    .auth-bar input {
      flex: 1; min-width: 240px; padding: 9px 12px; border-radius: 8px;
      border: 1px solid var(--border); background: #0a0f1a; color: var(--text);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px;
    }
    .tag-group { margin-bottom: 26px; }
    .tag-title {
      font-size: 15px; font-weight: 600; color: #f8fafc;
      margin: 0 0 10px; padding-bottom: 6px; border-bottom: 1px solid var(--border);
    }
    .endpoint {
      background: var(--panel); border: 1px solid var(--border);
      border-radius: 10px; margin-bottom: 10px; overflow: hidden;
    }
    .ep-head {
      padding: 12px 16px; display: flex; align-items: center; gap: 12px;
      cursor: pointer; user-select: none;
    }
    .ep-head:hover { background: var(--panel-2); }
    .method {
      font-size: 11px; font-weight: 700; padding: 3px 9px; border-radius: 6px;
      min-width: 58px; text-align: center; text-transform: uppercase;
    }
    .GET { background: rgba(56,189,248,.16); color: var(--get); border: 1px solid rgba(56,189,248,.35); }
    .POST { background: rgba(52,211,153,.16); color: var(--post); border: 1px solid rgba(52,211,153,.35); }
    .path { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; font-weight: 600; }
    .summary { color: var(--muted); font-size: 13px; margin-left: auto; }
    .ep-body {
      display: none; border-top: 1px solid var(--border);
      padding: 16px; background: #0e1420;
    }
    .endpoint.open .ep-body { display: block; }
    label { display: block; font-size: 12px; color: var(--muted); margin: 10px 0 4px; }
    input.field, textarea.field {
      width: 100%; padding: 8px 10px; border-radius: 8px;
      border: 1px solid var(--border); background: #090d16; color: var(--text);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px;
    }
    textarea.field { min-height: 92px; resize: vertical; }
    pre.resp {
      margin: 12px 0 0; padding: 12px; border-radius: 8px;
      background: #070a11; border: 1px solid var(--border);
      font-size: 12px; overflow-x: auto; white-space: pre-wrap; max-height: 360px;
    }
    .badge { font-size: 11px; padding: 2px 7px; border-radius: 99px; background: #1e293b; color: #cbd5e1; }
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <div class="dot"></div>
      <div>
        <h1>Tomato Live API Documentation</h1>
        <div class="sub">OpenAPI 3.1.0 &middot; Interactive Explorer (Self-Hosted, Zero External Dependencies)</div>
      </div>
    </div>
    <div class="actions">
      <a class="btn" href="/">Live Radar Dashboard</a>
      <a class="btn" href="/openapi.json" target="_blank">openapi.json</a>
      <a class="btn" href="/health" target="_blank">/health</a>
    </div>
  </header>

  <div class="container">
    <div class="auth-bar">
      <strong style="font-size:13px;">JWT Bearer Token:</strong>
      <input id="globalToken" placeholder="Paste JWT token here (or provision actors via POST /api/eval/actors)" />
      <button class="btn btn-primary" onclick="quickEval()">Quick Provision Eval Actors</button>
    </div>
    <div id="app">Loading OpenAPI specification...</div>
  </div>

  <script>
    let specData = null;

    async function loadSpec() {
      const res = await fetch('/openapi.json');
      specData = await res.json();
      render();
    }

    function render() {
      const byTag = {};
      for (const [path, methods] of Object.entries(specData.paths || {})) {
        for (const [method, op] of Object.entries(methods)) {
          const tag = (op.tags && op.tags[0]) || 'General';
          if (!byTag[tag]) byTag[tag] = [];
          byTag[tag].push({ path, method: method.toUpperCase(), op });
        }
      }

      const app = document.getElementById('app');
      app.innerHTML = '';
      let idx = 0;

      for (const [tag, items] of Object.entries(byTag)) {
        const group = document.createElement('div');
        group.className = 'tag-group';
        group.innerHTML = '<h2 class="tag-title">' + tag + '</h2>';

        for (const item of items) {
          const id = 'ep_' + (idx++);
          const el = document.createElement('div');
          el.className = 'endpoint';
          const needsAuth = Array.isArray(item.op.security) && item.op.security.length > 0;
          const hasBody = Boolean(item.op.requestBody);
          const params = item.op.parameters || [];

          const sampleBody = getSampleBody(item.path);
          let fieldsHtml = '';
          for (const p of params) {
            fieldsHtml += '<label>' + p.in.toUpperCase() + ': <code>' + p.name + '</code>' + (p.required ? ' *' : '') + '</label>' +
              '<input class="field" data-pin="' + p.in + '" data-pname="' + p.name + '" placeholder="' + (p.description || p.name) + '" />';
          }
          if (hasBody) {
            fieldsHtml += '<label>JSON Request Body</label>' +
              '<textarea class="field" data-role="body">' + JSON.stringify(sampleBody, null, 2) + '</textarea>';
          }

          el.innerHTML =
            '<div class="ep-head" onclick="this.parentElement.classList.toggle(\\'open\\')">' +
              '<span class="method ' + item.method + '">' + item.method + '</span>' +
              '<span class="path">' + item.path + '</span>' +
              (needsAuth ? '<span class="badge">JWT</span>' : '') +
              '<span class="summary">' + (item.op.summary || '') + '</span>' +
            '</div>' +
            '<div class="ep-body" id="' + id + '">' +
              (item.op.description ? '<p style="font-size:13px;color:#94a3b8;margin-top:0;">' + item.op.description + '</p>' : '') +
              fieldsHtml +
              '<div style="margin-top:12px;">' +
                '<button class="btn btn-primary" onclick="execute(\\'' + id + '\\', \\'' + item.method + '\\', \\'' + item.path + '\\')">Execute Request</button>' +
              '</div>' +
              '<pre class="resp" id="' + id + '_resp" style="display:none;"></pre>' +
            '</div>';
          group.appendChild(el);
        }
        app.appendChild(group);
      }
    }

    function getSampleBody(p) {
      if (p === '/api/eval/actors') return { riders: 3, restaurants: 1, customers: 1, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 2 };
      if (p === '/api/auth/register') return { email: 'user@example.com', password: 'password123', name: 'Demo User', role: 'customer' };
      if (p === '/api/auth/login') return { email: 'user@example.com', password: 'password123' };
      if (p === '/api/orders') return { restaurant_id: 'rest_xxx', items: [{ name: 'Masala Dosa', qty: 2, price: 120 }], dropoff: { lat: 12.981, lng: 77.601 } };
      if (p === '/api/orders/{id}/status') return { status: 'READY' };
      if (p === '/api/riders/{id}/location') return { lat: 12.972, lng: 77.595, speed_mps: 6.5 };
      if (p === '/api/support/ask') return { order_id: 'ord_xxx', question: 'Where is my order and why is it late?' };
      if (p === '/api/payments/webhook') return { id: 'evt_demo_1', type: 'payment.succeeded', data: { order_id: 'ord_xxx', amount: 240 } };
      return {};
    }

    async function execute(id, method, pathTpl) {
      const box = document.getElementById(id);
      const out = document.getElementById(id + '_resp');
      let url = pathTpl;
      const query = new URLSearchParams();
      const headers = {};
      const token = document.getElementById('globalToken').value.trim();
      if (token) headers['Authorization'] = 'Bearer ' + token;

      box.querySelectorAll('[data-pin]').forEach(el => {
        const val = el.value.trim();
        if (!val) return;
        const name = el.dataset.pname;
        if (el.dataset.pin === 'path') url = url.replace('{' + name + '}', encodeURIComponent(val));
        else if (el.dataset.pin === 'query') query.set(name, val);
        else if (el.dataset.pin === 'header') headers[name] = val;
      });

      const qs = query.toString();
      if (qs) url += '?' + qs;

      const opts = { method, headers };
      const bodyEl = box.querySelector('[data-role="body"]');
      if (bodyEl && method !== 'GET') {
        headers['Content-Type'] = 'application/json';
        opts.body = bodyEl.value;
      }

      out.style.display = 'block';
      out.textContent = 'Sending ' + method + ' ' + url + '...';
      try {
        const res = await fetch(url, opts);
        const text = await res.text();
        let formatted = text;
        try { formatted = JSON.stringify(JSON.parse(text), null, 2); } catch {}
        out.textContent = 'HTTP ' + res.status + '\\n\\n' + formatted;
      } catch (e) {
        out.textContent = 'Error: ' + e.message;
      }
    }

    async function quickEval() {
      const res = await fetch('/api/eval/actors', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ riders: 2, restaurants: 1, customers: 1, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 2 })
      });
      const data = await res.json();
      if (data.customers && data.customers[0]) {
        document.getElementById('globalToken').value = data.customers[0].token;
      }
      alert('Provisioned! Customer JWT auto-filled.\\nRestaurant: ' + (data.restaurants?.[0]?.id || '-') + '\\nRider: ' + (data.riders?.[0]?.id || '-'));
    }

    loadSpec();
  </script>
</body>
</html>`;
}

module.exports = { renderDocsHtml };
