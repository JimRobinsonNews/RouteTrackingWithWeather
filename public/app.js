// Meteomatics Route Planner (BETA) — Developed by JRobinson
'use strict';
const $ = (s) => document.querySelector(s);
const C = { turq: '#40E0D0', yellow: '#FFF374', orange: '#FF6C55', blue: '#003652', blue2: '#08647E', gray: '#D1DFDB' };
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};

// ---------------------------------------------------------------- triggers
// val(p, rule) -> number|bool. weight = how much a hit counts toward route risk.
const xwind = (p) => {
  const w = Math.max(p.wind ?? 0, p.gust ?? 0);
  return p.dir == null ? 0 : w * Math.abs(Math.sin(((p.dir - p.brg) * Math.PI) / 180));
};
const RULES = [
  { id: 'wind', label: 'Wind / gusts', hint: 'Sustained or gust', unit: 'mph', value: 25, on: true, w: 2, val: (p) => Math.max(p.wind ?? 0, p.gust ?? 0), fmt: (v) => `${Math.round(v)} mph wind` },
  { id: 'precip', label: 'Heavy rain', hint: '1-hour precipitation', unit: 'in/h', value: 0.5, on: true, w: 2, val: (p) => p.precip ?? 0, fmt: (v) => `${v.toFixed(2)} in/h precip` },
  { id: 'ice', label: 'Icing possible', hint: 'Freezing rain, or precip at ≤ 32°F', bool: true, on: true, w: 3, val: (p) => (p.fr > 0 || ((p.temp ?? 99) <= 32 && (p.precip ?? 0) >= 0.01)) ? 1 : 0, fmt: () => 'Icing possible' },
  { id: 'snow', label: 'Heavy fresh snow', hint: 'Snowfall rate', unit: 'in/h', value: 0.5, on: true, w: 2, val: (p) => p.snow ?? 0, fmt: (v) => `${v.toFixed(1)} in/h snow` },
  { id: 'flood', label: 'Flooding risk', hint: '1-hour rain over highways', unit: 'in/h', value: 1, on: true, w: 3, val: (p) => p.precip ?? 0, fmt: (v) => `${v.toFixed(2)} in/h — flood risk` },
  { id: 'ts', label: 'Thunderstorms', hint: 'Probability', unit: '%', value: 40, on: true, w: 2, val: (p) => p.ts ?? 0, fmt: (v) => `${Math.round(v)}% thunderstorm` },
  { id: 'xw', label: 'Crosswind', hint: 'High-profile vehicles', unit: 'mph', value: 20, on: true, w: 1, val: xwind, fmt: (v) => `${Math.round(v)} mph crosswind` },
  { id: 'vis', label: 'Low visibility', hint: 'Fog / heavy precip', unit: 'mi ≤', value: 1, on: true, w: 2, below: true, val: (p) => p.vis ?? 99, fmt: (v) => `${v.toFixed(1)} mi visibility` },
  { id: 'cold', label: 'Hard freeze', hint: 'Air temperature', unit: '°F ≤', value: 20, on: false, w: 1, below: true, val: (p) => p.temp ?? 99, fmt: (v) => `${Math.round(v)}°F` },
];
const saved = store.get('mm_rules', {});
RULES.forEach((r) => { const s = saved[r.id]; if (s) { r.on = s.on; if (!r.bool) r.value = s.value; } });
const saveRules = () => store.set('mm_rules', Object.fromEntries(RULES.map((r) => [r.id, { on: r.on, value: r.value }])));

// 0 clear, 1 near-trigger, 2 triggered
function ruleState(r, p) {
  const v = r.val(p);
  if (r.bool) return { s: v ? 2 : 0, v };
  if (r.below) return { s: v <= r.value ? 2 : v <= r.value * 1.25 ? 1 : 0, v };
  return { s: v >= r.value ? 2 : v >= r.value * 0.75 ? 1 : 0, v };
}

