'use strict';

// =============================================================================
// Static/GitHub-Pages build.
//
// This page has no server, so it can't keep the MTA API key private the way
// the local Node version (server.js + public/) does — it's embedded below
// and visible to anyone who views this file. It's a free MTA Bus Time
// developer key with no billing risk; worst case someone else uses up your
// request quota or MTA asks you to regenerate it. That trade-off was a
// deliberate choice to get a shareable https:// link with zero hosting setup.
//
// A second trade-off: MTA's "stops-for-route" endpoint (stop names/order)
// doesn't send CORS headers, so a browser can't call it directly the way it
// can call the live vehicle/arrivals/alerts endpoints (which do support
// CORS). Stop topology is baked into ./data/stops.json instead — it's static
// snapshot, not live, so if MTA ever renames/adds/removes a stop on these
// routes this file would need regenerating. Bus positions, arrivals, ETAs
// and service alerts are all still fully live.
// =============================================================================
const MTA_API_KEY = 'eea08382-e12a-4089-b6e5-1d6f2e2b401d';

const ROW_H      = 56;    // must match --row-h
const REFRESH_MS = 15000;
const SOON_MINS  = 10;    // minutes threshold for "leave now"
const ROUTE_KEY  = 'bus-tracker-route';

// ---------------------------------------------------------------------------
// Route configuration — same as server.js's ROUTES.
// ---------------------------------------------------------------------------
const ROUTES = {
  X27: {
    id:           'MTA NYCT_X27',
    label:        'X27',
    color:        '#1450c8',
    busTimeQuery: 'X27',
    brooklynView: {
      myStopId:        'MTA_307961',
      altStopId:       'MTA_300073',
      alertStopId:     'MTA_307958',
      myStopTag:       'MY STOP',
      arrivalsStopId:  'MTA_307961',
      arrivalsLabel:   '72 ST',
      etaLabel:        'TO LOWER MANHATTAN',
      etaDestStopId:   'MTA_400071',
      etaDestStopName: 'Church St / Liberty St',
    },
    manhattanView: {
      myStopId:        null,
      altStopId:       null,
      alertStopId:     null,
      myStopTag:       'MY STOP',
      arrivalsStopId:  null,
      arrivalsLabel:   null,
      etaLabel:        'TO BAY RIDGE',
      etaDestStopId:   'MTA_308089',
      etaDestStopName: 'Shore Rd / 72 St',
    },
  },
  X37: {
    id:           'MTA NYCT_X37',
    label:        'X37',
    color:        '#1f9d5c',
    busTimeQuery: 'X37',
    brooklynView: {
      myStopId:        'MTA_307961',
      altStopId:       'MTA_300073',
      alertStopId:     'MTA_307958',
      myStopTag:       'MY STOP',
      arrivalsStopId:  'MTA_307961',
      arrivalsLabel:   '72 ST',
      etaLabel:        'TO MANHATTAN',
      etaDestStopId:   'MTA_404833',
      etaDestStopName: 'E 23 St / Park Av South',
    },
    manhattanView: {
      myStopId:        'MTA_402132',
      altStopId:       null,
      alertStopId:     null,
      myStopTag:       'BOARD HERE',
      arrivalsStopId:  'MTA_402132',
      arrivalsLabel:   'E 23 ST/PARK AV S',
      etaLabel:        'TO BAY RIDGE',
      etaDestStopId:   'MTA_308089',
      etaDestStopName: 'Shore Rd / 72 St',
    },
  },
};

const MANHATTAN_LAT_CUTOFF = 40.68;
function boroughOf(stop) { return stop.lat > MANHATTAN_LAT_CUTOFF ? 'Manhattan' : 'Brooklyn'; }

const SENATOR_ST_ID = 'MTA_307078';

function classifyDirection(label) {
  return /BAY RIDGE/i.test(label || '') ? 'bayridge' : 'manhattan';
}

