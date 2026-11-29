'use strict';

// ---------- Oppsett ----------
// Øk APP_VERSION og ?v= i index.html sammen ved hver ny versjon.
const APP_VERSION = '14';
const CLIENT_NAME = 'rally-bussapp';
const HEADERS = { 'ET-Client-Name': CLIENT_NAME };
const GEOCODER = 'https://api.entur.io/geocoder/v1/autocomplete';
const JOURNEY_PLANNER = 'https://api.entur.io/journey-planner/v3/graphql';
const VEHICLES = 'https://api.entur.io/realtime/v2/vehicles/graphql';
const VEHICLES_WS = 'wss://api.entur.io/realtime/v2/vehicles/subscriptions';

const HOME = { lat: 59.25, lon: 11.02, zoom: 11 }; // Fredrikstad/Sarpsborg
const DEFAULT_ROUTE = {
  from: { id: 'NSR:StopPlace:2306', name: 'Fredrikstad bussterminal', lat: 59.213885, lon: 10.940347 },
  to: { id: 'NSR:StopPlace:2952', name: 'Sarpsborg bussterminal', lat: 59.283021, lon: 11.107142 },
};
const POLL_MS_FALLBACK = 5000;  // uten live-abonnement
const POLL_MS_LIVE = 20000;     // med live-abonnement (fanger busser utenfor området)
const TRIPS_REFRESH_MS = 30000;
const MAX_VEHICLE_AGE_MS = 10 * 60 * 1000;
const VEHICLE_FORGET_MS = 45000; // fjern busser vi ikke har hørt fra på så lenge
const STORAGE_KEY = 'buss-rally:route';

const state = {
  from: null,
  to: null,
  trips: [],
  vehicles: new Map(), // vehicleId -> { ...vehicle, seenAt }
  selectedJourney: null,
  requestSeq: 0,
  pollTimer: null,
  tripsTimer: null,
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
const minutesUntil = (iso) => Math.round((new Date(iso) - Date.now()) / 60000);

const dayFmt = new Intl.DateTimeFormat('nb-NO', { weekday: 'long' });
function dayLabel(iso) {
  const d = new Date(iso);
  const today = new Date();
  const tomorrow = new Date(); tomorrow.setDate(today.getDate() + 1);
  if (d.toDateString() === today.toDateString()) return '';
  if (d.toDateString() === tomorrow.toDateString()) return 'i morgen ';
  return `${dayFmt.format(d)} `;
}

// Kort ventetid i minutter, ellers klokkeslett.
function fmtMinutes(iso) {
  const m = minutesUntil(iso);
  if (m <= 0) return 'nå';
  if (m < 60) return `${m} min`;
  return `${dayLabel(iso)}${fmtTime(iso)}`;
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

function vehicleWord(mode) {
  if (mode === 'bus' || mode === 'coach') return 'Bussen';
  if (mode === 'rail') return 'Toget';
  if (mode === 'tram') return 'Trikken';
  if (mode === 'metro') return 'T-banen';
  if (mode === 'water') return 'Båten';
  return 'Kjøretøyet';
}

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

// Googles polyline-format (presisjon 5), som Journey Planner bruker i pointsOnLink.
function decodePolyline(str) {
  const pts = [];
  let i = 0, lat = 0, lon = 0;
  while (i < str.length) {
    for (const axis of [0, 1]) {
      let shift = 0, result = 0, b;
      do { b = str.charCodeAt(i++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
      const d = result & 1 ? ~(result >> 1) : result >> 1;
      if (axis === 0) lat += d; else lon += d;
    }
    pts.push([lat / 1e5, lon / 1e5]);
  }
  return pts;
}

// ---------- Kart ----------
// Tegn linjer og holdeplasser med god margin utenfor skjermen, så de ikke forsvinner mens du drar i kartet.
const map = L.map('map', { zoomControl: true, renderer: L.svg({ padding: 1 }) }).setView([HOME.lat, HOME.lon], HOME.zoom);
// Kartet endrer størrelse når nettleserens adresselinje skjules/vises ved scrolling, eller ved «Stort kart».
if (window.ResizeObserver) new ResizeObserver(() => map.invalidateSize({ pan: false })).observe(document.getElementById('map'));
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: 19,
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> · Sanntid: <a href="https://entur.no">Entur</a>',
}).addTo(map);

// Versjonsnummer nede i venstre hjørne av kartet.
const versionControl = L.control({ position: 'bottomleft' });
versionControl.onAdd = () => {
  const div = el('div', { class: 'app-version', title: 'Versjonen av Buss-rally som kjører nå' }, `v${APP_VERSION}`);
  L.DomEvent.disableClickPropagation(div);
  return div;
};
versionControl.addTo(map);

// Linjefarger. Kartflisene er lyse også i mørk modus, så fargene er faste.
const LINE = {
  trip: '#0b7a5c',      // din tur, fra holdeplassen din til målet
  approach: '#1f5fd6',  // busser på vei til holdeplassen din
  selected: '#f08c00',  // bussen du har valgt
  walk: '#5d6b68',
  casing: '#ffffff',    // hvit kant under linjene så de synes på kartet
};

// Forklaringer øverst til høyre («Linjer ▸» og «Busser ▸»). Trykk for å vise/skjule.
// Alltid lukket ved start, bare én åpen om gangen, og de lukkes når du trykker på kartet.
const legendClosers = [];
function closeLegends(except) { for (const c of legendClosers) if (c !== except) c(); }

function addLegend(key, label, rows) {
  const control = L.control({ position: 'topright' });
  control.onAdd = () => {
    const body = el('div', { class: 'legend-body' }, rows);
    const title = el('div', { class: 'legend-title' });
    const div = el('div', { class: 'legend', role: 'button', tabindex: '0', title: 'Trykk for å skjule eller vise forklaringen' },
      title, body);
    let open = false;
    const show = () => { body.hidden = !open; title.textContent = `${label} ${open ? '▾' : '▸'}`; div.setAttribute('aria-expanded', String(open)); };
    show();
    const close = () => { if (open) { open = false; show(); } };
    legendClosers.push(close);
    const toggle = () => {
      open = !open;
      if (open) closeLegends(close);
      show();
    };
    div.addEventListener('click', toggle);
    div.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } });
    L.DomEvent.disableClickPropagation(div);
    L.DomEvent.disableScrollPropagation(div);
    return div;
  };
  control.addTo(map);
}
map.on('click', () => closeLegends());

// «Stort kart»: skjuler søkefeltene og gjør avgangslisten lav, så kartet får mest plass.
const bigMapControl = L.control({ position: 'topleft' });
bigMapControl.onAdd = () => {
  const btn = el('button', { type: 'button', class: 'stops-toggle big-map-toggle' });
  let big = false;
  try { big = localStorage.getItem('buss-rally:bigmap') === 'on'; } catch {}
  const render = () => {
    document.body.classList.toggle('map-big', big);
    btn.textContent = big ? '⤡ Lite kart' : '⤢ Stort kart';
    btn.setAttribute('aria-pressed', String(big));
    btn.title = big ? 'Vis søk og hele avgangslisten igjen' : 'Gi kartet mer plass';
  };
  render();
  btn.addEventListener('click', () => {
    big = !big;
    try { localStorage.setItem('buss-rally:bigmap', big ? 'on' : 'off'); } catch {}
    render();
  });
  L.DomEvent.disableClickPropagation(btn);
  return btn;
};
bigMapControl.addTo(map);