function evaluate(route) {
  const step = route.step_mi;
  let score = 0;
  route.samples.forEach((p) => {
    p.hits = []; p.near = []; let st = 0;
    for (const r of RULES) {
      if (!r.on) continue;
      const x = ruleState(r, p);
      if (x.s === 2) { p.hits.push({ r, v: x.v }); st = 2; score += r.w * step; }
      else if (x.s === 1) { p.near.push({ r, v: x.v }); st = Math.max(st, 1); score += r.w * step * 0.2; }
    }
    p.state = st; p.wet = (p.precip ?? 0) >= 0.01 || (p.snow ?? 0) >= 0.05;
  });
  route.wetMi = route.samples.filter((p) => p.wet).length * step;
  route.hazardMi = route.samples.filter((p) => p.state === 2).length * step;
  const act = (route.alerts || []).filter((a) => a.hits.some((h) => h.active));
  const aw = { warning: 120, watch: 60, advisory: 20 };
  const alertScore = act.reduce((s, a) => s + aw[a.kind], 0);
  route.activeAlerts = act;
  route.risk = (score + alertScore) / 10;
  // events: contiguous triggered runs per rule
  const ev = [];
  for (const r of RULES.filter((r) => r.on)) {
    let cur = null;
    route.samples.forEach((p, i) => {
      const h = p.hits.find((h) => h.r === r);
      if (h) {
        if (!cur) { cur = { r, i0: i, i1: i, peak: h.v, pi: i }; ev.push(cur); }
        cur.i1 = i;
        if (r.below ? h.v < cur.peak : h.v > cur.peak) { cur.peak = h.v; cur.pi = i; }
      } else cur = null;
    });
  }
  route.events = ev.sort((a, b) => b.r.w - a.r.w || a.i0 - b.i0);
  route.byRule = {};
  ev.forEach((e) => { route.byRule[e.r.id] = (route.byRule[e.r.id] || 0) + (e.i1 - e.i0 + 1) * step; });
}

// ---------------------------------------------------------------- map
const map = L.map('map', { zoomControl: false, preferCanvas: true }).setView([39.5, -98.5], 5);
L.control.zoom({ position: 'bottomright' }).addTo(map);
map.createPane('base').style.zIndex = 200; map.createPane('wx').style.zIndex = 300; map.createPane('labels').style.zIndex = 650;
map.getPane('labels').style.pointerEvents = 'none';
// Basemap: OpenStreetMap raster, darkened + desaturated via CSS so roadways pop. Swap URL for Stadia/MapTiler dark styles in production.
L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { pane: 'base', className: 'basemap', subdomains: 'abc', maxZoom: 18, attribution: '© OpenStreetMap contributors' }).addTo(map);
const radar = L.tileLayer('https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0/nexrad-n0q-900913/{z}/{x}/{y}.png', { pane: 'wx', opacity: .7, attribution: 'NEXRAD: Iowa Env. Mesonet' });
const clouds = L.tileLayer('https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/GOES-East_ABI_Band13_Clean_Infrared/default/GoogleMapsCompatible_Level6/{z}/{y}/{x}.png', { pane: 'wx', opacity: .55, maxNativeZoom: 6, attribution: 'GOES-East: NASA GIBS' });
const precip = L.tileLayer('/api/wms/{z}/{x}/{y}.png', { pane: 'wx', opacity: .8, attribution: 'Precip: Meteomatics' });
const routeLayer = L.layerGroup().addTo(map), alertLayer = L.layerGroup().addTo(map), pinLayer = L.layerGroup().addTo(map);
let cursorMarker = null;
const toggleLayer = (id, layer) => $(id).addEventListener('change', (e) => (e.target.checked ? layer.addTo(map) : map.removeLayer(layer)));
precip.addTo(map); toggleLayer('#lyPrecip', precip); toggleLayer('#lyRadar', radar); toggleLayer('#lyCloud', clouds);
$('#lyAlerts').addEventListener('change', (e) => (e.target.checked ? alertLayer.addTo(map) : map.removeLayer(alertLayer)));

