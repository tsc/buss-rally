'use strict';

// ---------- Oppsett ----------
const CLIENT_NAME = 'rally-bussapp';
const HEADERS = { 'ET-Client-Name': CLIENT_NAME };
const GEOCODER = 'https://api.entur.io/geocoder/v1/autocomplete';
const JOURNEY_PLANNER = 'https://api.entur.io/journey-planner/v3/graphql';
const VEHICLES = 'https://api.entur.io/realtime/v2/vehicles/graphql';

const HOME = { lat: 59.25, lon: 11.02, zoom: 11 }; // Fredrikstad/Sarpsborg
const DEFAULT_ROUTE = {
  from: { id: 'NSR:StopPlace:2306', name: 'Fredrikstad bussterminal', lat: 59.213885, lon: 10.940347 },
  to: { id: 'NSR:StopPlace:2952', name: 'Sarpsborg bussterminal', lat: 59.283021, lon: 11.107142 },
};
const VEHICLE_POLL_MS = 5000;
const TRIPS_REFRESH_MS = 60000;
const MAX_VEHICLE_AGE_MS = 10 * 60 * 1000;
const STORAGE_KEY = 'buss-rally:route';

const state = {
  from: null,
  to: null,
  trips: [],          // [{ startTime, aimedStart, endTime, legs:[...], journeyId, lineRefs }]
  vehicles: new Map(), // vehicleId -> vehicle
  selectedJourney: null,
  timers: { vehicles: null, trips: null },
  requestSeq: 0,
};

// ---------- Hjelpere ----------
const $ = (id) => document.getElementById(id);

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

async function gql(url, query, variables) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { ...HEADERS, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  if (json.errors && !json.data) throw new Error(json.errors[0].message);
  return json.data;
}

const timeFmt = new Intl.DateTimeFormat('nb-NO', { hour: '2-digit', minute: '2-digit' });
const fmtTime = (iso) => timeFmt.format(new Date(iso));

function minutesUntil(iso) {
  return Math.round((new Date(iso) - Date.now()) / 60000);
}

function fmtCountdown(iso) {
  const m = minutesUntil(iso);
  if (m <= 0) return 'nå';
  if (m < 60) return `om ${m} min`;
  return `om ${Math.floor(m / 60)} t ${m % 60} min`;
}

function fmtDelay(seconds) {
  if (seconds == null) return null;
  const m = Math.round(seconds / 60);
  if (m >= 1) return { text: `${m} min forsinket`, cls: 'late' };
  if (m <= -1) return { text: `${-m} min før tiden`, cls: 'late' };
  return { text: 'i rute', cls: 'ontime' };
}

const OCCUPANCY = {
  empty: 'Tom', manySeatsAvailable: 'God plass', fewSeatsAvailable: 'Få ledige seter',
  standingRoomOnly: 'Bare ståplass', crushedStandingRoomOnly: 'Svært full', full: 'Full',
  notAcceptingPassengers: 'Tar ikke passasjerer',
};

function setStatus(text) { $('status').textContent = text; $('status').hidden = !text; }

function saveRoute() {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify({ from: state.from, to: state.to })); } catch {}
}
function loadRoute() {
  try {
    const r = JSON.parse(localStorage.getItem(STORAGE_KEY));
    if (r && r.from && r.to) return r;
  } catch {}
  return null;
}

// ---------- Kart ----------
const map = L.map('map', { zoomControl: true }).setView([HOME.lat, HOME.lon], HOME.zoom);
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: 19,
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> · Sanntid: <a href="https://entur.no">Entur</a>',
}).addTo(map);

const stopLayer = L.layerGroup().addTo(map);
const busLayer = L.layerGroup().addTo(map);
const busMarkers = new Map(); // vehicleId -> marker

function stopIcon(kind) {
  return L.divIcon({ className: 'bus-icon', html: `<div class="stop-dot ${kind}"></div>`, iconSize: [16, 16], iconAnchor: [8, 8] });
}

function drawStops() {
  stopLayer.clearLayers();
  const pts = [];
  for (const [kind, stop] of [['from', state.from], ['to', state.to]]) {
    if (!stop) continue;
    const m = L.marker([stop.lat, stop.lon], { icon: stopIcon(kind), zIndexOffset: 500 });
    m.bindTooltip(`${kind === 'from' ? 'Fra' : 'Til'}: ${stop.name}`);
    m.addTo(stopLayer);
    pts.push([stop.lat, stop.lon]);
  }
  if (pts.length === 2) map.fitBounds(pts, { padding: [40, 40], maxZoom: 14 });
  else if (pts.length === 1) map.setView(pts[0], 14);
}

