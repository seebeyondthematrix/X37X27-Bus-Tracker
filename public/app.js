'use strict';

const ROW_H      = 56;    // must match --row-h
const REFRESH_MS = 15000;
const SOON_MINS  = 10;    // minutes threshold for "leave now"
const ROUTE_KEY  = 'bus-tracker-route';
const DIR_KEY    = 'bus-tracker-dir';

let currentRoute = (localStorage.getItem(ROUTE_KEY) || 'X27').toUpperCase();
if (currentRoute !== 'X27' && currentRoute !== 'X37') currentRoute = 'X27';

// null = "use this route's own default direction"; once the user picks a
// direction explicitly, it applies across both routes until changed again.
let currentDirMode = localStorage.getItem(DIR_KEY) || null;
if (currentDirMode !== 'manhattan' && currentDirMode !== 'bayridge') currentDirMode = null;

// Top-down SVG bus, front (windshield) at BOTTOM (bus travels downward on screen).
function busSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 17 29" width="17" height="29">
    <!-- body -->
    <rect x="1" y="1" width="15" height="27" rx="3" fill="#1450c8"/>
    <!-- rear window (top) -->
    <rect x="3" y="2.5" width="11" height="4.5" rx="1.2" fill="#5a9ce0" opacity=".85"/>
    <!-- left side windows -->
    <rect x="1.2" y="8.5"  width="3" height="3.4" rx=".8" fill="#5a9ce0" opacity=".75"/>
    <rect x="1.2" y="13.3" width="3" height="3.4" rx=".8" fill="#5a9ce0" opacity=".75"/>
    <rect x="1.2" y="18.1" width="3" height="3.4" rx=".8" fill="#5a9ce0" opacity=".75"/>
    <!-- right side windows -->
    <rect x="12.8" y="8.5"  width="3" height="3.4" rx=".8" fill="#5a9ce0" opacity=".75"/>
    <rect x="12.8" y="13.3" width="3" height="3.4" rx=".8" fill="#5a9ce0" opacity=".75"/>
    <rect x="12.8" y="18.1" width="3" height="3.4" rx=".8" fill="#5a9ce0" opacity=".75"/>
    <!-- front windshield (bottom) -->
    <rect x="3" y="22.5" width="11" height="5.3" rx="1.5" fill="#5a9ce0" opacity=".9"/>
    <!-- headlights -->
    <rect x="3"   y="26.8" width="3" height="1.2" rx=".4" fill="#fff" opacity=".7"/>
    <rect x="11"  y="26.8" width="3" height="1.2" rx=".4" fill="#fff" opacity=".7"/>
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
  currentDirMode = btn.dataset.dir;
  localStorage.setItem(DIR_KEY, currentDirMode);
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

// ---- Main route render ----
function render(data) {
  els.direction.textContent = data.direction.label;
  els.routeBadge.textContent = data.route;
  applyDirSwitchUI(data.direction.mode);
  clearError();

  const arrivalsLabel = (data.arrivalsBoxLabel || 'ARRIVALS');
  els.arrivalsHeader.textContent = arrivalsLabel;
  els.etaHeader.textContent = data.etaBoxLabel || 'ETA';
  renderArrivals(data.arrivals, arrivalsLabel.replace(/ ARRIVALS$/i, ''));
  renderDestEta(data.vehicles, data.etaDestStopName);

  const thisRoute = (data.routes || []).find((r) => r.id === data.route);
  if (thisRoute) {
    els.quickLink.href = `https://bustime.mta.info/m/?q=${encodeURIComponent(thisRoute.busTimeQuery)}`;
    els.quickLink.textContent = `${thisRoute.label} on MTA Bus Time`;
  }

  const { myStopId, altStopId, alertStopId } = data;
  const boardingZoneIds = new Set(data.boardingZoneIds || []);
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

  // Boarding-zone overlay: stretch of stops where you can catch the bus (X37)
  if (boardingZoneIds.size) {
    const idxs = [...boardingZoneIds].map((id) => stopIndexById[id]).filter((i) => i != null).sort((a, b) => a - b);
    if (idxs.length) {
      const zone = document.createElement('div');
      zone.className = 'boarding-zone';
      zone.style.top    = `${idxs[0] * ROW_H}px`;
      zone.style.height = `${(idxs[idxs.length - 1] - idxs[0] + 1) * ROW_H}px`;
      els.line.appendChild(zone);

      const tag = document.createElement('div');
      tag.className = 'boarding-zone-label';
      tag.style.top = `${idxs[0] * ROW_H}px`;
      tag.textContent = 'BOARD HERE';
      els.line.appendChild(tag);
    }
  }

  let prevBorough = null;
  data.stops.forEach((stop, i) => {
    // Borough divider between Brooklyn <-> Manhattan stops
    if (stop.borough && stop.borough !== prevBorough) {
      const divider = document.createElement('div');
      divider.className = 'borough-divider';
      divider.style.top = `${i * ROW_H}px`;
      divider.innerHTML = `<span>${esc(stop.borough.toUpperCase())}</span>`;
      els.line.appendChild(divider);
      prevBorough = stop.borough;
    }

    const row = document.createElement('div');
    row.className = 'stop';
    if (i <= furthestPassed)         row.classList.add('passed');
    if (stop.id === myStopId)        row.classList.add('my-stop');
    if (stop.id === altStopId)       row.classList.add('alt-stop');
    if (stop.id === alertStopId)     row.classList.add('alert-stop');
    if (boardingZoneIds.has(stop.id))row.classList.add('boarding-stop');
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
      tag.textContent = 'MY STOP';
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
      sub.textContent = nearby.atStop
        ? 'Bus stopped here'
        : nearby.presentableDistance
          ? `Bus ${nearby.presentableDistance}`
          : 'Bus approaching';
    }

    info.appendChild(nameRow);
    info.appendChild(sub);
    row.appendChild(dot);
    row.appendChild(info);
    els.line.appendChild(row);
  });

  // Place bus icons on the road
  data.vehicles.forEach((v) => {
    const y = busY(v);
    if (y == null) return;

    const bus = document.createElement('div');
    bus.className = 'bus';
    bus.style.top = `${y}px`;

    // SVG icon
    const iconWrap = document.createElement('div');
    iconWrap.innerHTML = busSvg();

    // Passenger bubble
    const bubble = document.createElement('div');
    bubble.className = 'bus-bubble';

    const label = paxLabel(v);
    if (label) {
      const paxEl = document.createElement('div');
      paxEl.className = 'bus-pax';
      paxEl.textContent = label;
      bubble.appendChild(paxEl);
      if (v.passengerCount != null && v.passengerCapacity) {
        const barWrap = document.createElement('div');
        barWrap.className = 'pax-bar-wrap';
        const bar = document.createElement('div');
        bar.className = 'pax-bar';
        bar.style.width = `${Math.min(100, Math.round(v.passengerCount / v.passengerCapacity * 100))}%`;
        barWrap.appendChild(bar);
        bubble.appendChild(barWrap);
      }
    }

    bus.appendChild(iconWrap);
    bus.appendChild(bubble);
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
