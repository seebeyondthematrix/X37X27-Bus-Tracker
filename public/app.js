'use strict';

const ROW_H      = 56;    // must match --row-h
const REFRESH_MS = 15000;
const SOON_MINS  = 10;    // minutes threshold for "leave now"
const ROUTE_KEY  = 'bus-tracker-route';

let currentRoute = (localStorage.getItem(ROUTE_KEY) || 'X37').toUpperCase();
if (currentRoute !== 'X27' && currentRoute !== 'X37') currentRoute = 'X37';

// Default direction follows the commute clock: Manhattan-bound in the
// morning (before 3 PM), Bay Ridge-bound after. This is a *default*, not a
// saved preference — it isn't persisted, so picking a direction only holds
// for this visit, and a fresh load always recomputes from the clock.
function timeBasedDirMode() {
  return new Date().getHours() < 15 ? 'manhattan' : 'bayridge';
}
let currentDirMode = timeBasedDirMode();

// Top-down SVG bus, front (windshield) at BOTTOM (bus travels downward on
// screen). Colored per route and labeled with its route number, large and
// bold, so two routes' buses are never mistaken for each other even on a
// small phone screen.
function busSvg(color, routeDigits) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 22 37" width="24" height="40">
    <!-- body -->
    <rect x="1" y="1" width="20" height="35" rx="3.5" fill="${color}"/>
    <!-- rear window (top) -->
    <rect x="3.5" y="2.5" width="15" height="5.5" rx="1.5" fill="#5a9ce0" opacity=".85"/>
    <!-- left side window -->
    <rect x="1.5" y="10.5" width="4" height="5" rx="1" fill="#5a9ce0" opacity=".7"/>
    <!-- route number, large and bold — the main way to tell routes apart -->
    <rect x="2" y="16.5" width="18" height="12" rx="2.5" fill="rgba(0,0,0,.18)"/>
    <text x="11" y="25.5" text-anchor="middle" font-size="11" font-weight="800"
      font-family="-apple-system,Helvetica,Arial,sans-serif" fill="#fff">${esc(routeDigits)}</text>
    <!-- right side window -->
    <rect x="16.5" y="10.5" width="4" height="5" rx="1" fill="#5a9ce0" opacity=".7"/>
    <!-- front windshield (bottom) -->
    <rect x="3.5" y="30" width="15" height="6" rx="1.8" fill="#5a9ce0" opacity=".9"/>
    <!-- headlights -->
    <rect x="3.5" y="34.5" width="4" height="1.4" rx=".5" fill="#fff" opacity=".7"/>
    <rect x="14.5" y="34.5" width="4" height="1.4" rx=".5" fill="#fff" opacity=".7"/>
  </svg>`;
}

// ---- DOM refs ----
const els = {
  line:            document.getElementById('line'),
  direction:       document.getElementById('direction-label'),
  statusDot:       document.getElementById('status-dot'),
  statusText:      document.getElementById('status-text'),
  updated:         document.getElementById('updated'),
  error:           document.getElementById('error'),
  banner:          document.getElementById('leave-banner'),
  bannerText:      document.getElementById('leave-banner-text'),
  arrivals:        document.getElementById('arrivals-body'),
  arrivalsHeader:  document.getElementById('arrivals-header'),
  etaBody:         document.getElementById('eta-body'),
  etaHeader:       document.getElementById('eta-header'),
  alertsBody:      document.getElementById('alerts-body'),
  routeBadge:      document.getElementById('route-badge'),
  routeSwitch:     document.getElementById('route-switch'),
  dirSwitch:       document.getElementById('dir-switch'),
  quickLink:       document.getElementById('quick-link'),
};

function setStatus(state, text) {
  els.statusDot.className = 'status-dot' + (state ? ' ' + state : '');
  els.statusText.textContent = text;
}
function showError(msg) { els.error.textContent = msg; els.error.classList.remove('hidden'); }
function clearError()   { els.error.classList.add('hidden'); }

function stopCenterY(i) { return i * ROW_H + ROW_H / 2; }

function busY(v) {
  const i = v.approachingIndex;
  if (i == null) return null;
  if (i === 0)   return stopCenterY(0);
  const frac = v.segmentFraction ?? 0;
  return stopCenterY(i - 1) + (stopCenterY(i) - stopCenterY(i - 1)) * frac;
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])
  );
}

function fmtMins(m) {
  if (m == null) return null;
  if (m <= 0)    return { text: 'Arriving', cls: 'arrvg' };
  if (m <= SOON_MINS) return { text: `${m} min`, cls: 'soon' };
  return { text: `${m} min`, cls: '' };
}

const LOAD_LABELS = {
  manySeatsAvailable:     'Many seats',
  seatsAvailable:         'Seats open',
  fewSeatsAvailable:      'Few seats',
  standingRoomOnly:       'Standing room',
  crushedStandingRoomOnly:'Very crowded',
  full:                   'Full',
};
function paxLabel(v) {
  if (v.passengerCount != null) {
    const count = v.passengerCount;
    const cap   = v.passengerCapacity;
    return cap ? `${count} / ${cap}` : `${count} riders`;
  }
  if (v.loadFactor) return LOAD_LABELS[v.loadFactor] || v.loadFactor;
  return null;
}

// ---- Route switch ----
function applyRouteSwitchUI() {
  els.routeSwitch.querySelectorAll('.route-btn').forEach((btn) => {
    const active = btn.dataset.route === currentRoute;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
}
els.routeSwitch.addEventListener('click', (e) => {
  const btn = e.target.closest('.route-btn');
  if (!btn || btn.dataset.route === currentRoute) return;
  currentRoute = btn.dataset.route;
  localStorage.setItem(ROUTE_KEY, currentRoute);
  applyRouteSwitchUI();
  setStatus('', 'Connecting…');
  els.line.innerHTML = '';
  tick();
});
applyRouteSwitchUI();

// ---- Direction switch (Manhattan bound / Bay Ridge bound — works for both routes) ----
function applyDirSwitchUI(mode) {
  els.dirSwitch.querySelectorAll('.route-btn').forEach((btn) => {
    const active = btn.dataset.dir === mode;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
}
els.dirSwitch.addEventListener('click', (e) => {
  const btn = e.target.closest('.route-btn');
  if (!btn) return;
  // Not persisted on purpose — this overrides the clock-based default only
  // for the current visit; reloading goes back to the time-based default.
  currentDirMode = btn.dataset.dir;
  applyDirSwitchUI(currentDirMode);
  setStatus('', 'Connecting…');
  els.line.innerHTML = '';
  tick();
});

// ---- Destination ETA box ----
function renderDestEta(vehicles, etaDestStopName) {
  const relevant = vehicles
    .filter((v) => v.etaDest != null && v.etaDest >= -5)
    .sort((a, b) => a.etaDest - b.etaDest)
    .slice(0, 3);

  if (!relevant.length) {
    els.etaBody.innerHTML =
      `<div class="no-eta">No buses en route right now.</div>` +
      `<div class="eta-dest">${esc(etaDestStopName || '')}</div>`;
    return;
  }

  els.etaBody.innerHTML =
    relevant.map((v) => {
      const mins = Math.max(0, v.etaDest);
      const minsLabel = mins === 0 ? 'now' : `${mins} min`;
      const busLoc = v.atStop
        ? `at ${esc(v.nextStopName)}`
        : v.nextStopName ? `→ ${esc(v.nextStopName)}` : '';
      return `<div class="eta-row">
        <div class="eta-mins">${minsLabel}</div>
        <div class="eta-label">${busLoc}</div>
      </div>`;
    }).join('') +
    `<div class="eta-dest">${esc(etaDestStopName || '')}</div>`;
}

// ---- Arrivals box ----
function renderArrivals(arrivals, primaryStopLabel) {
  if (!arrivals || arrivals.length === 0) {
    els.arrivals.innerHTML =
      '<div class="no-arrivals">No upcoming buses found.<br>Check back during service hours.</div>';
    return;
  }
  els.arrivals.innerHTML = arrivals.slice(0, 4).map((a) => {
    const fmt = fmtMins(a.etaMinutes);
    const minsHtml = fmt
      ? `<div class="arrival-mins ${fmt.cls}">${esc(fmt.text)}</div>`
      : `<div class="arrival-mins">&mdash;</div>`;
    const sub = a.presentableDistance
      ? esc(a.presentableDistance)
      : a.expectedArrival
        ? new Date(a.expectedArrival).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
        : '';
    return `<div class="arrival-row">
      ${minsHtml}
      <div class="arrival-label">to ${esc(primaryStopLabel || 'stop')}<br>${sub}</div>
    </div>`;
  }).join('');
}

// ---- Service alerts box ----
function renderAlerts(alerts) {
  if (!alerts || alerts.length === 0) {
    els.alertsBody.innerHTML = '<div class="no-alerts">No active service alerts.</div>';
    return;
  }
  els.alertsBody.innerHTML = alerts.map((a) => `
    <div class="alert-item">
      <div class="alert-summary">${esc(a.summary)}</div>
    </div>
  `).join('');
}

// ---- Main route render ----
function render(data) {
  els.direction.textContent = data.direction.label;
  els.routeBadge.textContent = data.route;
  applyDirSwitchUI(data.direction.mode);
  document.body.dataset.route = data.route; // tints the whole page per route
  clearError();

  const arrivalsLabel = (data.arrivalsBoxLabel || 'ARRIVALS');
  els.arrivalsHeader.textContent = arrivalsLabel;
  els.etaHeader.textContent = data.etaBoxLabel || 'ETA';
  renderArrivals(data.arrivals, arrivalsLabel.replace(/ ARRIVALS$/i, ''));
  renderDestEta(data.vehicles, data.etaDestStopName);
  renderAlerts(data.alerts);

  // Route color ties the badge, the active toggle, and the bus icons
  // together so which route (and which bus belongs to it) is unambiguous.
  const thisRoute = (data.routes || []).find((r) => r.id === data.route);
  const routeColor = thisRoute?.color || '#1450c8';
  const routeDigits = data.route.replace(/^X/i, '');
  els.routeBadge.style.background = routeColor;
  (data.routes || []).forEach((r) => {
    const btn = els.routeSwitch.querySelector(`[data-route="${r.id}"]`);
    if (btn) btn.style.setProperty('--btn-color', r.color);
  });
  if (thisRoute) {
    els.quickLink.href = `https://bustime.mta.info/m/?q=${encodeURIComponent(thisRoute.busTimeQuery)}`;
    els.quickLink.textContent = `${thisRoute.label} on MTA Bus Time`;
  }

  const { myStopId, altStopId, alertStopId } = data;
  const myStopTag = data.myStopTag || 'MY STOP';
  const stopIndexById = {};
  data.stops.forEach((s, i) => (stopIndexById[s.id] = i));
  const alertIdx  = alertStopId ? (stopIndexById[alertStopId] ?? -1) : -1;
  const myIdx     = myStopId    ? (stopIndexById[myStopId]    ?? -1) : -1;
  const altIdx    = altStopId   ? (stopIndexById[altStopId]   ?? -1) : -1;

  let furthestPassed = -1;
  const busAtIndex   = new Set();
  for (const v of data.vehicles) {
    if (v.approachingIndex == null) continue;
    if (v.atStop) busAtIndex.add(v.approachingIndex);
    furthestPassed = Math.max(furthestPassed, v.approachingIndex - 1);
  }

  // Leave-now banner (only meaningful on routes with a fixed myStopId, e.g. X27)
  const alertTriggered = data.vehicles.some((v) =>
    v.approachingIndex != null && alertIdx >= 0 &&
    v.approachingIndex >= alertIdx && v.approachingIndex <= myIdx
  );
  const nearestEtaMy = data.vehicles
    .map((v) => v.etaMyStop).filter((m) => m != null && m >= 0)
    .sort((a, b) => a - b)[0] ?? null;
  const showBanner = alertTriggered || (nearestEtaMy != null && nearestEtaMy <= SOON_MINS);

  if (showBanner) {
    els.banner.classList.remove('hidden');
    els.bannerText.textContent = nearestEtaMy != null && nearestEtaMy <= SOON_MINS
      ? `Bus arriving in ${Math.max(0, nearestEtaMy)} min — head to the stop!`
      : 'Bus approaching — time to leave!';
  } else {
    els.banner.classList.add('hidden');
  }

  // Build stop list
  els.line.innerHTML = '';
  if (!data.stops.length) {
    els.line.innerHTML = '<div class="empty">No stops found for this direction.</div>';
    return;
  }

  // Hot-zone overlay: dotted box spanning alert stop → alt stop (X27)
  if (alertIdx >= 0 && altIdx >= alertIdx) {
    const zone = document.createElement('div');
    zone.className = 'hot-zone';
    zone.style.top    = `${alertIdx * ROW_H}px`;
    zone.style.height = `${(altIdx - alertIdx + 1) * ROW_H}px`;
    els.line.appendChild(zone);
  }

  data.stops.forEach((stop, i) => {
    const row = document.createElement('div');
    row.className = 'stop';
    if (i <= furthestPassed)         row.classList.add('passed');
    if (stop.id === myStopId)        row.classList.add('my-stop');
    if (stop.id === altStopId)       row.classList.add('alt-stop');
    if (stop.id === alertStopId)     row.classList.add('alert-stop');
    if (busAtIndex.has(i))           row.classList.add('bus-here');

    const dot  = document.createElement('div');
    dot.className = 'dot';

    const info = document.createElement('div');
    info.className = 'stop-info';

    const nameRow  = document.createElement('div');
    nameRow.className = 'stop-name';
    nameRow.textContent = stop.name;
    if (stop.id === myStopId) {
      const tag = document.createElement('span');
      tag.className = 'stop-tag tag-my-stop';
      tag.textContent = myStopTag;
      nameRow.appendChild(tag);
    } else if (stop.id === altStopId) {
      const tag = document.createElement('span');
      tag.className = 'stop-tag tag-alt-stop';
      tag.textContent = 'ALT STOP';
      nameRow.appendChild(tag);
    } else if (stop.id === alertStopId) {
      const tag = document.createElement('span');
      tag.className = 'stop-tag tag-alert-stop';
      tag.textContent = 'HEAD OUT';
      nameRow.appendChild(tag);
    }

    const sub = document.createElement('div');
    sub.className = 'stop-sub';
    const nearby = data.vehicles.find((v) => v.approachingIndex === i);
    if (nearby) {
      const status = nearby.atStop
        ? 'Bus stopped here'
        : nearby.presentableDistance
          ? `Bus ${nearby.presentableDistance}`
          : 'Bus approaching';
      const pax = paxLabel(nearby);
      sub.textContent = pax ? `${status} · ${pax}` : status;
    }

    info.appendChild(nameRow);
    info.appendChild(sub);
    row.appendChild(dot);
    row.appendChild(info);
    els.line.appendChild(row);
  });

  // Place bus icons on the road
  // The bus icon sits right on the road itself (narrow), so nothing here
  // extends sideways into the stop-label column — passenger/capacity info
  // is shown as text in the relevant stop's own sub-line instead (see
  // above), never as a floating element that could cover a label.
  data.vehicles.forEach((v) => {
    const y = busY(v);
    if (y == null) return;

    const bus = document.createElement('div');
    bus.className = 'bus';
    bus.style.top = `${y}px`;
    bus.innerHTML = busSvg(routeColor, routeDigits);
    els.line.appendChild(bus);
  });

  const tracked = data.vehicles.filter((v) => v.approachingIndex != null).length;
  setStatus('live', `${tracked} bus${tracked !== 1 ? 'es' : ''} tracked`);
  els.updated.textContent = new Date(data.updatedAt).toLocaleTimeString();
}

// ---- Polling ----
async function tick() {
  try {
    const dirParam = currentDirMode ? `&dir=${encodeURIComponent(currentDirMode)}` : '';
    const res  = await fetch(`/api/data?route=${encodeURIComponent(currentRoute)}${dirParam}`);
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || `HTTP ${res.status}`);
    render(data);
  } catch (e) {
    setStatus('error', 'Error');
    showError(e.message);
  }
}

tick();
setInterval(tick, REFRESH_MS);