const lineRow = (cls, text) => el('div', { class: 'legend-row' }, el('span', { class: `legend-line ${cls}` }), text);
addLegend('lines', 'Linjer', [
  lineRow('trip', 'Din tur'),
  lineRow('approach', 'Busser på vei hit'),
  lineRow('selected', 'Valgt buss på vei hit'),
  lineRow('planned', 'Valgt buss, etter rutetid'),
  el('div', { class: 'legend-row' }, el('span', { class: 'legend-stop' }), 'Holdeplass (knappen «Stopp»)'),
]);
// «Busser»-forklaringen legges til etter at markørene er definert (se busMarkerEl).

// Tegner en linje med hvit kant under, så den skiller seg fra veiene på kartet.
function casedLine(points, style, layer) {
  L.polyline(points, {
    color: LINE.casing, weight: style.weight + 4, opacity: style.casingOpacity ?? 0.9, interactive: false, className: 'line-casing',
  }).addTo(layer);
  return L.polyline(points, style).addTo(layer);
}

const routeLayer = L.layerGroup().addTo(map);
const approachLayer = L.layerGroup().addTo(map);
const stopLayer = L.layerGroup().addTo(map);
const busLayer = L.layerGroup().addTo(map);
const busMarkers = new Map();

function cssVar(name) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim(); }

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

// Tegner ruten for valgt avgang, eller den første avgangen hvis ingen er valgt.
function drawRoute() {
  routeLayer.clearLayers();
  const trip = displayTrip();
  if (!trip) return;
  for (const leg of trip.legs) {
    const enc = leg.pointsOnLink?.points;
    if (!enc) continue;
    const pts = decodePolyline(enc);
    const isWalk = leg.mode === 'foot';
    casedLine(pts, isWalk
      ? { color: LINE.walk, weight: 4, dashArray: '2 8', opacity: 1 }
      : { color: LINE.trip, weight: 6, opacity: 1 }, routeLayer);
  }
}

// Små SVG-merker i hjørnet av bussikonet (ikke emoji, så de ser like ut overalt).
const BADGE_SVG = {
  sleep: '<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M1.5 3.5h3.5l-3.5 4h3.5"/><path d="M7 1.5h3.5l-3.5 4h3.5"/></svg>',
  plan: '<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="6" cy="6" r="4.6"/><path d="M6 3.4V6l1.8 1.2"/></svg>',
  bell: '<svg viewBox="0 0 12 12" fill="currentColor"><path d="M6 1.2c-1.9 0-3.2 1.4-3.2 3.3v2.2L1.8 8.3h8.4L9.2 6.7V4.5C9.2 2.6 7.9 1.2 6 1.2Z"/><circle cx="6" cy="9.9" r="1.2"/></svg>',
};

// o = { code, bearing, cls, status: 'est'|'sleep'|'plan'|'bell'|null, delayMin }
function busMarkerEl(o) {
  const html = document.createElement('div');
  html.className = `bus-marker ${o.cls || ''}${o.status === 'bell' ? ' atstop' : ''}`;
  if (o.bearing != null) {
    const arrow = el('div', { class: 'arrow' });
    arrow.style.transform = `rotate(${o.bearing}deg)`;
    html.append(arrow);
  }
  html.append(el('div', { class: 'num' }, o.code));
  if (o.status === 'est') {
    html.append(el('div', { class: 'mbadge tr b-est', title: 'Omtrentlig posisjon' }, '≈'));
  } else if (o.status) {
    const b = el('div', { class: `mbadge tr b-${o.status}` });
    b.innerHTML = BADGE_SVG[o.status]; // fast, egen SVG-tekst
    html.append(b);
  }
  if (o.delayMin >= 1) html.append(el('div', { class: 'mbadge br b-late' }, `+${o.delayMin}`));
  return html;
}

function busIcon(o, shift = 0) {
  // shift flytter markøren mot høyre når flere busser står på samme sted.
  return L.divIcon({ className: 'bus-icon', html: busMarkerEl(o), iconSize: [34, 34], iconAnchor: [17 - shift, 17] });
}

const iconRow = (o, text) => el('div', { class: 'legend-row' }, el('span', { class: 'legend-icon' }, busMarkerEl(o)), text);
addLegend('buses', 'Busser', [
  iconRow({ code: '2N', bearing: 40, cls: 'mine' }, 'Live GPS-posisjon'),
  iconRow({ code: '1N', cls: 'mine estimated', status: 'est' }, 'Omtrentlig (siste holdeplass)'),
  iconRow({ code: '12N', cls: 'mine sleep', status: 'sleep' }, 'Ikke startet ennå («sover»)'),
  iconRow({ code: '11N', cls: 'mine estimated planned', status: 'plan' }, 'Etter rutetid (ingen sanntid)'),
  iconRow({ code: '2N', cls: 'mine', status: 'bell' }, 'Ved holdeplassen din nå'),
  iconRow({ code: '1N', cls: 'mine', delayMin: 5 }, 'Forsinket (minutter)'),
  iconRow({ code: '2N', cls: 'selected' }, 'Valgt buss'),
  iconRow({ code: '2N', cls: 'other' }, 'Annen buss på samme linje'),
]);

function tripForJourney(id) {
  return state.trips.find((t) => t.journeyId === id) || null;
}

// Linjer om siste og neste holdeplass, felles for GPS-busser og omtrentlige posisjoner.
function stopLines(t) {
  if (!t) return [];
  const out = [];
  if (t.lastStop) {
    out.push(el('br'), `Siste holdeplass: ${t.lastStop.name}`,
      t.lastStop.at ? ` (${t.lastStop.left ? 'kjørte' : 'kom'} ${fmtTime(t.lastStop.at)})` : '');
  }
  if (t.nextStop?.name) {
    out.push(el('br'), `Neste: ${t.nextStop.name}`, t.nextStop.at ? ` (ca. ${fmtTime(t.nextStop.at)})` : '');
  }
  if (t.stopsAway > 0) out.push(el('br'), `${t.stopsAway} stopp til ${state.from?.name ?? 'holdeplassen din'}`);
  return out;
}

function busPopup(v) {
  const delay = fmtDelay(v.delay);
  const updated = v.lastUpdated ? Math.max(0, Math.round((Date.now() - new Date(v.lastUpdated)) / 1000)) : null;
  return el('div', {},
    el('strong', {}, `Linje ${v.line?.publicCode ?? '?'}`), ' ', v.destinationName ? `mot ${v.destinationName}` : '',
    el('br'),
    delay ? ['Nå: ', el('span', { class: delay.cls }, delay.text)] : 'Ingen forsinkelsesdata',
    OCCUPANCY[v.occupancyStatus] ? [el('br'), `Belegg: ${OCCUPANCY[v.occupancyStatus]}`] : null,
    stopLines(tripForJourney(v.serviceJourney?.id)),
    updated != null ? [el('br'), el('small', {}, `GPS-posisjon fra ${updated} s siden`)] : null,
  );
}

