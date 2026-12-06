'use strict';

const http  = require('http');
const https = require('https');
const fs    = require('fs');
const path  = require('path');
const { URL } = require('url');

const PORT       = process.env.PORT || 3000;
const API_KEY    = process.env.MTA_API_KEY;
const PUBLIC_DIR = path.join(__dirname, 'public');

// ---------------------------------------------------------------------------
// Route configuration
//
// Both routes run Bay Ridge <-> Manhattan. Each route has two "views":
//   brooklynView  — shown when heading toward Manhattan (mode "manhattan").
//                   Only the Brooklyn-side stops are shown, up through
//                   3 Av/Senator St — once the bus crosses into Manhattan
//                   there's nothing useful left to show on this view.
//   manhattanView — shown when heading toward Bay Ridge (mode "bayridge").
//                   Only the Manhattan-side stops are shown; the Brooklyn
//                   stops on that leg aren't shown.
//
// X27 and X37 share the exact same physical Brooklyn stops/poles (same MTA
// stop ids), so brooklynView is identical between the two routes — same
// "MY STOP" / "ALT STOP" / "HEAD OUT" markers and hot-zone box.
// ---------------------------------------------------------------------------
const ROUTES = {
  X27: {
    id:           'MTA NYCT_X27',
    label:        'X27',
    color:        '#1450c8', // blue bus icon
    busTimeQuery: 'X27',
    brooklynView: {
      myStopId:        'MTA_307961', // Shore Rd/72 St — primary boarding stop
      altStopId:       'MTA_300073', // Bay Ridge Av/Colonial Rd — alt boarding stop
      alertStopId:     'MTA_307958', // Shore Rd/88 St — "leave now" trigger
      myStopTag:       'MY STOP',
      arrivalsStopId:  'MTA_307961',
      arrivalsLabel:   '72 ST',
      etaLabel:        'TO LOWER MANHATTAN',
      etaDestStopId:   'MTA_400071', // Church St/Liberty St
      etaDestStopName: 'Church St / Liberty St',
    },
    manhattanView: {
      myStopId:        null,
      altStopId:       null,
      alertStopId:     null,
      myStopTag:       'MY STOP',
      arrivalsStopId:  null, // falls back to the view's first stop
      arrivalsLabel:   null,
      etaLabel:        'TO BAY RIDGE',
      etaDestStopId:   'MTA_308089', // Shore Rd/72 St (this direction's pole)
      etaDestStopName: 'Shore Rd / 72 St',
    },
  },
  X37: {
    id:           'MTA NYCT_X37',
    label:        'X37',
    color:        '#1f9d5c', // dark green bus icon — visually distinct from X27's blue
    busTimeQuery: 'X37',
    brooklynView: {
      // Identical to X27 — same physical Brooklyn stops/poles.
      myStopId:        'MTA_307961',
      altStopId:       'MTA_300073',
      alertStopId:     'MTA_307958',
      myStopTag:       'MY STOP',
      arrivalsStopId:  'MTA_307961',
      arrivalsLabel:   '72 ST',
      etaLabel:        'TO MANHATTAN',
      etaDestStopId:   'MTA_404833', // E 23 St/Park Av South
      etaDestStopName: 'E 23 St / Park Av South',
    },
    manhattanView: {
      myStopId:        'MTA_402132', // E 23 St/Park Av South — single boarding stop
      altStopId:       null,
      alertStopId:     null,
      myStopTag:       'BOARD HERE',
      arrivalsStopId:  'MTA_402132',
      arrivalsLabel:   'E 23 ST/PARK AV S',
      etaLabel:        'TO BAY RIDGE',
      etaDestStopId:   'MTA_308089', // Shore Rd/72 St (this direction's pole)
      etaDestStopName: 'Shore Rd / 72 St',
    },
  },
};

// Manhattan stops sit north of ~40.68 lat; everything south of that on these
// routes is Brooklyn. Simple and robust across both routes without needing a
// hand-picked boundary stop id per route.
const MANHATTAN_LAT_CUTOFF = 40.68;
function boroughOf(stop) { return stop.lat > MANHATTAN_LAT_CUTOFF ? 'Manhattan' : 'Brooklyn'; }

// Inbound (Manhattan-bound) views cut off right at 3 Av/Senator St — the
// last stop before the bridge/tunnel — same physical stop/id on both routes.
const SENATOR_ST_ID = 'MTA_307078';