function busIcon(v, kind) {
  const html = document.createElement('div');
  html.className = `bus-marker ${kind}`;
  if (v.bearing != null) {
    const arrow = el('div', { class: 'arrow' });
    arrow.style.transform = `rotate(${v.bearing}deg)`;
    html.append(arrow);
  }
  html.append(el('div', { class: 'num' }, v.line?.publicCode ?? '?'));
  return L.divIcon({ className: 'bus-icon', html, iconSize: [34, 34], iconAnchor: [17, 17] });
}

function busPopup(v) {
  const delay = fmtDelay(v.delay);
  const updated = v.lastUpdated ? Math.max(0, Math.round((Date.now() - new Date(v.lastUpdated)) / 1000)) : null;
  return el('div', {},
    el('strong', {}, `Linje ${v.line?.publicCode ?? '?'}`), ' ', v.destinationName ? `mot ${v.destinationName}` : '',
    el('br'),
    delay ? el('span', { class: delay.cls }, delay.text) : 'Ingen forsinkelsesdata',
    OCCUPANCY[v.occupancyStatus] ? [el('br'), `Belegg: ${OCCUPANCY[v.occupancyStatus]}`] : null,
    updated != null ? [el('br'), el('small', {}, `Oppdatert for ${updated} s siden`)] : null,
  );
}

function vehicleKind(v) {
  const sj = v.serviceJourney?.id;
  if (sj && sj === state.selectedJourney) return 'selected';
  if (sj && trackedJourneys().has(sj)) return 'mine';
  return 'other';
}

function drawBuses() {
  const seen = new Set();
  for (const v of state.vehicles.values()) {
    if (!v.location) continue;
    seen.add(v.vehicleId);
    const kind = vehicleKind(v);
    const pos = [v.location.latitude, v.location.longitude];
    let m = busMarkers.get(v.vehicleId);
    if (!m) {
      m = L.marker(pos).addTo(busLayer);
      m.bindPopup('');
      busMarkers.set(v.vehicleId, m);
    } else {
      m.setLatLng(pos);
    }
    m.setIcon(busIcon(v, kind));
    m.setZIndexOffset(kind === 'selected' ? 1000 : kind === 'mine' ? 600 : 0);
    m.setPopupContent(busPopup(v));
  }
  for (const [id, m] of busMarkers) {
    if (!seen.has(id)) { busLayer.removeLayer(m); busMarkers.delete(id); }
  }
}

// ---------- Holdeplass-søk ----------
function setupAutocomplete(inputId, listId, onPick) {
  const input = $(inputId);
  const list = $(listId);
  let timer = null;
  let items = [];
  let active = -1;
  let seq = 0;

  function close() { list.hidden = true; list.replaceChildren(); active = -1; }

  function render() {
    list.replaceChildren(...items.map((f, i) => {
      const p = f.properties;
      const li = el('li', { role: 'option', 'aria-selected': i === active ? 'true' : 'false' },
        p.name, el('small', {}, [p.locality, p.county].filter(Boolean).join(', ')));
      li.addEventListener('mousedown', (e) => { e.preventDefault(); pick(i); });
      return li;
    }));
    list.hidden = items.length === 0;
  }

  function pick(i) {
    const f = items[i];
    if (!f) return;
    const [lon, lat] = f.geometry.coordinates;
    const stop = { id: f.properties.id, name: f.properties.name, lat, lon };
    input.value = stop.name;
    close();
    onPick(stop);
  }

  async function search(text) {
    const mySeq = ++seq;
    const c = map.getCenter();
    const params = new URLSearchParams({
      text, lang: 'no', size: '8', layers: 'venue',
      'focus.point.lat': c.lat.toFixed(4), 'focus.point.lon': c.lng.toFixed(4),
    });
    try {
      const res = await fetch(`${GEOCODER}?${params}`, { headers: HEADERS });
      const json = await res.json();
      if (mySeq !== seq) return;
      items = (json.features || []).filter((f) => String(f.properties.id).startsWith('NSR:StopPlace'));
      active = -1;
      render();
    } catch {
      if (mySeq === seq) close();
    }
  }

  input.addEventListener('input', () => {
    clearTimeout(timer);
    const text = input.value.trim();
    if (text.length < 2) { close(); return; }
    timer = setTimeout(() => search(text), 220);
  });
  input.addEventListener('keydown', (e) => {
    if (list.hidden) return;
    if (e.key === 'ArrowDown') { active = Math.min(items.length - 1, active + 1); render(); e.preventDefault(); }
    else if (e.key === 'ArrowUp') { active = Math.max(0, active - 1); render(); e.preventDefault(); }
    else if (e.key === 'Enter') { pick(active >= 0 ? active : 0); e.preventDefault(); }
    else if (e.key === 'Escape') close();
  });
  input.addEventListener('blur', () => setTimeout(close, 150));
}