function estimatedPopup(t) {
  const delay = t.realtime ? fmtDelay(t.delaySec) : null;
  return el('div', {},
    el('strong', {}, `Linje ${t.line}`), ` mot ${t.destination}`,
    el('br'),
    el('em', {}, 'Omtrentlig posisjon (ingen GPS)'),
    stopLines(t),
    delay ? [el('br'), 'Ved holdeplassen din: ', el('span', { class: delay.cls }, delay.text)] : null,
  );
}

// Uten sanntid: hvor bussen skal være etter rutetabellen, eller hvor den starter.
function plannedPosition(t) {
  if (!t.calls.length) return null;
  const now = Date.now();
  let at = null;
  for (const c of t.calls) {
    if (c.stopPositionInPattern >= t.myPos) break;
    const time = c.expectedDepartureTime || c.expectedArrivalTime;
    if (time && new Date(time) <= now) at = c;
  }
  const c = at || t.calls[0];
  if (c.quay?.latitude == null) return null;
  return {
    lat: c.quay.latitude,
    lon: c.quay.longitude,
    name: c.quay.name,
    time: c.expectedDepartureTime || c.expectedArrivalTime,
    started: Boolean(at),
    stopsAway: t.myPos - c.stopPositionInPattern,
  };
}

function plannedPopup(t, p) {
  return el('div', {},
    el('strong', {}, `Linje ${t.line}`), ` mot ${t.destination}`,
    el('br'),
    el('em', {}, 'Ingen sanntid ennå, viser rutetid'),
    el('br'),
    p.started ? `Etter rutetabellen: ved ${p.name}` : `Starter fra ${p.name}${p.time ? ` kl. ${fmtTime(p.time)}` : ''}`,
    p.stopsAway > 0 ? [el('br'), `${p.stopsAway} stopp til ${state.from?.name ?? 'holdeplassen din'}`] : null,
  );
}

function journeyClass(id) {
  if (id && id === state.selectedJourney) return 'selected';
  if (id && trackedJourneys().has(id)) return 'mine';
  return 'other';
}

// Busser vi bare kjenner fra sanntid i avgangslisten (uten GPS): plasseres ved siste passerte holdeplass.
function estimatedBuses() {
  const out = [];
  for (const t of state.trips) {
    if (t.cancelled || !t.lastStop || vehicleForJourney(t.journeyId)) continue;
    out.push(t);
  }
  return out;
}

const SLEEP_SHOW_MIN = 20; // vis «sovende» busser som starter innen så mange minutter

// Forsinkelse i hele minutter for merket: ved holdeplassen din hvis vi har sanntid, ellers bussens nå-forsinkelse.
function delayMinutes(t, v) {
  const sec = t?.realtime ? t.delaySec : v?.delay;
  return sec == null ? 0 : Math.round(sec / 60);
}

const atMyStop = (t) => Boolean(t && !t.departed && !t.cancelled && t.stopsAway === 0);

function drawBuses() {
  const items = [];
  for (const v of state.vehicles.values()) {
    if (!v.location) continue;
    const kind = journeyClass(v.serviceJourney?.id);
    const t = tripForJourney(v.serviceJourney?.id);
    items.push({
      key: v.vehicleId, kind,
      pos: [v.location.latitude, v.location.longitude],
      icon: { code: v.line?.publicCode ?? '?', bearing: v.bearing, cls: kind,
        status: atMyStop(t) ? 'bell' : null, delayMin: t || kind === 'other' ? delayMinutes(t, v) : 0 },
      popup: busPopup(v),
    });
  }
  for (const t of estimatedBuses()) {
    const kind = journeyClass(t.journeyId);
    items.push({
      key: `est:${t.journeyId}`, kind,
      pos: [t.lastStop.lat, t.lastStop.lon],
      icon: { code: t.line, cls: `${kind} estimated`, status: atMyStop(t) ? 'bell' : 'est', delayMin: delayMinutes(t) },
      popup: estimatedPopup(t),
    });
  }
  // Avganger uten posisjon: «sover» ved startholdeplassen hvis de starter snart,
  // og den valgte vises alltid (etter rutetid hvis den skulle ha startet).
  for (const t of state.trips) {
    if (t.cancelled || t.departed || busPosition(t, false)) continue;
    const p = plannedPosition(t);
    if (!p) continue;
    const selected = t.journeyId === state.selectedJourney;
    const soon = !p.started && p.time && minutesUntil(p.time) <= SLEEP_SHOW_MIN;
    if (!selected && !soon && t !== displayTrip()) continue;
    const kind = journeyClass(t.journeyId);
    items.push({
      key: `est:${t.journeyId}`, kind,
      pos: [p.lat, p.lon],
      icon: p.started
        ? { code: t.line, cls: `${kind} estimated planned`, status: 'plan' }
        : { code: t.line, cls: `${kind} sleep`, status: 'sleep' },
      popup: plannedPopup(t, p),
    });
  }

  // Flere busser på samme sted (samme holdeplass): legg dem ved siden av hverandre.
  const stacked = new Map();
  for (const it of items) {
    const k = `${it.pos[0].toFixed(4)},${it.pos[1].toFixed(4)}`;
    const n = stacked.get(k) || 0;
    stacked.set(k, n + 1);
    it.shift = n * 26;
    if (n) it.icon = { ...it.icon, bearing: null }; // pila gir ikke mening når de står side om side
  }

  const seen = new Set();
  for (const it of items) {
    seen.add(it.key);
    let m = busMarkers.get(it.key);
    if (!m) {
      m = L.marker(it.pos).addTo(busLayer);
      m.bindPopup('');
      busMarkers.set(it.key, m);
    } else {
      m.setLatLng(it.pos);
    }
    // Lag nytt ikon bare når det har endret seg (ellers starter animasjoner på nytt hele tiden).
    const sig = JSON.stringify([it.icon, it.shift]);
    if (m._sig !== sig) { m.setIcon(busIcon(it.icon, it.shift)); m._sig = sig; }
    m.setZIndexOffset(it.kind === 'selected' ? 1000 : it.kind === 'mine' ? 600 : 0);
    m.setPopupContent(it.popup);
  }
  for (const [id, m] of busMarkers) {
    if (!seen.has(id)) { busLayer.removeLayer(m); busMarkers.delete(id); }
  }
  drawApproaches();
}

// ---------- Bussenes vei fram til holdeplassen din ----------
const shapeCache = new Map(); // kodet polyline -> punkter

function journeyPoints(t) {
  if (!t.journeyShape) return null;
  let pts = shapeCache.get(t.journeyShape);
  if (!pts) { pts = decodePolyline(t.journeyShape); shapeCache.set(t.journeyShape, pts); }
  return pts;
}

// Nærmeste punkt på linjen, søkt fra og med index `from` til og med `to`.
function nearestIndex(pts, lat, lon, from = 0, to = pts.length - 1) {
  const k = Math.cos((lat * Math.PI) / 180);
  let best = -1, bestD = Infinity;
  for (let i = Math.max(0, from); i <= to && i < pts.length; i++) {
    const dy = pts[i][0] - lat, dx = (pts[i][1] - lon) * k;
    const d = dx * dx + dy * dy;
    if (d < bestD) { bestD = d; best = i; }
  }
  return best;
}