// Direction ids differ per route, but every route's two directions are one
// of these two kinds — classify by label so the client can ask for
// "manhattan" / "bayridge" without knowing the raw MTA direction id.
function classifyDirection(label) {
  return /BAY RIDGE/i.test(label || '') ? 'bayridge' : 'manhattan';
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------
function getJSON(urlString, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    const mod = new URL(urlString).protocol === 'http:' ? http : https;
    const req = mod.get(urlString, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (redirectsLeft <= 0) return reject(new Error('Too many redirects'));
        return resolve(getJSON(new URL(res.headers.location, urlString).toString(), redirectsLeft - 1));
      }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300)
          return reject(new Error(`Upstream ${res.statusCode}: ${body.slice(0, 200)}`));
        try { resolve(JSON.parse(body)); }
        catch (e) { reject(new Error(`Bad JSON: ${e.message}`)); }
      });
    });
    req.on('error', reject);
    req.setTimeout(15000, () => req.destroy(new Error('Upstream timed out')));
  });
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

// ---------------------------------------------------------------------------
// MTA data fetchers
// ---------------------------------------------------------------------------
async function fetchStopGroups(route) {
  const url =
    `https://bustime.mta.info/api/where/stops-for-route/${encodeURIComponent(route.id)}.json` +
    `?key=${encodeURIComponent(API_KEY)}&includePolylines=false&version=2`;
  const json = await getJSON(url);

  const stopsById = {};
  for (const s of (json.data?.references?.stops || []))
    stopsById[s.id] = { id: s.id, name: s.name, lat: s.lat, lon: s.lon, code: s.code };

  const groups = [];
  for (const grouping of (json.data?.entry?.stopGroupings || [])) {
    for (const g of (grouping.stopGroups || [])) {
      const label = g.name?.names?.[0] || `Direction ${g.id}`;
      const stops = (g.stopIds || []).map((id) => stopsById[id]).filter(Boolean);
      groups.push({ id: String(g.id), label, stops });
    }
  }
  return { groups, stopsById };
}

// Strip MTA's rich-text HTML (links, <p>/<strong> markup) down to plain
// text — we never render alert content as HTML.
function stripHtml(html) {
  return String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Service alerts ride along in the same vehicle-monitoring response (SIRI's
// SituationExchangeDelivery), keyed to whichever route/vehicles are
// currently active — no separate endpoint call needed.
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
  const url =
    `https://bustime.mta.info/api/siri/vehicle-monitoring.json` +
    `?key=${encodeURIComponent(API_KEY)}&version=2` +
    `&VehicleMonitoringDetailLevel=calls` +
    `&LineRef=${encodeURIComponent(route.id)}` +
    `&DirectionRef=${encodeURIComponent(directionId)}`;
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

// Next arrivals at the view's primary (monitored) stop.
async function fetchArrivals(route, stopCode) {
  if (!stopCode) return [];
  const url =
    `https://bustime.mta.info/api/siri/stop-monitoring.json` +
    `?key=${encodeURIComponent(API_KEY)}&version=2` +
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

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'application/javascript; charset=utf-8' };

function serveStatic(req, res) {
  let pn = new URL(req.url, `http://${req.headers.host}`).pathname;
  if (pn === '/') pn = '/index.html';
  const fp = path.join(PUBLIC_DIR, path.normalize(pn));
  if (!fp.startsWith(PUBLIC_DIR)) { res.writeHead(403).end(); return; }
  fs.readFile(fp, (err, data) => {
    if (err) { res.writeHead(404).end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'text/plain' });
    res.end(data);
  });
}

async function handleData(req, res) {
  if (!API_KEY) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'MTA_API_KEY is not set.' }));
    return;
  }
  try {
    const params    = new URL(req.url, `http://${req.headers.host}`).searchParams;
    const routeKey  = (params.get('route') || 'X37').toUpperCase();
    const route     = ROUTES[routeKey] || ROUTES.X37;
    const reqDir    = params.get('dir');

    const { groups, stopsById } = await fetchStopGroups(route);
    if (!groups.length) throw new Error(`No stops returned for ${route.label}.`);
    const group = chooseGroup(groups, reqDir);
    const mode  = classifyDirection(group.label); // 'manhattan' | 'bayridge'

    // "manhattan" mode = heading toward Manhattan -> show the Brooklyn leg,
    // cut off right at Senator St (last stop before the bridge/tunnel).
    // "bayridge"  mode = heading toward Bay Ridge  -> show the Manhattan leg only.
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

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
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
    }));
  } catch (e) {
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  }
}

const server = http.createServer((req, res) => {
  const pn = new URL(req.url, `http://${req.headers.host}`).pathname;
  if (pn === '/api/data') return handleData(req, res);
  return serveStatic(req, res);
});

server.listen(PORT, () => {
  console.log(`Bus Tracker → http://localhost:${PORT}`);
  if (!API_KEY) console.log('  WARNING: MTA_API_KEY not set.\n');
});