// ---------------------------------------------------------------- state & inputs
const state = { validH: 0, from: null, to: null, depart: 0, vehicle: 'truck', data: null, sel: 0, order: [], metric: 'wind' };
const EXAMPLES = [
  ['Salt Lake City → Denver', { label: 'Salt Lake City, Utah', lat: 40.7608, lon: -111.891 }, { label: 'Denver, Colorado', lat: 39.7392, lon: -104.9903 }],
  ['Dallas → Atlanta', { label: 'Dallas, Texas', lat: 32.7767, lon: -96.797 }, { label: 'Atlanta, Georgia', lat: 33.749, lon: -84.388 }],
  ['Minneapolis → Kansas City', { label: 'Minneapolis, Minnesota', lat: 44.9778, lon: -93.265 }, { label: 'Kansas City, Missouri', lat: 39.0997, lon: -94.5786 }],
  ['Seattle → Boise', { label: 'Seattle, Washington', lat: 47.6062, lon: -122.3321 }, { label: 'Boise, Idaho', lat: 43.615, lon: -116.2023 }],
];
EXAMPLES.forEach(([t, a, b]) => {
  const el = document.createElement('button'); el.textContent = t;
  el.onclick = () => { setPlace('from', a); setPlace('to', b); plan(); };
  $('#examples').append(el);
});
function setPlace(which, p) { state[which] = p; $('#' + which).value = p.label.split(',').slice(0, 2).join(','); $('#' + (which === 'from' ? 'sugFrom' : 'sugTo')).innerHTML = ''; }
function autocomplete(which) {
  const input = $('#' + which), ul = $('#' + (which === 'from' ? 'sugFrom' : 'sugTo')); let t;
  input.addEventListener('input', () => {
    state[which] = null; clearTimeout(t);
    t = setTimeout(async () => {
      try {
        const r = await (await fetch('/api/geocode?q=' + encodeURIComponent(input.value))).json();
        ul.innerHTML = '';
        r.forEach((x) => { const li = document.createElement('li'); li.textContent = x.label; li.onclick = () => setPlace(which, x); ul.append(li); });
      } catch {}
    }, 320);
  });
  input.addEventListener('blur', () => setTimeout(() => (ul.innerHTML = ''), 200));
}
autocomplete('from'); autocomplete('to');
$('#departSeg').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  document.querySelectorAll('#departSeg button').forEach((x) => x.classList.toggle('on', x === b)); state.depart = +b.dataset.h;
  setValid(state.depart);
  if (state.from && state.to) plan(); // re-run forecast for the new departure
});
let truck = null, vtTimer;
function validTime() { return new Date(Math.floor((Date.now() + state.validH * 3600e3) / 3600e3) * 3600e3); }
function setValid(h, fromSlider) {
  state.validH = h; $('#vt').value = h;
  const t = new Date(Date.now() + h * 3600e3);
  $('#vtLabel').textContent = (h === 0 ? 'Now · ' : `+${h}h · `) + t.toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });
  clearTimeout(vtTimer); vtTimer = setTimeout(() => precip.setUrl(`/api/wms/{z}/{x}/{y}.png?t=${encodeURIComponent(validTime().toISOString())}`), fromSlider ? 200 : 0);
  syncLive(); placeTruck();
}
function placeTruck() {
  if (truck) { map.removeLayer(truck); truck = null; }
  if (!state.data) return;
  const r = state.data.routes[state.sel], tv = Date.now() + state.validH * 3600e3;
  const t0 = Date.parse(r.samples[0].t), tN = Date.parse(r.samples.at(-1).t);
  if (tv < t0 - 1800e3 || tv > tN + 1800e3) return;
  let best = r.samples[0]; for (const p of r.samples) if (Math.abs(Date.parse(p.t) - tv) < Math.abs(Date.parse(best.t) - tv)) best = p;
  truck = L.marker([best.lat, best.lon], { icon: L.divIcon({ className: '', html: '<div class="truck"></div>', iconSize: [16, 16] }), interactive: false, zIndexOffset: 900 }).addTo(map);
}
$('#vt').addEventListener('input', (e) => setValid(+e.target.value, true));
function syncLive() {
  const later = state.validH > 0;
  for (const [id, layer] of [['#lyRadar', radar], ['#lyCloud', clouds]]) {
    const el = $(id); if (later && el.checked) { el.checked = false; map.removeLayer(layer); }
    el.disabled = later; el.closest('label').style.opacity = later ? .4 : 1;
  }
  $('#liveNote').textContent = later ? 'Radar & clouds are live-only. The precip forecast and the route colors both use the time you reach each spot; the dot shows where you are at the selected time.' : 'Radar & clouds show right now. Drag the slider to see forecast precip later.';
}
$('#vehicle').addEventListener('change', (e) => { state.vehicle = e.target.value; if (state.from && state.to) plan(); });
$('#go').addEventListener('click', plan);
$('#grab').addEventListener('click', () => $('#panel').classList.toggle('open'));
fetch('/api/config').then((r) => r.json()).then((c) => {
  const b = $('#modeBadge');
  if (c.mode !== 'live') { b.hidden = false; b.textContent = 'DEMO DATA'; } else b.hidden = true;
});

const modelName = (m) => ({ 'mm-us1k': 'US1k', mix: 'Mix', demo: 'Demo', 'mm-us1k+mix': 'US1k / Mix' }[m] || m);
function status(msg, err) { const s = $('#status'); s.hidden = !msg; s.textContent = msg || ''; s.classList.toggle('err', !!err); }

let planning = false, pending = false;
async function plan() {
  if (planning) { pending = true; return; } planning = true;
  if (!state.from || !state.to) return status('Pick a start and destination from the suggestions (or tap an example).', true);
  $('#go').disabled = true; status('Routing and pulling forecast along the route…');
  try {
    const departISO = new Date(Date.now() + state.depart * 3600e3).toISOString();
    const r = await fetch('/api/plan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ from: state.from, to: state.to, depart: departISO, vehicle: state.vehicle }) });
    const j = await r.json(); if (!r.ok) throw new Error(j.error || 'Request failed');
    state.data = j; $('#modelName').textContent = modelName(j.model);
    status('');
    $('#results').hidden = false; render(true);
    $('#panel').scrollTo({ top: 0, behavior: 'smooth' });
  } catch (e) { status(e.message, true); } finally { $('#go').disabled = false; planning = false; if (pending) { pending = false; plan(); } }
}

// ---------------------------------------------------------------- render
const fmtDur = (s) => { const h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60); return h ? `${h} h ${m} min` : `${m} min`; };
const fmtTime = (iso) => new Date(iso).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });
const rLabel = (risk) => (risk < 2 ? ['Low', ''] : risk < 8 ? ['Moderate', 'mod'] : ['High', 'hi']);