// Hvor er bussen nå? GPS hvis vi har det, ellers siste passerte holdeplass.
// Med usePlanned (bare for valgt avgang): faller tilbake til rutetid.
function busPosition(t, usePlanned = t.journeyId === displayTrip()?.journeyId) {
  const v = vehicleForJourney(t.journeyId);
  if (v?.location) return { lat: v.location.latitude, lon: v.location.longitude, gps: true };
  if (t.lastStop) return { lat: t.lastStop.lat, lon: t.lastStop.lon, gps: false };
  if (usePlanned) {
    const p = plannedPosition(t);
    if (p) return { lat: p.lat, lon: p.lon, gps: false, planned: true };
  }
  return null;
}

// Biten av bussturen fra der bussen er nå til holdeplassen din.
// Holdeplassnummeret (i bussens stoppmønster) bussen sist har passert, eller -1 før første.
function approachStart(t, usePlanned) {
  const pos = busPosition(t, usePlanned);
  if (pos?.planned) { const p = plannedPosition(t); if (p) return t.myPos - p.stopsAway; }
  return t.lastPassed ?? -1;
}

function approachPath(t) {
  if (t.cancelled || t.departed || !t.myStop) return null;
  const pos = busPosition(t);
  if (!pos) return null;
  const start = approachStart(t);
  const pts = journeyPoints(t);
  if (pts && pts.length > 1) {
    // Forankre søket ved siste passerte holdeplass, og let etter bussen bare mellom den og
    // holdeplassen din. Da blir ikke GPS-støy eller ruter som går i sløyfe tolket feil.
    const anchor = t.calls.find((c) => c.stopPositionInPattern === start && c.quay?.latitude != null);
    const iAnchor = anchor ? nearestIndex(pts, anchor.quay.latitude, anchor.quay.longitude) : 0;
    const iStop = nearestIndex(pts, t.myStop.lat, t.myStop.lon, iAnchor);
    if (iStop >= 0) {
      const iBus = nearestIndex(pts, pos.lat, pos.lon, iAnchor, iStop);
      const middle = iBus >= 0 && iBus < iStop ? pts.slice(iBus + 1, iStop + 1) : [];
      return [[pos.lat, pos.lon], ...middle, [t.myStop.lat, t.myStop.lon]];
    }
  }
  // Uten linjeføring: rette streker mellom holdeplassene.
  const via = t.calls.filter((c) => c.stopPositionInPattern > start && c.stopPositionInPattern < t.myPos && c.quay?.latitude != null)
    .map((c) => [c.quay.latitude, c.quay.longitude]);
  return [[pos.lat, pos.lon], ...via, [t.myStop.lat, t.myStop.lon]];
}

// Avgangen som vises når ingen er valgt: den første som ikke har gått fra holdeplassen din.
function displayTrip() {
  return tripForJourney(state.selectedJourney)
    || state.trips.find((t) => !t.departed && !t.cancelled)
    || state.trips[0] || null;
}

function drawApproaches() {
  approachLayer.clearLayers();
  const sel = state.selectedJourney;
  // Tegn den valgte sist, så den ligger øverst.
  const trips = [...state.trips].sort((a, b) => (a.journeyId === sel) - (b.journeyId === sel));
  for (const t of trips) {
    const path = approachPath(t);
    if (!path) continue;
    const selected = t.journeyId === sel;
    const planned = busPosition(t).planned;
    // Når en buss er valgt, tones de andre ned så den valgte er lett å se.
    const dim = sel && !selected;
    const style = selected
      ? (planned
        ? { color: LINE.selected, weight: 6, opacity: 1, dashArray: '3 9', lineCap: 'round' }
        : { color: LINE.selected, weight: 7, opacity: 1 })
      : planned
        ? { color: LINE.approach, weight: 5, opacity: dim ? 0.35 : 1, casingOpacity: dim ? 0.3 : 0.9, dashArray: '3 9', lineCap: 'round' }
        : { color: LINE.approach, weight: dim ? 4 : 5, opacity: dim ? 0.35 : 1, casingOpacity: dim ? 0.3 : 0.9, dashArray: '12 9', lineCap: 'butt' };
    const line = casedLine(path, style, approachLayer);
    const stops = t.stopsAway > 0 ? `, ${t.stopsAway} stopp unna` : '';
    line.bindTooltip(planned
      ? `Linje ${t.line}: veien den kjører hit (etter rutetid)`
      : `Linje ${t.line} på vei hit${stops} (${fmtMinutes(t.departs)})`, { sticky: true });
    line.on('click', () => selectJourney(t.journeyId));
  }
  drawRouteStops();
}

// ---------- Holdeplasser langs rutene (kan slås av og på) ----------
// Eget kartlag over rutelinjene (men under bussene), så holdeplassene aldri havner under en linje
// som blir tegnet på nytt når bussene flytter seg.
map.createPane('routeStops').style.zIndex = 450;
const routeStopsRenderer = L.svg({ pane: 'routeStops', padding: 1 });
const routeStopsLayer = L.layerGroup();
let showRouteStops = false;
try { showRouteStops = localStorage.getItem('buss-rally:stops') === 'on'; } catch {}
if (showRouteStops) routeStopsLayer.addTo(map);
let routeStopsSig = '';

// Holdeplassene bussen har igjen før den kommer til deg (valgt avgang, ellers den første).
// Uavhengig av om linja kan tegnes: bruker holdeplassdataene direkte, og rutetid hvis vi mangler posisjon.
function approachStops(t) {
  if (t.cancelled || t.departed || t.myPos == null) return [];
  const start = approachStart(t, true);
  return t.calls.filter((c) => c.stopPositionInPattern > start && c.stopPositionInPattern < t.myPos && c.quay?.latitude != null);
}

function stopTime(c) {
  const at = c.actualDepartureTime || c.expectedArrivalTime || c.expectedDepartureTime;
  return at ? fmtTime(at) : null;
}

function drawRouteStops() {
  if (!showRouteStops) { routeStopsLayer.clearLayers(); routeStopsSig = ''; return; }
  const trip = displayTrip();
  if (!trip) { routeStopsLayer.clearLayers(); routeStopsSig = ''; return; }
  const before = approachStops(trip);
  const mine = trip.tripStops.filter((c) => c.role === 'via');
  // Tegn bare på nytt når noe har endret seg, så en åpen popup ikke lukkes.
  const sig = JSON.stringify([trip.journeyId, state.selectedJourney === trip.journeyId,
    before.map((c) => c.stopPositionInPattern), mine.length, before.map(stopTime), mine.map(stopTime)]);
  if (sig === routeStopsSig) return;
  routeStopsSig = sig;
  routeStopsLayer.clearLayers();

  const approachColor = state.selectedJourney === trip.journeyId ? LINE.selected : LINE.approach;
  const add = (c, color, note) => {
    const time = stopTime(c);
    L.circleMarker([c.quay.latitude, c.quay.longitude], {
      radius: 5, weight: 2.5, color, fillColor: '#ffffff', fillOpacity: 1, pane: 'routeStops', renderer: routeStopsRenderer,
    }).bindPopup(el('div', {}, el('strong', {}, c.quay.name), el('br'), note, time ? ` · ca. ${time}` : ''))
      .addTo(routeStopsLayer);
  };
  for (const c of before) add(c, approachColor, `Linje ${trip.line} på vei hit`);
  for (const c of mine) add(c, LINE.trip, 'På turen din');
}

