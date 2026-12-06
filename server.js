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
// Both routes run Bay Ridge <-> Manhattan. Direction ids come straight from
// MTA's stopGroupings for each route, so they aren't necessarily the same
// between X27 and X37 — each route config says which direction id is its
// "default" (the one shown when you pick that route).
// ---------------------------------------------------------------------------
const ROUTES = {
  X27: {
    id:               'MTA NYCT_X27',
    label:            'X27',
    defaultDirection: '0', // "MIDTOWN 57 ST via CHURCH via MADISON" — Manhattan-bound
    myStopId:         'MTA_307961', // Shore Rd/72 St — primary boarding stop
    altStopId:        'MTA_300073', // Bay Ridge Av/Colonial Rd — alt boarding stop
    alertStopId:      'MTA_307958', // Shore Rd/88 St — "leave now" trigger
    boardingZoneIds:  [],
    primaryStopId:    'MTA_307961', // stop monitored for the "arrivals" box
    primaryStopLabel: '72 ST',
    etaBoxLabel:      'TO LOWER MANHATTAN',
    etaDestStopId:    'MTA_400071', // Church St/Liberty St
    etaDestStopName:  'Church St / Liberty St',
    busTimeQuery:     'X27',
  },
  X37: {
    id:               'MTA NYCT_X37',
    label:            'X37',
    defaultDirection: '1', // "BAY RIDGE SHORE RD via 23 ST via FDR DR" — towards the Ridge
    myStopId:         null,
    altStopId:        null,
    alertStopId:      null,
    // The four E 23 St stops — rider boards somewhere in this stretch, not one fixed door.
    boardingZoneIds: ['MTA_404942', 'MTA_402132', 'MTA_402134', 'MTA_405507'],
    primaryStopId:    'MTA_402134', // E 23 St/3 Av — central stop for live arrivals
    primaryStopLabel: 'E 23 ST',
    etaBoxLabel:      'TO BAY RIDGE',
    etaDestStopId:    'MTA_308089', // Shore Rd/72 St (this direction's pole)
    etaDestStopName:  'Shore Rd / 72 St',
    busTimeQuery:     'X37',
  },
};

// Manhattan stops sit north of ~40.68 lat; everything south of that on these
// routes is Brooklyn. Simple and robust across both routes without needing a
// hand-picked boundary stop id per route.
const MANHATTAN_LAT_CUTOFF = 40.68;
function boroughOf(stop) { return stop.lat > MANHATTAN_LAT_CUTOFF ? 'Manhattan' : 'Brooklyn'; }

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
      groups.push({ id: String(g.id), label, stops }); // full route, no truncation
    }
  }
  return { groups, stopsById };
}

async function fetchVehicles(route, directionId) {
  const url =
    `https://bustime.mta.info/api/siri/vehicle-monitoring.json` +
    `?key=${encodeURIComponent(API_KEY)}&version=2` +
    `&VehicleMonitoringDetailLevel=calls` +
    `&LineRef=${encodeURIComponent(route.id)}` +
    `&DirectionRef=${encodeURIComponent(directionId)}`;
  const json = await getJSON(url);
  const activities = json.Siri?.ServiceDelivery?.VehicleMonitoringDelivery?.[0]?.VehicleActivity || [];

  return activities.map((a) => {
    const j    = a.MonitoredVehicleJourney || {};
    const call = j.MonitoredCall || {};
    const dist = call.Extensions?.Distances   || {};
    const caps = call.Extensions?.Capacities  || {};
    const loc  = j.VehicleLocation || {};

    let etaMyStop = null, etaAlertStop = null, etaDest = null;
    for (const c of (j.OnwardCalls?.OnwardCall || [])) {
      if (c.StopPointRef === route.myStopId     && etaMyStop    == null) etaMyStop    = minsUntil(c.ExpectedArrivalTime);
      if (c.StopPointRef === route.alertStopId  && etaAlertStop == null) etaAlertStop = minsUntil(c.ExpectedArrivalTime);
      if (c.StopPointRef === route.etaDestStopId && etaDest     == null) etaDest      = minsUntil(c.ExpectedArrivalTime);
    }
    if (call.StopPointRef === route.myStopId     && etaMyStop    == null) etaMyStop    = minsUntil(call.ExpectedArrivalTime);
    if (call.StopPointRef === route.alertStopId  && etaAlertStop == null) etaAlertStop = minsUntil(call.ExpectedArrivalTime);
    if (call.StopPointRef === route.etaDestStopId && etaDest     == null) etaDest      = minsUntil(call.ExpectedArrivalTime);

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
}

// Next arrivals at the route's primary (monitored) stop.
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

// Direction ids differ per route, but every route's two directions are one
// of these two kinds — classify by label so the client can ask for
// "manhattan" / "bayridge" without knowing the raw MTA direction id.
function classifyDirection(label) {
  return /BAY RIDGE/i.test(label || '') ? 'bayridge' : 'manhattan';
}

function chooseGroup(groups, requestedDir, route) {
  if (requestedDir === 'manhattan' || requestedDir === 'bayridge') {
    const match = groups.find((g) => classifyDirection(g.label) === requestedDir);
    if (match) return match;
  } else if (requestedDir) {
    const match = groups.find((g) => g.id === requestedDir);
    if (match) return match;
  }
  return groups.find((g) => g.id === route.defaultDirection) || groups[0];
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
    const routeKey  = (params.get('route') || 'X27').toUpperCase();
    const route     = ROUTES[routeKey] || ROUTES.X27;
    const reqDirId  = params.get('dir');

    const { groups, stopsById } = await fetchStopGroups(route);
    if (!groups.length) throw new Error(`No stops returned for ${route.label}.`);
    const group = chooseGroup(groups, reqDirId, route);

    const primaryStop = route.primaryStopId ? stopsById[route.primaryStopId] : null;

    const [vehicles, arrivals] = await Promise.all([
      fetchVehicles(route, group.id),
      fetchArrivals(route, primaryStop?.code).catch(() => []),
    ]);
    const placed = placeVehicles(vehicles, group.stops);

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      route:       route.label,
      updatedAt:   new Date().toISOString(),
      direction:   { id: group.id, label: group.label, mode: classifyDirection(group.label) },
      directions:  groups.map((g) => ({ id: g.id, label: g.label, mode: classifyDirection(g.label) })),
      stops:       group.stops.map((s) => ({ id: s.id, name: s.name, borough: boroughOf(s) })),
      vehicles:    placed,
      arrivals,
      myStopId:         route.myStopId,
      altStopId:        route.altStopId,
      alertStopId:      route.alertStopId,
      boardingZoneIds:  route.boardingZoneIds || [],
      arrivalsBoxLabel: `${route.primaryStopLabel} ARRIVALS`,
      etaBoxLabel:      route.etaBoxLabel,
      etaDestStopName:  route.etaDestStopName,
      routes: Object.keys(ROUTES).map((k) => ({
        id: k, label: ROUTES[k].label, busTimeQuery: ROUTES[k].busTimeQuery,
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