function render(fit) {
  const d = state.data; if (!d) return;
  d.routes.forEach(evaluate);
  const base = Math.min(...d.routes.map((r) => r.duration_s));
  state.order = d.routes.map((_, i) => i).sort((a, b) => (d.routes[a].risk + (d.routes[a].duration_s - base) / 60 * 0.05) - (d.routes[b].risk + (d.routes[b].duration_s - base) / 60 * 0.05));
  if (fit) state.sel = state.order[0];
  renderCards(); renderWhy(); renderMap(fit); placeTruck(); renderHazards(); renderSteps(); renderAlerts(); renderMetricTabs(); drawChart();
}

function renderCards() {
  const d = state.data; $('#routeCards').innerHTML = `<div class="m2" style="padding:0 4px 8px">Departing <b>${fmtTime(d.departure)}</b> · Model: ${modelName(d.model)}</div>`;
  state.order.forEach((i, rank) => {
    const r = d.routes[i], [lbl, cls] = rLabel(r.risk);
    const arr = new Date(d.routes[i].samples.at(-1).t);
    const el = document.createElement('div'); el.className = 'rc' + (i === state.sel ? ' sel' : '');
    const pills = Object.entries(r.byRule).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([id, mi]) => `<span class="pill hit">${RULES.find((x) => x.id === id).label} · ${Math.round(mi)} mi</span>`);
    if (r.wetMi > 0) pills.push(`<span class="pill wet">Rain/snow · ${Math.round(r.wetMi)} mi</span>`);
    if (r.activeAlerts.length) pills.push(`<span class="pill watch">${r.activeAlerts.length} NWS alert${r.activeAlerts.length > 1 ? 's' : ''}</span>`);
    el.innerHTML = `<div class="top"><span class="eta">${fmtDur(r.duration_s)}</span><span class="sub">${Math.round(r.distance_mi)} mi · arrive ${arr.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</span><span class="tag ${rank === 0 ? 'best' : ''}">${rank === 0 ? 'Recommended' : 'Alternative'}</span></div>
      <div class="pills">${pills.join('') || '<span class="pill ok">No triggers met along route</span>'}</div>
      <div class="meter" title="Weather risk: ${lbl}"><i class="${cls}" style="width:${Math.max(4, Math.min(100, r.risk * 4))}%"></i></div>`;
    el.onclick = () => { state.sel = i; render(false); };
    $('#routeCards').append(el);
  });
}
function renderWhy() {
  const d = state.data, [a, b] = state.order.map((i) => d.routes[i]), el = $('#whyCard');
  if (!b) { el.innerHTML = 'Only one practical route found for this trip.'; return; }
  const dm = Math.round((a.duration_s - b.duration_s) / 60), dh = Math.round(b.hazardMi - a.hazardMi);
  const t = (m) => (m === 0 ? 'the same time' : m > 0 ? `${Math.abs(m)} min longer` : `${Math.abs(m)} min shorter`);
  if (a.hazardMi === 0 && b.hazardMi === 0 && !a.activeAlerts.length && !b.activeAlerts.length) el.innerHTML = `Both routes are <b>clear</b> of your triggers. Recommended is the fastest — ${t(dm)} than the alternative.`;
  else if (Math.abs(b.risk - a.risk) < 0.5) el.innerHTML = `Both routes look similar on weather. <b>Recommended</b> is ${t(dm)} than the alternative.`;
  else el.innerHTML = `<b>Recommended</b> route has ${dh > 0 ? `<b>${dh} fewer miles</b> of trigger conditions` : 'lower combined weather risk'}${a.activeAlerts.length < b.activeAlerts.length ? ' and fewer NWS alerts' : ''}, and takes ${t(dm)} than the alternative.`;
}