function haversine(a, b) {
  const R   = 6371000;
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function minsUntil(iso) {
  if (!iso) return null;
  return Math.round((new Date(iso) - Date.now()) / 60000);
}

async function getJSON(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Upstream ${res.status}`);
  return res.json();
}

// ---------------------------------------------------------------------------
// Stop topology — baked snapshot (see header comment), not live.
// ---------------------------------------------------------------------------
let stopsSnapshotPromise = null;
function loadStopsSnapshot() {
  if (!stopsSnapshotPromise) stopsSnapshotPromise = getJSON('./data/stops.json');
  return stopsSnapshotPromise;
}
async function fetchStopGroups(route, routeKey) {
  const snapshot = await loadStopsSnapshot();
  const groups = snapshot[routeKey] || [];
  const stopsById = {};
  for (const g of groups) for (const s of g.stops) stopsById[s.id] = s;
  return { groups, stopsById };
}

function stripHtml(html) {
  return String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractAlerts(json, routeId) {
  const deliveries = json.Siri?.ServiceDelivery?.SituationExchangeDelivery || [];
  const seen = new Map();
  for (const delivery of deliveries) {
    for (const el of (delivery.Situations?.PtSituationElement || [])) {
      const affected = el.Affects?.VehicleJourneys?.AffectedVehicleJourney || [];
      if (!affected.some((a) => a.LineRef === routeId)) continue;
      const id = el.SituationNumber || el.Summary?.[0];
      if (!id || seen.has(id)) continue;
      seen.set(id, {
        id,
        summary:     el.Summary?.[0] || stripHtml(el.Description?.[0]).slice(0, 140),
        description: stripHtml(el.Description?.[0]),
      });
    }
  }
  return [...seen.values()];
}

async function fetchVehicles(route, directionId, view) {
  // vehicle-monitoring.json (no "-v2") 302-redirects here, and that redirect
  // response carries no CORS headers, which makes a browser fetch() fail
  // outright even though this target itself returns proper CORS headers.
  // Calling the v2 URL directly skips the bad redirect hop. Also: this "-v2"
  // endpoint already implies version 2 by its path, and sending a redundant
  // `version=2` query param on it makes MTA's backend return a bogus 404
  // HTML wiki page with an HTTP 200 status instead of real JSON (confirmed
  // deterministically — only `version` tripped it, not param order).
  const url =
    `https://bustime.mta.info/api/siri/vehicle-monitoring-v2.json` +
    `?LineRef=${encodeURIComponent(route.id)}` +
    `&key=${encodeURIComponent(MTA_API_KEY)}` +
    `&DirectionRef=${encodeURIComponent(directionId)}` +
    `&VehicleMonitoringDetailLevel=calls`;
  const json = await getJSON(url);
  const activities = json.Siri?.ServiceDelivery?.VehicleMonitoringDelivery?.[0]?.VehicleActivity || [];
  const alerts = extractAlerts(json, route.id);

  const vehicles = activities.map((a) => {
    const j    = a.MonitoredVehicleJourney || {};
    const call = j.MonitoredCall || {};
    const dist = call.Extensions?.Distances   || {};
    const caps = call.Extensions?.Capacities  || {};
    const loc  = j.VehicleLocation || {};

    let etaMyStop = null, etaAlertStop = null, etaDest = null;
    for (const c of (j.OnwardCalls?.OnwardCall || [])) {
      if (c.StopPointRef === view.myStopId      && etaMyStop    == null) etaMyStop    = minsUntil(c.ExpectedArrivalTime);
      if (c.StopPointRef === view.alertStopId   && etaAlertStop == null) etaAlertStop = minsUntil(c.ExpectedArrivalTime);
      if (c.StopPointRef === view.etaDestStopId && etaDest      == null) etaDest      = minsUntil(c.ExpectedArrivalTime);
    }
    if (call.StopPointRef === view.myStopId      && etaMyStop    == null) etaMyStop    = minsUntil(call.ExpectedArrivalTime);
    if (call.StopPointRef === view.alertStopId   && etaAlertStop == null) etaAlertStop = minsUntil(call.ExpectedArrivalTime);
    if (call.StopPointRef === view.etaDestStopId && etaDest      == null) etaDest      = minsUntil(call.ExpectedArrivalTime);

    return {
      vehicleRef:          j.VehicleRef || '',
      nextStopId:          call.StopPointRef || null,
      nextStopName:        Array.isArray(call.StopPointName) ? call.StopPointName[0] : (call.StopPointName || ''),
      presentableDistance: dist.PresentableDistance || '',
      distanceFromCall:    typeof dist.DistanceFromCall === 'number' ? dist.DistanceFromCall : null,
      lat:                 typeof loc.Latitude  === 'number' ? loc.Latitude  : null,
      lon:                 typeof loc.Longitude === 'number' ? loc.Longitude : null,
      expectedArrival:     call.ExpectedArrivalTime || null,
      etaMyStop,
      etaAlertStop,
      etaDest,
      passengerCount:    typeof caps.EstimatedPassengerCount    === 'number' ? caps.EstimatedPassengerCount    : null,
      passengerCapacity: typeof caps.EstimatedPassengerCapacity === 'number' ? caps.EstimatedPassengerCapacity : null,
      loadFactor:        caps.EstimatedPassengerLoadFactor || j.Occupancy || null,
    };
  });

  return { vehicles, alerts };
}

async function fetchArrivals(route, stopCode) {
  if (!stopCode) return [];
  const url =
    `https://bustime.mta.info/api/siri/stop-monitoring.json` +
    `?key=${encodeURIComponent(MTA_API_KEY)}&version=2` +
    `&MonitoringRef=${encodeURIComponent(stopCode)}` +
    `&LineRef=${encodeURIComponent(route.id)}` +
    `&MaximumStopVisits=5`;
  const json = await getJSON(url);
  const visits = json.Siri?.ServiceDelivery?.StopMonitoringDelivery?.[0]?.MonitoredStopVisit || [];
  return visits.map((v) => {
    const call = v.MonitoredVehicleJourney?.MonitoredCall || {};
    const dist = call.Extensions?.Distances || {};
    const eta  = call.ExpectedArrivalTime || call.AimedArrivalTime || null;
    return {
      expectedArrival:     eta,
      etaMinutes:          minsUntil(eta),
      presentableDistance: dist.PresentableDistance || '',
    };
  }).filter((v) => v.expectedArrival != null);
}

function chooseGroup(groups, requestedDir) {
  if (requestedDir === 'manhattan' || requestedDir === 'bayridge') {
    const match = groups.find((g) => classifyDirection(g.label) === requestedDir);
    if (match) return match;
  } else if (requestedDir) {
    const match = groups.find((g) => g.id === requestedDir);
    if (match) return match;
  }
  return groups.find((g) => classifyDirection(g.label) === 'manhattan') || groups[0];
}

function placeVehicles(vehicles, stops) {
  const indexById = {};
  stops.forEach((s, i) => (indexById[s.id] = i));

  return vehicles.map((v) => {
    const targetIndex = v.nextStopId != null ? indexById[v.nextStopId] : undefined;
    let segmentFraction = 0, atStop = false;

    if (typeof targetIndex === 'number') {
      if ((v.presentableDistance || '').toLowerCase().includes('at stop')) {
        atStop = true; segmentFraction = 1;
      } else if (targetIndex > 0) {
        const prev = stops[targetIndex - 1];
        const curr = stops[targetIndex];
        const segLen = haversine(prev, curr);
        if (v.distanceFromCall != null && segLen > 0) {
          segmentFraction = Math.min(1, Math.max(0, (segLen - v.distanceFromCall) / segLen));
        } else if (v.lat != null && v.lon != null && segLen > 0) {
          const dToCurr = haversine({ lat: v.lat, lon: v.lon }, curr);
          segmentFraction = Math.min(1, Math.max(0, (segLen - dToCurr) / segLen));
        }
      }
    }

    return Object.assign({}, v, {
      approachingIndex: typeof targetIndex === 'number' ? targetIndex : null,
      segmentFraction,
      atStop,
    });
  });
}

// Equivalent of server.js's handleData, but assembled client-side.
async function assembleData(routeKey, reqDir) {
  const route = ROUTES[routeKey] || ROUTES.X37;
  const { groups, stopsById } = await fetchStopGroups(route, routeKey);
  if (!groups.length) throw new Error(`No stops found for ${route.label}.`);
  const group = chooseGroup(groups, reqDir);
  const mode  = classifyDirection(group.label);

  const view = mode === 'manhattan' ? route.brooklynView : route.manhattanView;
  let displayedStops;
  if (mode === 'manhattan') {
    const cut = group.stops.findIndex((s) => s.id === SENATOR_ST_ID);
    displayedStops = cut >= 0 ? group.stops.slice(0, cut + 1) : group.stops.filter((s) => boroughOf(s) === 'Brooklyn');
  } else {
    displayedStops = group.stops.filter((s) => boroughOf(s) === 'Manhattan');
  }

  const primaryStop = view.arrivalsStopId ? stopsById[view.arrivalsStopId] : displayedStops[0];

  const [{ vehicles, alerts }, arrivals] = await Promise.all([
    fetchVehicles(route, group.id, view),
    fetchArrivals(route, primaryStop?.code).catch(() => []),
  ]);
  const placed = placeVehicles(vehicles, displayedStops);

  return {
    route:       route.label,
    updatedAt:   new Date().toISOString(),
    direction:   { id: group.id, label: group.label, mode },
    directions:  groups.map((g) => ({ id: g.id, label: g.label, mode: classifyDirection(g.label) })),
    stops:       displayedStops.map((s) => ({ id: s.id, name: s.name })),
    vehicles:    placed,
    arrivals,
    alerts,
    myStopId:         view.myStopId,
    altStopId:        view.altStopId,
    alertStopId:      view.alertStopId,
    myStopTag:        view.myStopTag,
    arrivalsBoxLabel: `${view.arrivalsLabel || primaryStop?.name || 'ARRIVALS'} ARRIVALS`,
    etaBoxLabel:      view.etaLabel,
    etaDestStopName:  view.etaDestStopName,
    routes: Object.keys(ROUTES).map((k) => ({
      id: k, label: ROUTES[k].label, busTimeQuery: ROUTES[k].busTimeQuery, color: ROUTES[k].color,
    })),
  };
}

// =============================================================================
// Frontend — identical to public/app.js from here down.
// =============================================================================
let currentRoute = (localStorage.getItem(ROUTE_KEY) || 'X37').toUpperCase();
if (currentRoute !== 'X27' && currentRoute !== 'X37') currentRoute = 'X37';

function timeBasedDirMode() {
  return new Date().getHours() < 15 ? 'manhattan' : 'bayridge';
}
let currentDirMode = timeBasedDirMode();

function busSvg(color, routeDigits) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 22 37" width="24" height="40">
    <rect x="1" y="1" width="20" height="35" rx="3.5" fill="${color}"/>
    <rect x="3.5" y="2.5" width="15" height="5.5" rx="1.5" fill="#5a9ce0" opacity=".85"/>
    <rect x="1.5" y="10.5" width="4" height="5" rx="1" fill="#5a9ce0" opacity=".7"/>
    <rect x="2" y="16.5" width="18" height="12" rx="2.5" fill="rgba(0,0,0,.18)"/>
    <text x="11" y="25.5" text-anchor="middle" font-size="11" font-weight="800"
      font-family="-apple-system,Helvetica,Arial,sans-serif" fill="#fff">${esc(routeDigits)}</text>
    <rect x="16.5" y="10.5" width="4" height="5" rx="1" fill="#5a9ce0" opacity=".7"/>
    <rect x="3.5" y="30" width="15" height="6" rx="1.8" fill="#5a9ce0" opacity=".9"/>
    <rect x="3.5" y="34.5" width="4" height="1.4" rx=".5" fill="#fff" opacity=".7"/>
    <rect x="14.5" y="34.5" width="4" height="1.4" rx=".5" fill="#fff" opacity=".7"/>
  </svg>`;
}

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
  applyDirSwitchUI(currentDirMode);
  setStatus('', 'Connecting…');
  els.line.innerHTML = '';
  tick();
});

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

function render(data) {
  els.direction.textContent = data.direction.label;
  els.routeBadge.textContent = data.route;
  applyDirSwitchUI(data.direction.mode);
  document.body.dataset.route = data.route;
  clearError();

  const arrivalsLabel = (data.arrivalsBoxLabel || 'ARRIVALS');
  els.arrivalsHeader.textContent = arrivalsLabel;
  els.etaHeader.textContent = data.etaBoxLabel || 'ETA';
  renderArrivals(data.arrivals, arrivalsLabel.replace(/ ARRIVALS$/i, ''));
  renderDestEta(data.vehicles, data.etaDestStopName);
  renderAlerts(data.alerts);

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

  els.line.innerHTML = '';
  if (!data.stops.length) {
    els.line.innerHTML = '<div class="empty">No stops found for this direction.</div>';
    return;
  }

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

async function tick() {
  try {
    const data = await assembleData(currentRoute, currentDirMode);
    render(data);
  } catch (e) {
    setStatus('error', 'Error');
    showError(e.message);
  }
}

tick();
setInterval(tick, REFRESH_MS);
