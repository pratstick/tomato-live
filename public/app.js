const STATUS_FLOW = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED'];

const state = {
  selectedOrderId: null,
  demoToken: null,
  demoOrderIds: new Set(),
  sse: null,
  map: null,
  tileLayer: null,
  layerGroup: null,
  theme: localStorage.getItem('tomato_theme') || 'dark',
};

const SCOOTER_SVG = (color, size = 13) =>
  `<svg class="mini-scooter" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="5.5" cy="17.5" r="2.5"></circle><circle cx="18.5" cy="17.5" r="2.5"></circle><path d="M8 17.5h6l3-6h-5"></path><path d="M13 6h3l2.5 11.5"></path><path d="M5.5 15l2.5-4h4"></path><path d="M12.5 6h2"></path></svg>`;

const OSM_TILE_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';

let toastTimer = null;
function showToast(message, kind = 'info') {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = message;
  el.className = `toast show ${kind === 'error' ? 'toast-error' : kind === 'ok' ? 'toast-ok' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.className = 'toast';
  }, 4200);
}

function applyTheme(theme) {
  state.theme = theme;
  document.documentElement.setAttribute('data-theme', theme);
  localStorage.setItem('tomato_theme', theme);
  const btn = document.getElementById('btn-theme');
  if (btn) btn.textContent = theme === 'dark' ? '☀ Light' : '☾ Dark';
}

function initMap() {
  state.map = L.map('map', { zoomControl: true }).setView([12.9716, 77.5946], 13);
  state.tileLayer = L.tileLayer(OSM_TILE_URL, {
    attribution: '&copy; OpenStreetMap contributors',
    maxZoom: 19,
  }).addTo(state.map);
  applyTheme(state.theme);
  state.layerGroup = L.layerGroup().addTo(state.map);
}

function statusBadgeClass(status) {
  if (status === 'DELIVERED') return 'badge-ok';
  if (status === 'CANCELLED') return 'badge-accent';
  if (status === 'PICKED_UP') return 'badge-sky';
  if (status === 'READY') return 'badge-warn';
  return 'badge-muted';
}

function fmtEta(sec) {
  if (sec == null) return '—';
  if (sec === 0) return 'Done';
  const m = Math.max(1, Math.round(sec / 60));
  return `${m}m ETA`;
}

function updateStepper(status) {
  const idx = STATUS_FLOW.indexOf(status);
  document.querySelectorAll('#stepper .step').forEach((el) => {
    const stepIdx = STATUS_FLOW.indexOf(el.dataset.step);
    el.classList.remove('done', 'current');
    if (status === 'DELIVERED' || (idx >= 0 && stepIdx < idx)) el.classList.add('done');
    else if (stepIdx === idx) el.classList.add('current');
  });
}

function appendLog(tag, message) {
  const log = document.getElementById('event-log');
  if (log.firstElementChild?.classList.contains('muted')) log.innerHTML = '';
  const line = document.createElement('div');
  const time = new Date().toLocaleTimeString();
  line.innerHTML = `<span class="muted">[${time}]</span> <strong style="color:#ff8787">${tag}</strong> ${message}`;
  log.prepend(line);
}

function renderMap(data) {
  if (!state.layerGroup) return;
  state.layerGroup.clearLayers();
  const bounds = [];

  for (const r of data.restaurants || []) {
    const ll = [Number(r.lat), Number(r.lng)];
    bounds.push(ll);
    L.circleMarker(ll, {
      radius: 7,
      color: '#f59e0b',
      fillColor: '#f59e0b',
      fillOpacity: 0.9,
      weight: 2,
    })
      .bindPopup(`<b>Restaurant</b><br/>${r.name}`)
      .addTo(state.layerGroup);
  }

  for (const rider of data.riders || []) {
    const ll = [Number(rider.last_lat), Number(rider.last_lng)];
    bounds.push(ll);
    const statusClass =
      rider.status === 'BUSY' ? 'busy' : rider.status === 'ONLINE' ? 'online' : 'offline';
    const iconColor =
      rider.status === 'BUSY' ? '#38bdf8' : rider.status === 'ONLINE' ? '#10b981' : '#94a3b8';

    const scooterIcon = L.divIcon({
      className: '',
      iconSize: [30, 30],
      iconAnchor: [15, 15],
      html: `
        <div class="rider-scooter-marker ${statusClass}" title="Rider ${rider.id.slice(0, 8)} (${rider.status})">
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="${iconColor}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="5.5" cy="17.5" r="2.5"></circle>
            <circle cx="18.5" cy="17.5" r="2.5"></circle>
            <path d="M8 17.5h6l3-6h-5"></path>
            <path d="M13 6h3l2.5 11.5"></path>
            <path d="M5.5 15l2.5-4h4"></path>
            <path d="M12.5 6h2"></path>
          </svg>
        </div>
      `,
    });

    L.marker(ll, { icon: scooterIcon })
      .bindPopup(`<b>🛵 Rider</b> ${rider.id.slice(0, 8)}<br/>Status: ${rider.status}<br/>Load: ${rider.active_load}/${rider.capacity}`)
      .addTo(state.layerGroup);
  }

  for (const o of data.orders || []) {
    const drop = [Number(o.delivery_lat), Number(o.delivery_lng)];
    L.circleMarker(drop, {
      radius: 4,
      color: '#ff4d4f',
      fillColor: '#ff4d4f',
      fillOpacity: 0.85,
      weight: 1,
    })
      .bindPopup(`<b>Order</b> ${o.id.slice(0, 8)}<br/>${o.status} · ${fmtEta(o.eta_seconds)}`)
      .addTo(state.layerGroup);

    if (o.rider_lat != null && o.rider_lng != null && (o.status === 'READY' || o.status === 'PICKED_UP')) {
      L.polyline(
        [
          [Number(o.rider_lat), Number(o.rider_lng)],
          o.status === 'PICKED_UP' ? drop : [Number(o.pickup_lat), Number(o.pickup_lng)],
        ],
        { color: '#38bdf8', weight: 2, opacity: 0.7, dashArray: '5,6' },
      ).addTo(state.layerGroup);
    }
  }

  if (bounds.length > 0 && !state.hasFitted) {
    state.map.fitBounds(bounds, { padding: [30, 30], maxZoom: 14 });
    state.hasFitted = true;
  }
}

function renderOrders(orders) {
  const list = document.getElementById('orders-list');
  if (!orders || orders.length === 0) {
    list.innerHTML = `<div class="empty-state">No orders yet. Click <b>+ Spawn Demo Flow</b> or call <code>POST /api/orders</code>.</div>`;
    return;
  }
  list.innerHTML = '';
  for (const o of orders) {
    const row = document.createElement('div');
    row.className = `order-row ${o.id === state.selectedOrderId ? 'active' : ''}`;
    const riderNote = o.rider_id
      ? `${SCOOTER_SVG('#38bdf8', 12)} ${o.rider_id.slice(0, 4)}`
      : o.status === 'READY'
        ? 'Finding rider…'
        : '';
    const restaurantLabel = o.restaurant_name || 'Kitchen';
    row.innerHTML = `
      <div class="order-top">
        <span class="mono">#${o.id.slice(0, 8)} <span class="muted" style="font-family:inherit;font-weight:500">· ${restaurantLabel}</span></span>
        <span class="badge ${statusBadgeClass(o.status)}">${o.status}</span>
      </div>
      <div class="order-meta">
        <span>₹${o.total.toFixed(2)} · Pay: ${o.payment_status}${riderNote ? ` · ${riderNote}` : ''}</span>
        <span>${fmtEta(o.eta_seconds)}</span>
      </div>
    `;
    row.onclick = () => selectOrder(o);
    list.appendChild(row);
  }
}

function selectOrder(order) {
  state.selectedOrderId = order.id;
  document.getElementById('selected-order-label').textContent = `#${order.id.slice(0, 8)}`;
  document.getElementById('support-order-id').value = order.id;
  updateStepper(order.status);

  // Clear previous order's log and AI output so stale context never confuses the user
  const log = document.getElementById('event-log');
  if (log) log.innerHTML = '';
  const supportOut = document.getElementById('support-output');
  if (supportOut) {
    supportOut.innerHTML = `<p class="muted">Click <b>Ask</b> to fetch live grounded status for <code>#${order.id.slice(0, 8)}</code>.</p>`;
  }

  if (state.sse) {
    state.sse.close();
    state.sse = null;
  }

  const sseBadge = document.getElementById('sse-badge');
  const canStreamWithDemoToken = state.demoToken && state.demoOrderIds.has(order.id);
  if (!canStreamWithDemoToken) {
    sseBadge.textContent = 'ops view';
    sseBadge.className = 'badge badge-muted';
    appendLog(
      'ORDER',
      `#${order.id.slice(0, 8)} (${order.status}) · Live SSE stream requires that order's owner, rider, or admin JWT.`,
    );
    return;
  }

  const url = `/api/orders/${order.id}/track?token=${encodeURIComponent(state.demoToken)}`;
  const es = new EventSource(url);
  state.sse = es;
  sseBadge.textContent = 'streaming';
  sseBadge.className = 'badge badge-ok';

  es.addEventListener('snapshot', (e) => {
    const d = JSON.parse(e.data);
    updateStepper(d.status);
    appendLog('SNAPSHOT', `status=${d.status}, eta=${fmtEta(d.eta_seconds)}`);
  });
  es.addEventListener('status', (e) => {
    const d = JSON.parse(e.data);
    if (d.status) updateStepper(d.status);
    appendLog('STATUS', JSON.stringify(d));
    fetchOverview();
  });
  es.addEventListener('location', (e) => {
    const d = JSON.parse(e.data);
    appendLog('LOCATION', `lat=${d.lat.toFixed(4)} lng=${d.lng.toFixed(4)} · ${fmtEta(d.eta_seconds)}`);
  });
  es.addEventListener('rider_assigned', (e) => {
    const d = JSON.parse(e.data);
    appendLog('ASSIGNED', `rider=${String(d.rider_id).slice(0, 8)} batched=${d.is_batched}`);
    fetchOverview();
  });
  es.onerror = () => {
    sseBadge.textContent = 'reconnecting';
    sseBadge.className = 'badge badge-warn';
  };
}