function sliceGeom(g, a, b) {
  const out = []; let i = 0;
  while (i < g.length - 1 && g[i + 1][2] < a) i++;
  const lerp = (p, q, m) => { const f = (m - p[2]) / ((q[2] - p[2]) || 1); return [p[0] + (q[0] - p[0]) * f, p[1] + (q[1] - p[1]) * f]; };
  out.push(g[i + 1] ? lerp(g[i], g[i + 1], a) : [g[i][0], g[i][1]]);
  for (let k = i + 1; k < g.length && g[k][2] < b; k++) out.push([g[k][0], g[k][1]]);
  const j = out.length; let e = i; while (e < g.length - 1 && g[e + 1][2] < b) e++;
  out.push(g[e + 1] ? lerp(g[e], g[e + 1], b) : [g[e][0], g[e][1]]);
  return out;
}
const stateColor = ['#40E0D0', '#FFF374', '#FF6C55', '#3FA7C4']; // 3 = rain/snow present, below triggers
const skey = (p) => (p.state > 0 ? p.state : p.wet ? 3 : 0);

function renderMap(fit) {
  const d = state.data; routeLayer.clearLayers(); alertLayer.clearLayers(); pinLayer.clearLayers();
  const order = [...state.order].reverse().sort((a, b) => (a === state.sel) - (b === state.sel)); // selected on top
  order.forEach((i) => {
    const r = d.routes[i], sel = i === state.sel;
    const click = () => { state.sel = i; render(false); };
    if (!sel) {
      L.polyline(r.geometry.map((p) => [p[0], p[1]]), { color: '#000', weight: 9, opacity: .55, lineCap: 'round' }).addTo(routeLayer);
      L.polyline(r.geometry.map((p) => [p[0], p[1]]), { color: C.gray, weight: 5, opacity: .75, dashArray: '2 9', lineCap: 'round' }).on('click', click).addTo(routeLayer);
      return;
    }
    L.polyline(r.geometry.map((p) => [p[0], p[1]]), { color: '#001a29', weight: 11, opacity: .9, lineCap: 'round', lineJoin: 'round' }).addTo(routeLayer);
    const s = r.samples, half = r.step_mi / 2; let runStart = 0;
    for (let k = 1; k <= s.length; k++) {
      if (k === s.length || skey(s[k]) !== skey(s[runStart])) {
        const a = k === 1 || runStart === 0 ? 0 : s[runStart].mi - half, b = k === s.length ? s[k - 1].mi : s[k - 1].mi + half;
        L.polyline(sliceGeom(r.geometry, a, b), { color: stateColor[skey(s[runStart])], weight: 6, opacity: 1, lineCap: 'butt', lineJoin: 'round' }).on('click', (e) => popupAt(r, e.latlng)).addTo(routeLayer);
        runStart = k;
      }
    }
    // alert markers
    r.alerts.forEach((a) => {
      const h = a.hits.find((x) => x.active) || a.hits[0];
      const cls = a.kind === 'warning' ? '' : a.kind === 'watch' ? 'watch' : 'adv';
      const m = L.marker([h.lat, h.lon], { icon: L.divIcon({ className: '', html: `<div class="ap ${cls}">!</div>`, iconSize: [24, 24] }) });
      m.bindPopup(alertPopup(a)); m.addTo(alertLayer);
    });
  });
  const r = d.routes[state.sel];
  L.marker([r.geometry[0][0], r.geometry[0][1]], { icon: L.divIcon({ className: '', html: '<div class="pin a">A</div>', iconSize: [22, 22] }) }).addTo(pinLayer);
  const last = r.geometry.at(-1);
  L.marker([last[0], last[1]], { icon: L.divIcon({ className: '', html: '<div class="pin b">B</div>', iconSize: [22, 22] }) }).addTo(pinLayer);
  if (fit) map.fitBounds(L.latLngBounds(d.routes.flatMap((x) => x.geometry.filter((_, i) => i % 20 === 0).map((p) => [p[0], p[1]]))), { paddingTopLeft: window.innerWidth > 720 ? [430, 40] : [20, 20], paddingBottomRight: [30, window.innerWidth > 720 ? 40 : window.innerHeight * .6] });
}

function condLines(p) {
  const f = (v, u, dp = 0) => (v == null ? '–' : `${v.toFixed(dp)}${u}`);
  return `<b>${fmtTime(p.t)}</b> · mile ${Math.round(p.mi)}<br>
    Temp ${f(p.temp, '°F')} · Wind ${f(p.wind, '')}/${f(p.gust, '')} mph<br>
    Precip ${f(p.precip, ' in/h', 2)} · Snow ${f(p.snow, ' in/h', 1)}<br>
    T-storm ${f(p.ts, '%')} · Vis ${f(p.vis, ' mi', 1)}${p.fr > 0 ? '<br><b>Freezing rain possible</b>' : ''}
    ${p.hits.length ? '<br><b style="color:#c4361f">' + p.hits.map((h) => h.r.label).join(', ') + '</b>' : ''}`;
}
function nearest(r, latlng) {
  let best = r.samples[0], bd = 1e9;
  for (const p of r.samples) { const dd = (p.lat - latlng.lat) ** 2 + ((p.lon - latlng.lng) * Math.cos(p.lat * Math.PI / 180)) ** 2; if (dd < bd) { bd = dd; best = p; } }
  return best;
}
function popupAt(r, latlng) { const p = nearest(r, latlng); L.popup().setLatLng([p.lat, p.lon]).setContent(condLines(p)).openOn(map); }
function alertPopup(a) {
  const h = a.hits[0];
  return `<b>${a.event}</b><br>${a.headline || ''}<br><span style="color:#5d7482">${a.areaDesc?.slice(0, 120) || ''}</span><br>Near mile ${Math.round(h.mi)}`;
}