// ---------- Avganger (Journey Planner) ----------
const TRIP_QUERY = `
query ($from: String!, $to: String!) {
  trip(from: {place: $from}, to: {place: $to}, numTripPatterns: 6) {
    tripPatterns {
      expectedStartTime
      expectedEndTime
      duration
      legs {
        mode
        aimedStartTime
        expectedStartTime
        realtime
        fromPlace { name }
        toPlace { name }
        line { id publicCode }
        serviceJourney { id }
        fromEstimatedCall { destinationDisplay { frontText } }
      }
    }
  }
}`;

function trackedJourneys() {
  const s = new Set();
  for (const t of state.trips) for (const l of t.transitLegs) if (l.serviceJourney) s.add(l.serviceJourney.id);
  return s;
}

async function loadTrips() {
  if (!state.from || !state.to) return;
  const seq = ++state.requestSeq;
  if (!state.trips.length) setStatus('Henter avganger …');
  try {
    const data = await gql(JOURNEY_PLANNER, TRIP_QUERY, { from: state.from.id, to: state.to.id });
    if (seq !== state.requestSeq) return;
    state.trips = (data.trip?.tripPatterns || []).map((p) => {
      const transitLegs = p.legs.filter((l) => l.mode !== 'foot' && l.serviceJourney);
      return { ...p, transitLegs, first: transitLegs[0] };
    }).filter((t) => t.first);
    if (state.selectedJourney && !trackedJourneys().has(state.selectedJourney)) state.selectedJourney = null;
    setStatus(state.trips.length ? '' : 'Fant ingen avganger med kollektivtransport akkurat nå.');
    renderTrips();
    pollVehicles();
  } catch (err) {
    if (seq === state.requestSeq) setStatus(`Klarte ikke å hente avganger (${err.message}). Prøver igjen om litt.`);
  }
}

function vehicleForJourney(journeyId) {
  for (const v of state.vehicles.values()) if (v.serviceJourney?.id === journeyId) return v;
  return null;
}

function renderTrips() {
  const list = $('dep-list');
  list.replaceChildren(...state.trips.map((t) => {
    const leg = t.first;
    const id = leg.serviceJourney.id;
    const bus = vehicleForJourney(id);
    const delaySec = (new Date(leg.expectedStartTime) - new Date(leg.aimedStartTime)) / 1000;
    const changed = Math.abs(delaySec) >= 60;
    const transfers = t.transitLegs.length - 1;

    let busState;
    if (bus) {
      const d = fmtDelay(bus.delay);
      const who = leg.mode === 'bus' || leg.mode === 'coach' ? 'Bussen' : leg.mode === 'rail' ? 'Toget' : 'Kjøretøyet';
      busState = el('div', { class: 'bus-state' }, `📍 ${who} er på kartet`, d ?[' · ', el('span', { class: d.cls }, d.text)] : null);
    } else {
      busState = el('div', { class: 'bus-state' }, leg.realtime ? 'Sanntid, men ingen GPS-posisjon ennå' : 'Ingen sanntidsposisjon ennå');
    }

    return el('li', {
      class: `dep${state.selectedJourney === id ? ' active' : ''}`,
      tabindex: '0',
      onclick: () => selectJourney(id),
      onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectJourney(id); } },
    },
      el('div', { class: 'lines' }, t.transitLegs.map((l) => el('span', { class: 'badge' }, l.line?.publicCode ?? l.mode))),
      el('div', { class: 'where' },
        el('div', {}, leg.fromEstimatedCall?.destinationDisplay?.frontText || leg.toPlace.name),
        el('small', {}, `Fra ${leg.fromPlace.name}`, transfers > 0 ? ` · ${transfers} bytte` : '', ` · fremme ${fmtTime(t.expectedEndTime)}`),
      ),
      el('div', { class: 'time' },
        el('strong', {}, fmtCountdown(leg.expectedStartTime)),
        el('small', { class: changed ? 'late' : null }, fmtTime(leg.expectedStartTime), changed ? ` (${fmtTime(leg.aimedStartTime)})` : ''),
      ),
      busState,
    );
  }));
}