const stopsToggle = L.control({ position: 'topleft' });
stopsToggle.onAdd = () => {
  const btn = el('button', { type: 'button', class: 'stops-toggle', title: 'Vis eller skjul holdeplassene langs rutene' });
  const render = () => {
    btn.replaceChildren(el('span', { class: 'stops-dot' }), showRouteStops ? 'Stopp på' : 'Stopp av');
    btn.setAttribute('aria-pressed', String(showRouteStops));
    btn.classList.toggle('on', showRouteStops);
  };
  render();
  btn.addEventListener('click', () => {
    showRouteStops = !showRouteStops;
    try { localStorage.setItem('buss-rally:stops', showRouteStops ? 'on' : 'off'); } catch {}
    if (showRouteStops) routeStopsLayer.addTo(map); else map.removeLayer(routeStopsLayer);
    routeStopsSig = '';
    drawRouteStops();
    render();
  });
  L.DomEvent.disableClickPropagation(btn);
  return btn;
};
stopsToggle.addTo(map);

// Samler opp oppdateringer fra abonnementet så vi ikke tegner om for hver enkelt buss.
let renderQueued = false;
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  setTimeout(() => { renderQueued = false; drawBuses(); renderTrips(); }, 400);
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
      expectedEndTime
      legs {
        mode
        aimedStartTime
        expectedStartTime
        realtime
        fromPlace { name }
        toPlace { name }
        line { id publicCode }
        serviceJourney { id pointsOnLink { points } }
        pointsOnLink { points }
        fromEstimatedCall {
          stopPositionInPattern
          cancellation
          realtime
          aimedDepartureTime
          expectedDepartureTime
          destinationDisplay { frontText }
        }
        toEstimatedCall { stopPositionInPattern }
        serviceJourneyEstimatedCalls {
          stopPositionInPattern
          actualArrivalTime
          actualDepartureTime
          expectedArrivalTime
          expectedDepartureTime
          quay { name latitude longitude }
        }
      }
    }
  }
}`;

function toTrip(p) {
  const transitLegs = p.legs.filter((l) => l.mode !== 'foot' && l.serviceJourney);
  const first = transitLegs[0];
  if (!first) return null;
  const call = first.fromEstimatedCall || {};
  const departs = call.expectedDepartureTime || first.expectedStartTime;
  const aimed = call.aimedDepartureTime || first.aimedStartTime;

  // Hvor langt har bussen kommet? Siste stopp med faktisk passeringstid.
  const calls = first.serviceJourneyEstimatedCalls || [];
  let lastCall = null;
  for (const c of calls) {
    if ((c.actualDepartureTime || c.actualArrivalTime) && (!lastCall || c.stopPositionInPattern > lastCall.stopPositionInPattern)) lastCall = c;
  }
  const lastPassed = lastCall ? lastCall.stopPositionInPattern : -1;
  const nextCall = lastCall ? calls.find((c) => c.stopPositionInPattern === lastPassed + 1) : null;
  const myPos = call.stopPositionInPattern;
  const myCall = calls.find((c) => c.stopPositionInPattern === myPos);
  const lastStop = lastCall?.quay?.latitude != null ? {
    name: lastCall.quay.name,
    lat: lastCall.quay.latitude,
    lon: lastCall.quay.longitude,
    at: lastCall.actualDepartureTime || lastCall.actualArrivalTime,
    left: Boolean(lastCall.actualDepartureTime),
  } : null;
  const nextStop = nextCall ? {
    name: nextCall.quay?.name,
    at: nextCall.expectedArrivalTime || nextCall.expectedDepartureTime,
  } : null;

  return {
    legs: p.legs,
    transitLegs,
    first,
    journeyId: first.serviceJourney.id,
    departs,
    aimed,
    arrives: p.expectedEndTime,
    realtime: Boolean(call.realtime ?? first.realtime),
    cancelled: Boolean(call.cancellation),
    delaySec: (new Date(departs) - new Date(aimed)) / 1000,
    stopsAway: myPos != null && lastPassed >= 0 ? myPos - lastPassed : null,
    departed: Boolean(myCall?.actualDepartureTime),
    lastStop,
    nextStop,
    myStop: myCall?.quay?.latitude != null ? { lat: myCall.quay.latitude, lon: myCall.quay.longitude } : null,
    myPos,
    lastPassed,
    // Holdeplassene på din egen tur, for hver etappe (fra påstigning til avstigning).
    tripStops: transitLegs.flatMap((l) => {
      const a = l.fromEstimatedCall?.stopPositionInPattern;
      const b = l.toEstimatedCall?.stopPositionInPattern;
      if (a == null || b == null) return [];
      return (l.serviceJourneyEstimatedCalls || [])
        .filter((c) => c.stopPositionInPattern >= a && c.stopPositionInPattern <= b && c.quay?.latitude != null)
        .map((c) => ({ ...c, role: c.stopPositionInPattern === a ? 'board' : c.stopPositionInPattern === b ? 'alight' : 'via' }));
    }),
    calls: calls.filter((c) => myPos == null || c.stopPositionInPattern <= myPos)
      .sort((a, b) => a.stopPositionInPattern - b.stopPositionInPattern),
    journeyShape: first.serviceJourney.pointsOnLink?.points || null,
    line: first.line?.publicCode ?? '?',
    destination: call.destinationDisplay?.frontText || first.toPlace.name,
  };
}

function trackedJourneys() {
  const s = new Set();
  for (const t of state.trips) for (const l of t.transitLegs) s.add(l.serviceJourney.id);
  return s;
}

function trackedLines() {
  const s = new Set();
  for (const t of state.trips) for (const l of t.transitLegs) if (l.line?.id) s.add(l.line.id);
  return s;
}

async function loadTrips() {
  if (!state.from || !state.to) return;
  const seq = ++state.requestSeq;
  if (!state.trips.length) setStatus('Henter avganger …');
  try {
    const data = await gql(JOURNEY_PLANNER, TRIP_QUERY, { from: state.from.id, to: state.to.id });
    if (seq !== state.requestSeq) return;
    state.trips = (data.trip?.tripPatterns || []).map(toTrip).filter(Boolean)
      .filter((t) => !t.departed || minutesUntil(t.departs) > -2);
    if (state.selectedJourney && !trackedJourneys().has(state.selectedJourney)) state.selectedJourney = null;
    setStatus(state.trips.length ? '' : 'Fant ingen avganger akkurat nå.');
    drawRoute();
    renderTrips();
    drawBuses();
    pollVehicles();
    checkAlarm();
  } catch (err) {
    if (seq === state.requestSeq) setStatus(`Klarte ikke å hente avganger (${err.message}). Prøver igjen om litt.`);
  }
}

function vehicleForJourney(journeyId) {
  for (const v of state.vehicles.values()) if (v.serviceJourney?.id === journeyId) return v;
  return null;
}

// Én kort setning om hvor bussen er akkurat nå.
function whereIsIt(t) {
  const who = vehicleWord(t.first.mode);
  if (t.cancelled) return { text: 'Innstilt', cls: 'late' };
  if (t.departed) return { text: `${who} har gått fra holdeplassen` };
  if (t.stopsAway === 0) return { text: `${who} er ved holdeplassen nå`, cls: 'ontime' };
  if (t.stopsAway > 0) return { text: `${who} er ${t.stopsAway} stopp unna` };
  if (vehicleForJourney(t.journeyId)) return { text: `${who} er på vei til startholdeplassen` };
  const p = plannedPosition(t);
  if (p && !p.started && p.stopsAway === 0) {
    return { text: `${who} starter her${t.realtime ? '' : ' (rutetid)'}` };
  }
  if (p && !p.started && p.stopsAway > 0) {
    return { text: `Starter fra ${p.name}${p.time ? ` kl. ${fmtTime(p.time)}` : ''}${t.realtime ? '' : ' (rutetid)'}` };
  }
  if (p && p.started && !t.realtime) return { text: `Etter rutetid: ${p.stopsAway} stopp unna` };
  return { text: t.realtime ? 'Ikke startet ennå' : 'Ingen sanntid ennå, viser rutetid' };
}

function renderNext() {
  const box = $('next');
  const t = state.trips.find((x) => !x.cancelled && !x.departed);
  if (!t) { box.hidden = true; return; }
  const who = vehicleWord(t.first.mode);
  const line = t.first.line?.publicCode ?? '';
  const m = minutesUntil(t.departs);
  const delay = t.realtime ? fmtDelay(t.delaySec) : null;
  box.replaceChildren(
    el('span', { class: 'badge big' }, line),
    el('div', {},
      el('div', { class: 'next-main' },
        m <= 0 ? `${who} går nå`
          : m < 60 ? `${who} er her om ${m} min`
          : `Neste går ${dayLabel(t.departs)}kl. ${fmtTime(t.departs)}`),
      el('div', { class: 'next-sub' },
        `kl. ${fmtTime(t.departs)}`,
        delay ? [' · ', el('span', { class: delay.cls }, delay.text)] : ''),
      el('div', { class: 'next-sub' }, whereIsIt(t).text),
    ),
  );
  box.hidden = false;
}

function renderTrips() {
  renderNext();
  const list = $('dep-list');
  list.replaceChildren(...state.trips.map((t) => {
    const leg = t.first;
    const id = t.journeyId;
    const transfers = t.transitLegs.length - 1;
    const delay = t.realtime && !t.cancelled ? fmtDelay(t.delaySec) : null;
    const changed = Math.abs(t.delaySec) >= 60;
    const where = whereIsIt(t);
    const gps = Boolean(vehicleForJourney(id));
    const estimated = !gps && !t.cancelled && Boolean(t.lastStop);

    return el('li', {
      class: `dep${state.selectedJourney === id ? ' active' : ''}${t.cancelled ? ' cancelled' : ''}`,
      tabindex: '0',
      onclick: () => selectJourney(id),
      onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectJourney(id); } },
    },
      el('div', { class: 'lines' }, t.transitLegs.map((l) => el('span', { class: 'badge' }, l.line?.publicCode ?? l.mode))),
      el('div', { class: 'where' },
        el('div', {}, leg.fromEstimatedCall?.destinationDisplay?.frontText || leg.toPlace.name),
        el('small', {}, `Fra ${leg.fromPlace.name}`, transfers > 0 ? ` · ${transfers} bytte` : '', ` · fremme ${fmtTime(t.arrives)}`),
      ),
      el('div', { class: 'time' },
        el('strong', { class: t.cancelled ? 'late' : null }, t.cancelled ? 'Innstilt' : fmtMinutes(t.departs)),
        el('small', {},
          fmtTime(t.departs),
          changed ? [' ', el('s', {}, fmtTime(t.aimed))] : ''),
      ),
      el('div', { class: 'bus-state' },
        gps ? el('span', { class: 'tag gps', title: 'Bussen sender GPS-posisjon' }, 'GPS')
          : estimated ? el('span', { class: 'tag est', title: 'Ingen GPS. Vist ved siste passerte holdeplass.' }, 'Omtrentlig')
          : !t.realtime && !t.cancelled ? el('span', { class: 'tag plan', title: 'Ingen sanntid ennå. Trykk for å se veien bussen kjører hit.' }, 'Rutetid')
          : '',
        el('span', { class: where.cls || null }, where.text),
        delay ? [' · ', el('span', { class: delay.cls }, delay.text)] : '',
        state.alarm?.journeyId === id ? [' ', el('span', { class: 'tag alarm' }, `🔔 ${state.alarm.minutes} min før`)] : '',
        t.lastStop && !t.departed
          ? el('div', {}, `Siste holdeplass: ${t.lastStop.name}`, t.lastStop.at ? ` (${fmtTime(t.lastStop.at)})` : '')
          : '',
      ),
      state.selectedJourney === id && !t.cancelled && !t.departed ? alarmControls(t) : '',
    );
  }));
}

function selectJourney(id) {
  state.selectedJourney = state.selectedJourney === id ? null : id;
  drawRoute();
  renderTrips();
  drawBuses();
  if (!state.selectedJourney) return;
  const bus = vehicleForJourney(state.selectedJourney);
  const m = busMarkers.get(bus ? bus.vehicleId : `est:${state.selectedJourney}`);
  const t = tripForJourney(state.selectedJourney);
  const path = t && approachPath(t);
  // Vis hele veien bussen har igjen til holdeplassen din, ellers bare bussen.
  // Detaljene står i listen; trykk på bussen for popup.
  if (path && path.length > 1) map.fitBounds(path, { padding: [40, 40], maxZoom: 15 });
  else if (m) map.setView(m.getLatLng(), Math.max(map.getZoom(), 14));
}

// ---------- Kjøretøyposisjoner ----------
const VEHICLE_FIELDS = `vehicleId line { lineRef publicCode } serviceJourney { id }
  lastUpdated location { latitude longitude } bearing delay occupancyStatus destinationName`;

function routeBox() {
  const lats = [state.from.lat, state.to.lat];
  const lons = [state.from.lon, state.to.lon];
  const pad = 0.03;
  const r = (n) => Math.round(n * 1e4) / 1e4;
  return {
    minLat: r(Math.min(...lats) - pad), maxLat: r(Math.max(...lats) + pad),
    minLon: r(Math.min(...lons) - pad * 2), maxLon: r(Math.max(...lons) + pad * 2),
  };
}

function isRelevant(v) {
  const sj = v.serviceJourney?.id;
  return (sj && trackedJourneys().has(sj)) || trackedLines().has(v.line?.lineRef);
}

function upsertVehicle(v) {
  if (!v || !v.location) return false;
  if (v.lastUpdated && Date.now() - new Date(v.lastUpdated) > MAX_VEHICLE_AGE_MS) return false;
  if (!isRelevant(v)) return false;
  state.vehicles.set(v.vehicleId, { ...v, seenAt: Date.now() });
  return true;
}

function forgetOldVehicles() {
  const now = Date.now();
  for (const [id, v] of state.vehicles) {
    if (now - v.seenAt > VEHICLE_FORGET_MS || !isRelevant(v)) state.vehicles.delete(id);
  }
}

async function pollVehicles() {
  if (!state.from || !state.to || !state.trips.length) return;
  const journeys = [...trackedJourneys()];
  const b = routeBox();
  // Hver av reisene våre (uansett hvor bussen er) + alle busser i området rundt ruten.
  const parts = journeys.map((id, i) => `j${i}: vehicles(serviceJourneyId: ${JSON.stringify(id)}) { ${VEHICLE_FIELDS} }`);
  parts.push(`area: vehicles(boundingBox: {minLat: ${b.minLat}, minLon: ${b.minLon}, maxLat: ${b.maxLat}, maxLon: ${b.maxLon}}) { ${VEHICLE_FIELDS} }`);
  try {
    const data = await gql(VEHICLES, `{ ${parts.join('\n')} }`);
    for (const list of Object.values(data || {})) for (const v of list || []) upsertVehicle(v);
    forgetOldVehicles();
    updateLiveBadge();
    drawBuses();
    renderTrips();
  } catch {
    updateLiveBadge(true);
  }
}

function schedulePoll() {
  clearTimeout(state.pollTimer);
  const ms = live.connected ? POLL_MS_LIVE : POLL_MS_FALLBACK;
  state.pollTimer = setTimeout(async () => {
    if (!document.hidden) await pollVehicles();
    schedulePoll();
  }, ms);
}

// ---------- Live-abonnement (GraphQL over WebSocket) ----------
const live = {
  ws: null,
  connected: false,
  subId: 0,
  activeSub: null,
  retry: 0,
  retryTimer: null,
};

function liveSend(msg) {
  if (live.ws && live.ws.readyState === WebSocket.OPEN) live.ws.send(JSON.stringify(msg));
}

function liveSubscribe() {
  if (!live.connected || !state.from || !state.to) return;
  if (live.activeSub) liveSend({ id: live.activeSub, type: 'complete' });
  const b = routeBox();
  live.activeSub = String(++live.subId);
  liveSend({
    id: live.activeSub,
    type: 'subscribe',
    payload: {
      query: `subscription { vehicles(boundingBox: {minLat: ${b.minLat}, minLon: ${b.minLon}, maxLat: ${b.maxLat}, maxLon: ${b.maxLon}}) { ${VEHICLE_FIELDS} } }`,
    },
  });
}

function liveConnect() {
  if (live.ws || document.hidden) return;
  let ws;
  try { ws = new WebSocket(VEHICLES_WS, 'graphql-transport-ws'); } catch { return liveRetry(); }
  live.ws = ws;
  ws.onopen = () => ws.send(JSON.stringify({ type: 'connection_init', payload: { 'ET-Client-Name': CLIENT_NAME } }));
  ws.onmessage = (e) => {
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    if (m.type === 'connection_ack') {
      live.connected = true;
      live.retry = 0;
      updateLiveBadge();
      liveSubscribe();
      schedulePoll();
    } else if (m.type === 'ping') {
      liveSend({ type: 'pong' });
    } else if (m.type === 'next' && m.id === live.activeSub) {
      const list = m.payload?.data?.vehicles || [];
      let changed = false;
      for (const v of list) changed = upsertVehicle(v) || changed;
      if (changed) scheduleRender();
    }
  };
  ws.onclose = () => {
    live.ws = null;
    live.activeSub = null;
    const wasConnected = live.connected;
    live.connected = false;
    updateLiveBadge();
    if (wasConnected) schedulePoll(); // tilbake til hyppig polling
    liveRetry();
  };
  ws.onerror = () => { try { ws.close(); } catch {} };
}

function liveRetry() {
  clearTimeout(live.retryTimer);
  if (document.hidden) return;
  const delay = Math.min(60000, 2000 * 2 ** live.retry++);
  live.retryTimer = setTimeout(liveConnect, delay);
}

function liveDisconnect() {
  clearTimeout(live.retryTimer);
  if (live.ws) { live.ws.onclose = null; live.ws.close(); }
  live.ws = null;
  live.connected = false;
  live.activeSub = null;
}

function updateLiveBadge(error) {
  const badge = $('live');
  if (error && !live.connected) { badge.hidden = true; return; }
  badge.hidden = !state.trips.length;
  badge.textContent = live.connected ? '● Live' : '● Oppdateres hvert 5. s';
  badge.title = live.connected ? 'Posisjonene kommer fortløpende fra Entur' : 'Live-tilkoblingen er nede, henter posisjoner hvert 5. sekund';
}

// ---------- Flyt ----------
function routeChanged() {
  drawStops();
  state.trips = [];
  state.vehicles = new Map();
  state.selectedJourney = null;
  routeLayer.clearLayers();
  $('dep-list').replaceChildren();
  $('next').hidden = true;
  drawBuses();
  renderFavs();
  if (state.from && state.to) {
    saveRoute();
    loadTrips();
    clearInterval(state.tripsTimer);
    state.tripsTimer = setInterval(() => { if (!document.hidden || state.alarm) loadTrips(); }, TRIPS_REFRESH_MS);
    schedulePoll();
    if (live.connected) liveSubscribe(); else liveConnect();
  } else {
    setStatus('Velg Fra og Til for å se avganger og bussene på kartet.');
  }
}

// ---------- Favoritter ----------
const FAV_KEY = 'buss-rally:favs';
const MAX_FAVS = 8;

function loadFavs() {
  try { const f = JSON.parse(localStorage.getItem(FAV_KEY)); return Array.isArray(f) ? f : []; } catch { return []; }
}
function saveFavs(favs) { try { localStorage.setItem(FAV_KEY, JSON.stringify(favs)); } catch {} }
const sameRoute = (f) => f.from?.id === state.from?.id && f.to?.id === state.to?.id;

function renderFavs() {
  const favs = loadFavs();
  const isFav = favs.some(sameRoute);
  const btn = $('fav-toggle');
  btn.textContent = isFav ? '★ Favoritt' : '☆ Lagre';
  btn.setAttribute('aria-pressed', String(isFav));
  btn.title = isFav ? 'Fjern strekningen fra favorittene' : 'Lagre strekningen som favoritt';
  btn.disabled = !(state.from && state.to);
  $('fav-list').replaceChildren(...favs.map((f, i) => el('span', { class: `fav-chip${sameRoute(f) ? ' on' : ''}` },
    el('button', { type: 'button', class: 'fav-go', title: `${f.from.name} → ${f.to.name}`,
      onclick: () => openFav(f) }, `${f.from.name} → ${f.to.name}`),
    el('button', { type: 'button', class: 'fav-del', 'aria-label': `Fjern ${f.from.name} → ${f.to.name}`,
      onclick: () => { const all = loadFavs(); all.splice(i, 1); saveFavs(all); renderFavs(); } }, '×'),
  )));
}

function openFav(f) {
  state.from = f.from;
  state.to = f.to;
  $('from').value = f.from.name;
  $('to').value = f.to.name;
  routeChanged();
}

$('fav-toggle').addEventListener('click', () => {
  if (!state.from || !state.to) return;
  let favs = loadFavs();
  if (favs.some(sameRoute)) favs = favs.filter((f) => !sameRoute(f));
  else favs = [{ from: state.from, to: state.to }, ...favs].slice(0, MAX_FAVS);
  saveFavs(favs);
  renderFavs();
  toast(favs.some(sameRoute) ? 'Lagret som favoritt' : 'Fjernet fra favorittene');
});

// ---------- Kort melding nederst på skjermen ----------
let toastTimer = null;
function toast(text) {
  let t = document.getElementById('toast');
  if (!t) { t = el('div', { id: 'toast', class: 'toast', role: 'status', 'aria-live': 'polite' }); document.body.append(t); }
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 5000);
}

// ---------- Varsel før bussen går ----------
// Virker mens appen er åpen eller nylig lagt i bakgrunnen (telefonen kan sette den på pause etter en stund).
const ALARM_KEY = 'buss-rally:alarm';
state.alarm = (() => { try { return JSON.parse(localStorage.getItem(ALARM_KEY)); } catch { return null; } })();
function saveAlarm() { try { localStorage.setItem(ALARM_KEY, JSON.stringify(state.alarm)); } catch {} }

function alarmControls(t) {
  const current = state.alarm?.journeyId === t.journeyId ? state.alarm.minutes : 0;
  const denied = 'Notification' in window && Notification.permission === 'denied';
  return el('div', { class: 'alarm-row', onclick: (e) => e.stopPropagation(), onkeydown: (e) => e.stopPropagation() },
    el('span', { class: 'alarm-label' }, '🔔 Varsle meg'),
    [0, 2, 5, 10].map((m) => el('button', {
      type: 'button', class: `alarm-opt${m === current ? ' on' : ''}`, 'aria-pressed': String(m === current),
      onclick: () => setAlarm(t, m),
    }, m === 0 ? 'Av' : `${m} min før`)),
    denied ? el('small', { class: 'alarm-note' }, 'Varsler er blokkert i nettleseren. Du får beskjed i appen i stedet.') : '',
  );
}

async function setAlarm(t, minutes) {
  if (!minutes) {
    state.alarm = null; saveAlarm(); renderTrips();
    toast('Varselet er slått av');
    return;
  }
  if ('Notification' in window && Notification.permission === 'default') {
    try { await Notification.requestPermission(); } catch {}
  }
  state.alarm = { journeyId: t.journeyId, minutes, line: t.line, from: state.from?.name, set: Date.now() };
  saveAlarm();
  renderTrips();
  toast(`Du får varsel ${minutes} min før linje ${t.line} går (kl. ${fmtTime(t.departs)})`);
  checkAlarm();
}

function checkAlarm() {
  const a = state.alarm;
  if (!a) return;
  const t = tripForJourney(a.journeyId);
  if (!t) {
    if (Date.now() - a.set > 3 * 3600e3) { state.alarm = null; saveAlarm(); } // gammelt varsel
    return;
  }
  const done = () => { state.alarm = null; saveAlarm(); renderTrips(); };
  if (t.cancelled) {
    notify(`Linje ${a.line} er innstilt`, `Avgangen fra ${a.from} kl. ${fmtTime(t.aimed)} går ikke.`);
    return done();
  }
  const m = minutesUntil(t.departs);
  if (m > a.minutes) return;
  const delay = t.realtime ? fmtDelay(t.delaySec) : null;
  notify(m <= 0 ? `Linje ${a.line} går nå` : `Linje ${a.line} går om ${m} min`,
    `Fra ${a.from} kl. ${fmtTime(t.departs)}${delay && delay.cls === 'late' ? ` (${delay.text})` : ''}. ${whereIsIt(t).text}.`);
  done();
}

async function notify(title, body) {
  toast(`${title}. ${body}`);
  try { navigator.vibrate?.([200, 100, 200]); } catch {}
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  const opts = { body, icon: 'icons/icon-192.png', badge: 'icons/icon-192.png', tag: 'buss-rally-alarm', renotify: true };
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    if (reg) { await reg.showNotification(title, opts); return; }
  } catch {}
  try { new Notification(title, opts); } catch {}
}

// ---------- Installer som app (PWA) ----------
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => { navigator.serviceWorker.register('sw.js').catch(() => {}); });
}
let installPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installPrompt = e;
  $('install').hidden = false;
});
$('install').addEventListener('click', async () => {
  if (!installPrompt) return;
  installPrompt.prompt();
  try { await installPrompt.userChoice; } catch {}
  installPrompt = null;
  $('install').hidden = true;
});
window.addEventListener('appinstalled', () => { $('install').hidden = true; toast('Buss-rally er installert'); });

// ---------- Tema: Auto (følger telefonen) → Mørk → Lys ----------
const THEMES = ['auto', 'dark', 'light'];
const THEME_LABEL = { auto: '◐ Auto', dark: '☾ Mørk', light: '☀ Lys' };
const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');

function currentTheme() {
  let t = 'auto';
  try { t = localStorage.getItem('buss-rally:theme') || 'auto'; } catch {}
  return THEMES.includes(t) ? t : 'auto';
}

function applyTheme(t) {
  if (t === 'auto') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = t;
  const dark = t === 'dark' || (t === 'auto' && darkQuery.matches);
  document.querySelector('meta[name="theme-color"]').setAttribute('content', dark ? '#172120' : '#0f5c4d');
  const btn = $('theme');
  btn.textContent = THEME_LABEL[t];
  btn.title = t === 'auto' ? 'Følger telefonens innstilling. Trykk for å bytte.' : 'Trykk for å bytte tema';
  drawRoute(); // rutelinjen bruker temafarge
}

$('theme').addEventListener('click', () => {
  const next = THEMES[(THEMES.indexOf(currentTheme()) + 1) % THEMES.length];
  try { localStorage.setItem('buss-rally:theme', next); } catch {}
  applyTheme(next);
});
darkQuery.addEventListener('change', () => { if (currentTheme() === 'auto') applyTheme('auto'); });
applyTheme(currentTheme());

setupAutocomplete('from', 'from-list', (s) => { state.from = s; routeChanged(); if (!state.to) $('to').focus(); });
setupAutocomplete('to', 'to-list', (s) => { state.to = s; routeChanged(); });

$('swap').addEventListener('click', () => {
  [state.from, state.to] = [state.to, state.from];
  $('from').value = state.from?.name ?? '';
  $('to').value = state.to?.name ?? '';
  routeChanged();
});

// Spar batteri: koble fra når appen ligger i bakgrunnen, og hent alt på nytt når du kommer tilbake.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { liveDisconnect(); updateLiveBadge(); return; }
  if (state.from && state.to) { loadTrips(); liveConnect(); schedulePoll(); }
});

// Oppdater nedtellingen hvert 15. sekund uten å hente på nytt.
setInterval(() => { checkAlarm(); if (state.trips.length && !document.hidden) renderTrips(); }, 15000);

// Start med sist brukte strekning, ellers Fredrikstad → Sarpsborg som eksempel.
const initial = loadRoute() || DEFAULT_ROUTE;
state.from = initial.from;
state.to = initial.to;
$('from').value = state.from.name;
$('to').value = state.to.name;
routeChanged();