function renderHazards() {
  const r = state.data.routes[state.sel], ul = $('#hazards'); ul.innerHTML = '';
  if (!r.events.length) { ul.innerHTML = '<li class="empty">Nothing on this route meets your triggers.</li>'; return; }
  r.events.slice(0, 12).forEach((e) => {
    const p0 = r.samples[e.i0], p1 = r.samples[e.i1], pk = r.samples[e.pi];
    const li = document.createElement('li');
    li.innerHTML = `<div class="ic ${e.r.w < 3 ? '' : ''}">${e.r.label[0]}</div><div><span class="k">${e.r.label}</span> — ${e.r.fmt(e.peak)} peak<div class="m">Miles ${Math.round(p0.mi)}–${Math.round(p1.mi)} · ${fmtTime(p0.t)}${e.i1 > e.i0 ? ' → ' + new Date(p1.t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : ''}</div></div>`;
    li.onclick = () => { map.flyTo([pk.lat, pk.lon], Math.max(map.getZoom(), 8), { duration: .6 }); L.popup().setLatLng([pk.lat, pk.lon]).setContent(condLines(pk)).openOn(map); };
    ul.append(li);
  });
}
const ARROW = { left: '↰', right: '↱', 'slight left': '↖', 'slight right': '↗', 'sharp left': '↺', 'sharp right': '↻', uturn: '↶', straight: '↑' };
function renderSteps() {
  const r = state.data.routes[state.sel], ul = $('#steps'); ul.innerHTML = '';
  const t0 = Date.parse(r.samples[0].t), tN = Date.parse(r.samples.at(-1).t);
  $('#dirSummary').textContent = `${r.steps.length} steps`;
  r.steps.forEach((st) => {
    const eta = new Date(t0 + ((tN - t0) * st.mi) / (r.distance_mi || 1));
    const p = nearest(r, { lat: st.lat, lng: st.lon });
    const flags = p.hits.map((h) => h.r.label).slice(0, 2).join(', ');
    const icon = st.type === 'arrive' ? '⚑' : st.type === 'depart' ? '●' : ARROW[st.mod] || '↑';
    const li = document.createElement('li');
    li.innerHTML = `<div class="ic ${flags ? 'wx' : ''}">${icon}</div><div class="t"><span class="k">${st.text}</span><div class="m">Mile ${Math.round(st.mi)} · ${eta.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</div>${flags ? `<span class="wxflag">${flags}</span>` : ''}</div><div class="d">${st.d >= 0.1 ? st.d.toFixed(st.d < 10 ? 1 : 0) + ' mi' : ''}</div>`;
    li.onclick = () => map.flyTo([st.lat, st.lon], 12, { duration: .6 });
    ul.append(li);
  });
}
function renderAlerts() {
  const r = state.data.routes[state.sel], ul = $('#alerts'); ul.innerHTML = '';
  if (!r.alerts.length) { ul.innerHTML = '<li class="empty">No active NWS alerts along this route.</li>'; return; }
  r.alerts.forEach((a) => {
    const h = a.hits.find((x) => x.active) || a.hits[0], act = a.hits.some((x) => x.active);
    const li = document.createElement('li');
    li.innerHTML = `<div class="ic ${a.kind === 'warning' ? '' : a.kind === 'watch' ? 'c2' : 'w'}">!</div><div><span class="k">${a.event}</span><div class="m">${act ? 'Active at your ETA' : 'Not active at your ETA'} · near mile ${Math.round(h.mi)}${a.ends ? ' · until ' + fmtTime(a.ends) : ''}</div></div>`;
    li.onclick = () => { map.flyTo([h.lat, h.lon], Math.max(map.getZoom(), 8), { duration: .6 }); L.popup().setLatLng([h.lat, h.lon]).setContent(alertPopup(a)).openOn(map); };
    ul.append(li);
  });
}