function selectJourney(id) {
  state.selectedJourney = state.selectedJourney === id ? null : id;
  renderTrips();
  drawBuses();
  const bus = state.selectedJourney && vehicleForJourney(state.selectedJourney);
  if (bus) {
    const m = busMarkers.get(bus.vehicleId);
    map.setView([bus.location.latitude, bus.location.longitude], Math.max(map.getZoom(), 14));
    if (m) m.openPopup();
  }
}

// ---------- Kjøretøyposisjoner ----------
const VEHICLE_FIELDS = `vehicleId line { lineRef publicCode } serviceJourney { id }
  lastUpdated location { latitude longitude } bearing delay occupancyStatus destinationName`;

function routeBox() {
  const lats = [state.from.lat, state.to.lat];
  const lons = [state.from.lon, state.to.lon];
  const pad = 0.03;
  return {
    minLat: Math.min(...lats) - pad, maxLat: Math.max(...lats) + pad,
    minLon: Math.min(...lons) - pad * 2, maxLon: Math.max(...lons) + pad * 2,
  };
}

async function pollVehicles() {
  if (!state.from || !state.to || !state.trips.length) return;
  const journeys = [...trackedJourneys()];
  const lineRefs = new Set(state.trips.flatMap((t) => t.transitLegs.map((l) => l.line?.id).filter(Boolean)));
  const b = routeBox();
  // Én forespørsel: hver av reisene våre (uansett hvor bussen er) + alle busser i området rundt ruten.
  const parts = journeys.map((id, i) => `j${i}: vehicles(serviceJourneyId: ${JSON.stringify(id)}) { ${VEHICLE_FIELDS} }`);
  parts.push(`area: vehicles(boundingBox: {minLat: ${b.minLat}, minLon: ${b.minLon}, maxLat: ${b.maxLat}, maxLon: ${b.maxLon}}) { ${VEHICLE_FIELDS} }`);
  try {
    const data = await gql(VEHICLES, `{ ${parts.join('\n')} }`);
    const next = new Map();
    const now = Date.now();
    for (const [key, list] of Object.entries(data || {})) {
      for (const v of list || []) {
        if (!v.location || (v.lastUpdated && now - new Date(v.lastUpdated) > MAX_VEHICLE_AGE_MS)) continue;
        // Fra området tar vi bare med busser på linjene som går mellom holdeplassene dine.
        if (key === 'area' && !lineRefs.has(v.line?.lineRef)) continue;
        next.set(v.vehicleId, v);
      }
    }
    state.vehicles = next;
    $('live').hidden = false;
    drawBuses();
    renderTrips();
  } catch {
    $('live').hidden = true;
  }
}

// ---------- Flyt ----------
function restartTimers() {
  clearInterval(state.timers.vehicles);
  clearInterval(state.timers.trips);
  state.timers.vehicles = setInterval(() => { if (!document.hidden) pollVehicles(); }, VEHICLE_POLL_MS);
  state.timers.trips = setInterval(() => { if (!document.hidden) loadTrips(); }, TRIPS_REFRESH_MS);
}

function routeChanged() {
  drawStops();
  state.trips = [];
  state.vehicles = new Map();
  state.selectedJourney = null;
  $('dep-list').replaceChildren();
  drawBuses();
  if (state.from && state.to) {
    saveRoute();
    loadTrips();
    restartTimers();
  } else {
    setStatus('Velg Fra og Til for å se avganger og bussene på kartet.');
  }
}

setupAutocomplete('from', 'from-list', (s) => { state.from = s; routeChanged(); if (!state.to) $('to').focus(); });
setupAutocomplete('to', 'to-list', (s) => { state.to = s; routeChanged(); });

$('swap').addEventListener('click', () => {
  [state.from, state.to] = [state.to, state.from];
  $('from').value = state.from?.name ?? '';
  $('to').value = state.to?.name ?? '';
  routeChanged();
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && state.from && state.to) { loadTrips(); }
});

// Oppdater nedtellingen hvert halve minutt uten å hente på nytt.
setInterval(() => { if (state.trips.length) renderTrips(); }, 30000);

// Start med sist brukte strekning, ellers Fredrikstad → Sarpsborg som eksempel.
const initial = loadRoute() || DEFAULT_ROUTE;
state.from = initial.from;
state.to = initial.to;
$('from').value = state.from.name;
$('to').value = state.to.name;
routeChanged();