async function fetchHealth() {
  const pill = document.getElementById('health-pill');
  try {
    const res = await fetch('/health');
    const data = await res.json();
    pill.className = data.status === 'ok' ? 'pill pill-ok' : 'pill pill-neutral';
    pill.innerHTML = `<span class="pulse"></span> ${data.status === 'ok' ? 'Live · DB + Redis OK' : 'Degraded'}`;
  } catch {
    pill.className = 'pill pill-neutral';
    pill.innerHTML = `<span class="pulse"></span> Offline`;
  }
}

async function fetchOverview() {
  try {
    const res = await fetch('/api/ops/overview');
    if (!res.ok) return;
    const data = await res.json();
    const m = data.metrics;
    document.getElementById('kpi-active').textContent = m.active_orders;
    document.getElementById('kpi-awaiting').textContent = `${m.awaiting_dispatch} awaiting dispatch`;
    document.getElementById('kpi-riders').textContent = `${m.online_riders}/${m.total_riders}`;
    document.getElementById('kpi-latency').textContent = m.avg_dispatch_sec > 0 ? `${m.avg_dispatch_sec.toFixed(1)}s` : '—';
    document.getElementById('kpi-surge').textContent = `${Number(m.peak_surge || 1).toFixed(2)}×`;
    document.getElementById('kpi-double').textContent = m.double_assignments;
    document.getElementById('kpi-capacity').textContent = m.capacity_violations;
    renderOrders(data.orders);
    renderMap(data);
  } catch {
    // ignore transient poll failure
  }
}