// ---------------------------------------------------------------- chart
const METRICS = {
  wind: { label: 'Wind', unit: 'mph', get: (p) => Math.max(p.wind ?? 0, p.gust ?? 0), rule: 'wind' },
  precip: { label: 'Rain', unit: 'in/h', get: (p) => p.precip ?? 0, rule: 'precip' },
  snow: { label: 'Snow', unit: 'in/h', get: (p) => p.snow ?? 0, rule: 'snow' },
  temp: { label: 'Temp', unit: '°F', get: (p) => p.temp ?? 0, rule: 'cold' },
  ts: { label: 'T-storm', unit: '%', get: (p) => p.ts ?? 0, rule: 'ts' },
  vis: { label: 'Vis', unit: 'mi', get: (p) => p.vis ?? 10, rule: 'vis' },
};
function renderMetricTabs() {
  const t = $('#metricTabs'); t.innerHTML = '';
  Object.entries(METRICS).forEach(([k, m]) => {
    const b = document.createElement('button'); b.textContent = m.label; b.className = k === state.metric ? 'on' : '';
    b.onclick = () => { state.metric = k; renderMetricTabs(); drawChart(); }; t.append(b);
  });
}
let chartGeom = null;
function drawChart(hoverIdx) {
  const cv = $('#chart'), dpr = window.devicePixelRatio || 1, W = cv.clientWidth, H = cv.clientHeight;
  cv.width = W * dpr; cv.height = H * dpr; const g = cv.getContext('2d'); g.scale(dpr, dpr); g.clearRect(0, 0, W, H);
  const r = state.data.routes[state.sel], m = METRICS[state.metric], s = r.samples;
  const pad = { l: 34, r: 6, t: 8, b: 26 }, stripH = 8, plotH = H - pad.t - pad.b - stripH - 6;
  const rule = RULES.find((x) => x.id === m.rule);
  const vals = s.map(m.get); let lo = Math.min(...vals), hi = Math.max(...vals);
  if (rule && !rule.bool) { hi = Math.max(hi, rule.value * 1.1); lo = Math.min(lo, rule.value * 0.9); }
  if (state.metric !== 'temp' && state.metric !== 'vis') lo = 0; if (state.metric === 'ts') hi = Math.max(hi, 50);
  if (hi - lo < 1e-6) hi = lo + 1;
  const x = (mi) => pad.l + (mi / r.distance_mi) * (W - pad.l - pad.r), y = (v) => pad.t + (1 - (v - lo) / (hi - lo)) * plotH;
  g.font = '10px -apple-system, system-ui'; g.fillStyle = '#5d7482'; g.strokeStyle = 'rgba(0,54,82,.08)'; g.lineWidth = 1;
  for (let k = 0; k <= 3; k++) { const v = lo + ((hi - lo) * k) / 3, yy = y(v); g.beginPath(); g.moveTo(pad.l, yy); g.lineTo(W - pad.r, yy); g.stroke(); g.textAlign = 'right'; g.fillText(v >= 10 ? Math.round(v) : v.toFixed(1), pad.l - 5, yy + 3); }
  // area
  g.beginPath(); s.forEach((p, i) => (i ? g.lineTo(x(p.mi), y(vals[i])) : g.moveTo(x(p.mi), y(vals[i]))));
  g.strokeStyle = C.blue2; g.lineWidth = 2; g.lineJoin = 'round'; g.stroke();
  g.lineTo(x(s.at(-1).mi), y(lo)); g.lineTo(x(0), y(lo)); g.closePath(); g.fillStyle = 'rgba(8,100,126,.10)'; g.fill();
  if (rule && rule.on) { // threshold
    const yy = y(rule.value); g.setLineDash([4, 4]); g.strokeStyle = C.orange; g.lineWidth = 1.5; g.beginPath(); g.moveTo(pad.l, yy); g.lineTo(W - pad.r, yy); g.stroke(); g.setLineDash([]);
  }
  // hazard strip
  const sy = H - pad.b - stripH; s.forEach((p, i) => { const x0 = x(i ? (s[i - 1].mi + p.mi) / 2 : 0), x1 = x(i < s.length - 1 ? (p.mi + s[i + 1].mi) / 2 : r.distance_mi); g.fillStyle = stateColor[skey(p)]; g.fillRect(x0, sy, x1 - x0 + .5, stripH); });
  g.fillStyle = '#5d7482'; g.textAlign = 'left'; g.fillText(new Date(s[0].t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }), pad.l, H - 5);
  g.textAlign = 'right'; g.fillText(new Date(s.at(-1).t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }), W - pad.r, H - 5);
  g.textAlign = 'center'; g.fillText(`${Math.round(r.distance_mi)} mi · ${m.unit}`, (W + pad.l) / 2, H - 5);
  if (hoverIdx != null) { const p = s[hoverIdx]; g.strokeStyle = C.blue; g.lineWidth = 1; g.beginPath(); g.moveTo(x(p.mi), pad.t); g.lineTo(x(p.mi), sy + stripH); g.stroke(); g.fillStyle = '#fff'; g.strokeStyle = C.blue; g.lineWidth = 2; g.beginPath(); g.arc(x(p.mi), y(vals[hoverIdx]), 4, 0, 7); g.fill(); g.stroke(); }
  chartGeom = { x, pad, W, r };
}
const cv = $('#chart'), tip = $('#tip');
function hover(ev) {
  if (!chartGeom) return; const rect = cv.getBoundingClientRect(), px = (ev.touches ? ev.touches[0].clientX : ev.clientX) - rect.left;
  const r = chartGeom.r, mi = Math.max(0, Math.min(r.distance_mi, ((px - chartGeom.pad.l) / (chartGeom.W - chartGeom.pad.l - chartGeom.pad.r)) * r.distance_mi));
  let idx = 0, bd = 1e9; r.samples.forEach((p, i) => { const dd = Math.abs(p.mi - mi); if (dd < bd) { bd = dd; idx = i; } });
  const p = r.samples[idx]; drawChart(idx);
  tip.hidden = false; tip.innerHTML = condLines(p); tip.style.left = Math.min(px + 12, rect.width - 190) + 'px'; tip.style.top = '4px';
  if (!cursorMarker) cursorMarker = L.marker([p.lat, p.lon], { icon: L.divIcon({ className: '', html: '<div class="cursor"></div>', iconSize: [14, 14] }), interactive: false, zIndexOffset: 1000 }).addTo(map);
  cursorMarker.setLatLng([p.lat, p.lon]);
}
function unhover() { tip.hidden = true; if (cursorMarker) { map.removeLayer(cursorMarker); cursorMarker = null; } if (state.data) drawChart(); }
cv.addEventListener('mousemove', hover); cv.addEventListener('touchmove', hover, { passive: true }); cv.addEventListener('mouseleave', unhover); cv.addEventListener('touchend', unhover);
window.addEventListener('resize', () => state.data && drawChart());