async function spawnDemoFlow() {
  const btn = document.getElementById('btn-demo');
  btn.disabled = true;
  btn.textContent = 'Spawning…';
  try {
    const actorsRes = await fetch('/api/eval/actors', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        riders: 4,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
      }),
    });
    if (!actorsRes.ok) throw new Error('Eval hooks disabled or DB unavailable');
    const actors = await actorsRes.json();
    const customer = actors.customers[0];
    const restaurant = actors.restaurants[0];
    state.demoToken = customer.token;

    const orderRes = await fetch('/api/orders', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${customer.token}`,
        'Idempotency-Key': `demo-${Date.now()}`,
      },
      body: JSON.stringify({
        restaurant_id: restaurant.id,
        items: [{ name: 'Margherita Pizza', qty: 1, price: 349 }],
        delivery_lat: 12.9825,
        delivery_lng: 77.6062,
      }),
    });
    const order = await orderRes.json();
    state.demoOrderIds.add(order.id);
    showToast(`Spawned demo order #${order.id.slice(0, 8)} with 4 riders`, 'ok');
    await fetchOverview();
    selectOrder(order);
    appendLog('DEMO', `Created order #${order.id.slice(0, 8)} (₹${order.total}) with 4 online riders`);
  } catch (err) {
    appendLog('ERROR', err.message);
    showToast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = '+ Spawn Demo Flow';
  }
}

async function handleSupportAsk(e) {
  e.preventDefault();
  const orderId = document.getElementById('support-order-id').value.trim();
  const question = document.getElementById('support-question').value.trim();
  const out = document.getElementById('support-output');

  if (!state.demoToken) {
    out.innerHTML = `<p class="muted">Click <b>+ Spawn Demo Flow</b> first (or pass a JWT via API) so AI Support can verify your session.</p>`;
    return;
  }

  out.innerHTML = `<p class="muted">Running database tool calls…</p>`;
  try {
    const res = await fetch('/api/support/ask', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${state.demoToken}`,
      },
      body: JSON.stringify({ order_id: orderId, question }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error?.message || 'Request failed');
    out.innerHTML = `
      <p style="margin-bottom:8px">${data.answer}</p>
      <div style="display:flex;gap:8px;flex-wrap:wrap;font-size:0.72rem">
        <span class="badge badge-sky">Status: ${data.order_status ?? 'N/A'}</span>
        <span class="badge badge-warn">Delay: ${data.delay_classification}</span>
        <span class="badge badge-muted">Provider: ${data.provider}</span>
        <span class="badge badge-ok">Tools: ${data.tool_calls.map((t) => t.name).join(', ')}</span>
      </div>
    `;
  } catch (err) {
    out.innerHTML = `<p style="color:#ff8787">${err.message}</p>`;
  }
}

document.addEventListener('DOMContentLoaded', () => {
  initMap();
  fetchHealth();
  fetchOverview();
  document.getElementById('btn-theme').onclick = () =>
    applyTheme(state.theme === 'dark' ? 'light' : 'dark');
  document.getElementById('btn-refresh').onclick = fetchOverview;
  document.getElementById('btn-demo').onclick = spawnDemoFlow;
  document.getElementById('support-form').onsubmit = handleSupportAsk;
  setInterval(fetchHealth, 15_000);
  setInterval(fetchOverview, 5_000);
});