// ---------------------------------------------------------------- trigger editor
function renderRules() {
  const box = $('#ruleList'); box.innerHTML = '';
  RULES.forEach((r) => {
    const el = document.createElement('div'); el.className = 'rule' + (r.on ? '' : ' off');
    el.innerHTML = `<label class="tg"><input type="checkbox" ${r.on ? 'checked' : ''}><i></i></label><div class="n">${r.label}<small>${r.hint}</small></div>
      <div class="v">${r.bool ? '' : `${r.below ? '≤' : '≥'} <input type="number" step="${r.value < 5 ? 0.1 : 1}" value="${r.value}"> ${r.unit.replace(' ≤', '')}`}</div>`;
    el.querySelector('input[type=checkbox]').onchange = (e) => { r.on = e.target.checked; el.classList.toggle('off', !r.on); changed(); };
    const n = el.querySelector('input[type=number]');
    if (n) n.oninput = () => { const v = parseFloat(n.value); if (Number.isFinite(v)) { r.value = v; changed(); } };
    box.append(el);
  });
}
let ct; function changed() { saveRules(); clearTimeout(ct); ct = setTimeout(() => state.data && render(false), 120); }
$('#resetRules').onclick = () => { try { localStorage.removeItem('mm_rules'); } catch {} location.reload(); };
$('#trigToggle').onclick = (e) => { const open = $('#triggers').hidden; $('#triggers').hidden = !open; e.currentTarget.setAttribute('aria-expanded', open); };
renderRules();
setValid(0);

// Deep-link / share states: ?ex=1&h=24&vt=6&trig=1&scroll=%23steps  (also used for screenshots)
(async () => {
  const q = new URLSearchParams(location.search);
  if (!q.has('ex')) return;
  const w = (ms) => new Promise((r) => setTimeout(r, ms));
  document.querySelectorAll('#examples button')[+q.get('ex')]?.click();
  while (!state.data) await w(300);
  if (q.has('h') && +q.get('h') > 0) { document.querySelector(`#departSeg button[data-h="${q.get('h')}"]`)?.click(); await w(1500); while (planning || !state.data) await w(300); }
  if (q.has('vt')) setValid(+q.get('vt'));
  if (q.get('trig')) $('#trigToggle').click();
  if (q.get('radar')) { $('#lyRadar').checked = true; $('#lyRadar').dispatchEvent(new Event('change')); }
  if (q.get('zoom')) map.setView(JSON.parse(q.get('zoom')).slice(0, 2), JSON.parse(q.get('zoom'))[2], { animate: false });
  if (q.get('scroll')) { await w(500); document.querySelector(q.get('scroll'))?.scrollIntoView({ block: 'start' }); }
  document.title += ' [ready]';
})();
