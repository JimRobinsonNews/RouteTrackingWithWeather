// Meteomatics Route Planner (BETA) — Developed by JRobinson
// Zero-dependency Node server: static files + API proxy.
// Keeps Meteomatics credentials server-side, builds routes (OSRM), samples them,
// calls the Meteomatics trajectory endpoint, and pulls NWS alerts.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---- tiny .env loader -------------------------------------------------------
try {
  for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_0-9]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
} catch { /* no .env — demo mode */ }

const PORT = +process.env.PORT || 5173;
const MM_USER = process.env.MM_USER || '';
const MM_PASS = process.env.MM_PASS || '';
const MM_MODEL = process.env.MM_MODEL || 'mm-us1k';
const MM_FALLBACK_MODEL = process.env.MM_FALLBACK_MODEL || 'mix';
const FORCE_DEMO = process.env.DEMO === '1';
const LIVE = !!(MM_USER && MM_PASS) && !FORCE_DEMO;
const UA = 'MeteomaticsRoutePlanner/0.1 (beta)';

// Trajectory parameters (max 10 per request).
const PARAMS = [
  't_2m:F', 'wind_speed_10m:mph', 'wind_gusts_10m_1h:mph', 'wind_dir_10m:d',
  'precip_1h:mm', 'fresh_snow_1h:cm', 'freezing_rain_1h:idx',
  'prob_tstorm_1h:p', 'visibility:m',
];

// ---- geo helpers -------------------------------------------------------------
const R_MI = 3958.8;
const rad = (d) => (d * Math.PI) / 180;
const deg = (r) => (r * 180) / Math.PI;
function hav(a, b) { // [lat,lon] pairs -> miles
  const dLat = rad(b[0] - a[0]), dLon = rad(b[1] - a[1]);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dLon / 2) ** 2;
  return 2 * R_MI * Math.asin(Math.sqrt(s));
}
function bearing(a, b) {
  const y = Math.sin(rad(b[1] - a[1])) * Math.cos(rad(b[0]));
  const x = Math.cos(rad(a[0])) * Math.sin(rad(b[0])) - Math.sin(rad(a[0])) * Math.cos(rad(b[0])) * Math.cos(rad(b[1] - a[1]));
  return (deg(Math.atan2(y, x)) + 360) % 360;
}

// geometry: [[lat,lon,mi], ...]
function withMiles(coordsLonLat) {
  let mi = 0; const out = [];
  coordsLonLat.forEach(([lon, lat], i) => {
    if (i) mi += hav([out[i - 1][0], out[i - 1][1]], [lat, lon]);
    out.push([lat, lon, mi]);
  });
  return out;
}
function decimate(g, max = 3500) {
  if (g.length <= max) return g;
  const k = Math.ceil(g.length / max); const out = [];
  for (let i = 0; i < g.length; i += k) out.push(g[i]);
  if (out[out.length - 1] !== g[g.length - 1]) out.push(g[g.length - 1]);
  return out;
}
function sampleRoute(g, stepMi) {
  const total = g[g.length - 1][2];
  const n = Math.max(2, Math.round(total / stepMi) + 1);
  const out = []; let j = 0;
  for (let i = 0; i < n; i++) {
    const mi = (total * i) / (n - 1);
    while (j < g.length - 2 && g[j + 1][2] < mi) j++;
    const a = g[j], b = g[j + 1] || g[j];
    const span = b[2] - a[2] || 1, f = Math.min(1, Math.max(0, (mi - a[2]) / span));
    out.push({
      mi: +mi.toFixed(2),
      lat: +(a[0] + (b[0] - a[0]) * f).toFixed(5),
      lon: +(a[1] + (b[1] - a[1]) * f).toFixed(5),
      brg: Math.round(bearing([a[0], a[1]], [b[0], b[1]])),
    });
  }
  return out;
}

// ---- small cache / fetch helpers ---------------------------------------------
const cache = new Map();
async function cached(key, ttlMs, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.t < ttlMs) return hit.v;
  const v = await fn();
  cache.set(key, { t: Date.now(), v });
  if (cache.size > 500) cache.delete(cache.keys().next().value);
  return v;
}
async function fetchJson(url, opts = {}, timeout = 20000) {
  const r = await fetch(url, { ...opts, headers: { 'User-Agent': UA, ...(opts.headers || {}) }, signal: AbortSignal.timeout(timeout) });
  if (!r.ok) throw new Error(`${new URL(url).host} responded ${r.status}`);
  return r.json();
}

// ---- routing (OSRM public demo server; swap for self-hosted / Valhalla truck profile) ---
async function osrm(points) {
  const c = points.map((p) => `${p.lon},${p.lat}`).join(';');
  const url = `https://router.project-osrm.org/route/v1/driving/${c}?overview=full&geometries=geojson&alternatives=3&steps=true`;
  const j = await fetchJson(url);
  if (j.code !== 'Ok') throw new Error('Routing failed: ' + (j.message || j.code));
  return j.routes;
}
function overlap(a, b) { // fraction of a's points lying within ~1.2 mi of b
  const as = sampleRoute(a, 10), bs = sampleRoute(b, 10);
  let near = 0;
  for (const p of as) if (bs.some((q) => hav([p.lat, p.lon], [q.lat, q.lon]) < 1.2)) near++;
  return near / as.length;
}
const COMPASS = ['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest'];
function stepText(s) {
  const m = s.maneuver || {}, mod = m.modifier || '', name = s.name || '', ref = s.ref || '';
  const road = name && ref && !name.includes(ref) ? `${name} (${ref})` : name || ref;
  const on = (w) => (road ? ` ${w} ${road}` : '');
  switch (m.type) {
    case 'depart': return `Head ${COMPASS[Math.round((m.bearing_after || 0) / 45) % 8]}${on('on')}`;
    case 'arrive': return `Arrive at destination${mod && mod !== 'straight' ? `, on the ${mod}` : ''}`;
    case 'turn': return mod === 'straight' ? `Continue straight${on('onto')}` : `Turn ${mod}${on('onto')}`;
    case 'end of road': return `Turn ${mod} at the end of the road${on('onto')}`;
    case 'merge': return `Merge${mod && mod !== 'straight' ? ' ' + mod : ''}${on('onto')}`;
    case 'on ramp': return `Take the ramp${mod && mod !== 'straight' ? ' ' + mod : ''}${on('onto')}`;
    case 'off ramp': return `Take ${s.exits ? 'exit ' + s.exits : 'the exit'}${mod && mod !== 'straight' ? ' ' + mod : ''}${on('onto')}`;
    case 'fork': return `Keep ${mod || 'straight'} at the fork${on('onto')}`;
    case 'roundabout': case 'rotary': return `At the roundabout, take exit ${m.exit || ''}${on('onto')}`;
    case 'exit roundabout': case 'exit rotary': return `Exit the roundabout${on('onto')}`;
    case 'new name': return `Continue${on('onto')}`;
    default: return `Continue${mod && mod !== 'straight' ? ' ' + mod : ' straight'}${on('on')}`;
  }
}
function buildSteps(route) {
  let mi = 0; const out = [];
  for (const leg of route.legs || []) for (const st of leg.steps || []) {
    const [lon, lat] = st.maneuver.location, d = st.distance / 1609.344;
    out.push({ mi: +mi.toFixed(2), d: +d.toFixed(2), text: stepText(st), type: st.maneuver.type, mod: st.maneuver.modifier || '', road: st.ref || st.name || '', lat, lon });
    mi += d;
  }
  return out;
}
async function getRoutes(from, to) {
  const raw = await osrm([from, to]);
  let routes = raw.map((r) => ({ g: withMiles(r.geometry.coordinates), dur: r.duration, dist: r.distance / 1609.344, steps: buildSteps(r) }));
  // keep only meaningfully distinct alternatives
  const kept = [];
  for (const r of routes) if (kept.every((k) => overlap(r.g, k.g) < 0.85)) kept.push(r);
  routes = kept.slice(0, 2);
  if (routes.length < 2) { // synthesize an alternative through an offset via-point
    const mid = routes[0].g[Math.floor(routes[0].g.length / 2)];
    const a = [from.lat, from.lon], b = [to.lat, to.lon];
    const brg = bearing(a, b), d = hav(a, b);
    for (const side of [90, -90]) {
      for (const frac of [0.18, 0.3]) {
        const off = d * frac, br = rad(brg + side), lat1 = rad(mid[0]), lon1 = rad(mid[1]), ang = off / R_MI;
        const lat2 = Math.asin(Math.sin(lat1) * Math.cos(ang) + Math.cos(lat1) * Math.sin(ang) * Math.cos(br));
        const lon2 = lon1 + Math.atan2(Math.sin(br) * Math.sin(ang) * Math.cos(lat1), Math.cos(ang) - Math.sin(lat1) * Math.sin(lat2));
        try {
          const alt = await osrm([from, { lat: deg(lat2), lon: deg(lon2) }, to]);
          const r = alt[0]; const cand = { g: withMiles(r.geometry.coordinates), dur: r.duration, dist: r.distance / 1609.344, steps: buildSteps(r) };
          if (cand.dur < routes[0].dur * 1.6 && overlap(cand.g, routes[0].g) < 0.8) { routes.push(cand); break; }
        } catch { /* try next */ }
      }
      if (routes.length > 1) break;
    }
  }
  return routes;
}

// ---- Meteomatics trajectory ----------------------------------------------------
const iso = (ms) => new Date(Math.round(ms / 60000) * 60000).toISOString().replace(/\.\d{3}Z$/, 'Z');

async function trajectory(samples, model) {
  const body = 'date;lat;lon\n' + samples.map((s) => `${s.t};${s.lat};${s.lon}`).join('\n');
  const url = `https://wx.meteomatics.com/trajectory-3d/${PARAMS.join(',')}/csv?model=${encodeURIComponent(model)}`;
  const r = await fetch(url, {
    method: 'POST',
    headers: {
      'User-Agent': UA, 'Content-Type': 'text/plain',
      Authorization: 'Basic ' + Buffer.from(`${MM_USER}:${MM_PASS}`).toString('base64'),
    },
    body, signal: AbortSignal.timeout(45000),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`Meteomatics ${r.status}: ${text.slice(0, 240).replace(/\s+/g, ' ')}`);
  const lines = text.trim().split(/\r?\n/);
  const head = lines[0].split(';');
  const col = (name, fallback) => { const i = head.indexOf(name); return i >= 0 ? i : fallback; };
  const idx = PARAMS.map((p, k) => col(p, 3 + k));
  const rows = lines.slice(1).map((l) => l.split(';'));
  if (rows.length !== samples.length) throw new Error(`Meteomatics returned ${rows.length} rows for ${samples.length} points`);
  const num = (v) => { const x = parseFloat(v); return Number.isFinite(x) && x > -990 ? x : null; };
  return rows.map((c) => {
    const v = idx.map((i) => num(c[i]));
    return {
      temp: v[0], wind: v[1], gust: v[2], dir: v[3], precip: v[4] == null ? null : +(v[4] / 25.4).toFixed(3), // mm -> in
      snow: v[5] == null ? null : +(v[5] / 2.54).toFixed(2), // cm -> in
      fr: v[6], ts: v[7], vis: v[8] == null ? null : +(v[8] / 1609.344).toFixed(1),
    };
  });
}

// Deterministic synthetic weather so the UI can be demoed without credentials.
function demoWx(s) {
  const h = Date.parse(s.t) / 3.6e6;
  const w = (a, b, c, d) => Math.sin(s.lat * a + s.lon * b + h * c + d);
  const front = w(0.21, 0.33, -0.11, 0.4);
  const wet = Math.max(0, front * 0.8 + w(0.9, 0.55, 0.07, 1.3) * 0.5 - 0.5);
  const temp = 58 - (s.lat - 35) * 1.1 + w(0.3, 0.1, 0.26, 0) * 7 - wet * 8;
  const wind = Math.max(2, 9 + w(0.5, 0.4, 0.15, 2) * 5 + front * 3 + wet * 14);
  const precip = +(wet * wet * 2.2).toFixed(2);
  return {
    temp: +temp.toFixed(1), wind: +wind.toFixed(1), gust: +(wind * (1.25 + Math.abs(w(1, 1, 0.3, 0)) * 0.25)).toFixed(1),
    dir: Math.round(((w(0.2, 0.2, 0.05, 0) + 1) * 180) % 360), precip,
    snow: temp < 33 ? +(precip * 6).toFixed(2) : 0, fr: temp < 34 && temp > 27 && precip > 0.08 ? 1 : 0,
    ts: Math.round(Math.max(0, Math.min(90, (wet - 0.35) * 130)) * (temp > 50 ? 1 : 0.3)),
    vis: +(Math.max(0.2, 10 - wet * 9)).toFixed(1), sym: precip > 0.05 ? 4 : 1,
  };
}

async function getWx(samples) {
  if (!LIVE) return { wx: samples.map(demoWx), model: 'demo' };
  const key = 'traj:' + MM_MODEL + ':' + samples.map((s) => `${s.t}${s.lat}${s.lon}`).join('|').slice(0, 4000) + samples.length;
  return cached(key, 10 * 60 * 1000, async () => {
    try { return { wx: await trajectory(samples, MM_MODEL), model: MM_MODEL }; }
    catch (e) {
      if (!MM_FALLBACK_MODEL || MM_FALLBACK_MODEL === MM_MODEL) throw e;
      // US1k only covers a limited horizon: use it up to its last available time, fallback model beyond.
      const m = /Available between \S+ and (\d{4}-\d\d-\d\dT[\d:]+Z)/.exec(e.message);
      const end = m ? Date.parse(m[1]) : 0;
      const near = samples.map((s, i) => i).filter((i) => Date.parse(samples[i].t) <= end);
      const far = samples.map((s, i) => i).filter((i) => !near.includes(i));
      const wx = new Array(samples.length);
      if (near.length) { try { (await trajectory(near.map((i) => samples[i]), MM_MODEL)).forEach((v, k) => (wx[near[k]] = v)); } catch { near.length = 0; } }
      const rest = samples.map((s, i) => i).filter((i) => !wx[i]);
      if (rest.length) (await trajectory(rest.map((i) => samples[i]), MM_FALLBACK_MODEL)).forEach((v, k) => (wx[rest[k]] = v));
      return { wx, model: rest.length === samples.length ? MM_FALLBACK_MODEL : MM_MODEL + '+' + MM_FALLBACK_MODEL };
    }
  });
}

// ---- NWS alerts ----------------------------------------------------------------
async function alertsAt(lat, lon) {
  const la = lat.toFixed(2), lo = lon.toFixed(2);
  return cached(`nws:${la},${lo}`, 3 * 60 * 1000, async () => {
    try {
      const j = await fetchJson(`https://api.weather.gov/alerts/active?point=${la},${lo}`, { headers: { Accept: 'application/geo+json' } }, 10000);
      return (j.features || []).map((f) => f.properties).filter((p) => p.status === 'Actual').map((p) => ({
        id: p.id, event: p.event, severity: p.severity, urgency: p.urgency, headline: p.headline,
        onset: p.onset || p.effective, ends: p.ends || p.expires, areaDesc: p.areaDesc, sender: p.senderName,
        kind: /warning/i.test(p.event) ? 'warning' : /watch/i.test(p.event) ? 'watch' : 'advisory',
      }));
    } catch { return []; }
  });
}
async function routeAlerts(samples, stepMi = 25) {
  const pts = []; let last = -1e9;
  for (const s of samples) if (s.mi - last >= stepMi || s === samples[samples.length - 1]) { pts.push(s); last = s.mi; }
  const out = new Map();
  for (let i = 0; i < pts.length; i += 6) {
    const batch = await Promise.all(pts.slice(i, i + 6).map(async (p) => [p, await alertsAt(p.lat, p.lon)]));
    for (const [p, list] of batch) for (const a of list) {
      const start = a.onset ? Date.parse(a.onset) : -Infinity, end = a.ends ? Date.parse(a.ends) : Infinity, eta = Date.parse(p.t);
      const hit = { mi: p.mi, lat: p.lat, lon: p.lon, eta: p.t, active: eta >= start - 3600e3 && eta <= end };
      const e = out.get(a.id) || { ...a, hits: [] };
      e.hits.push(hit); out.set(a.id, e);
    }
  }
  const rank = { warning: 0, watch: 1, advisory: 2 };
  return [...out.values()].sort((a, b) => rank[a.kind] - rank[b.kind] || a.hits[0].mi - b.hits[0].mi);
}

// ---- plan endpoint ---------------------------------------------------------------
async function plan({ from, to, depart, vehicle }) {
  if (!from || !to) throw new Error('from and to required');
  const t0 = depart ? Date.parse(depart) : Date.now();
  const factor = vehicle === 'truck' ? 1.12 : 1;
  const routes = await getRoutes(from, to);
  const built = routes.map((r, i) => {
    const step = Math.max(6, r.dist / 160);
    const samples = sampleRoute(r.g, step).map((s) => ({ ...s, t: iso(t0 + (r.dur * factor * 1000 * s.mi) / r.dist) }));
    return { id: i, distance_mi: +r.dist.toFixed(1), duration_s: Math.round(r.dur * factor), step_mi: +step.toFixed(1), steps: r.steps, geometry: decimate(r.g).map(([a, b, c]) => [+a.toFixed(5), +b.toFixed(5), +c.toFixed(2)]), samples };
  });
  const notes = []; let model = null;
  await Promise.all(built.map(async (r) => {
    const [w, alerts] = await Promise.all([getWx(r.samples), routeAlerts(r.samples)]);
    r.samples.forEach((s, i) => Object.assign(s, w.wx[i]));
    r.alerts = alerts; model = w.model;
    if (w.note && !notes.includes(w.note)) notes.push(w.note);
  }));
  return { mode: LIVE ? 'live' : 'demo', model, notes, departure: iso(t0), routes: built };
}

// ---- HTTP server ------------------------------------------------------------------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };
const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
const readBody = (req) => new Promise((ok, no) => { let b = ''; req.on('data', (c) => { b += c; if (b.length > 1e6) req.destroy(); }); req.on('end', () => ok(b)); req.on('error', no); });

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  try {
    if (u.pathname === '/api/config') return send(res, 200, { mode: LIVE ? 'live' : 'demo', model: LIVE ? MM_MODEL : 'demo' });
    const tm = u.pathname.match(/^\/api\/wms\/(\d+)\/(\d+)\/(\d+)\.png$/);
    if (tm) {
      const [z, x, y] = tm.slice(1).map(Number), n = 2 ** z, W = 20037508.342789244, sz = (2 * W) / n;
      const bbox = [-W + x * sz, W - (y + 1) * sz, -W + (x + 1) * sz, W - y * sz].join(',');
      const t = new Date(Math.floor(Date.parse(u.searchParams.get('t') || '') / 3600e3) * 3600e3);
      if (!LIVE || isNaN(t)) { res.writeHead(204); return res.end(); }
      const ts = t.toISOString().replace(/\.\d{3}Z$/, 'Z');
      const buf = await cached(`wms:${z}/${x}/${y}:${ts}`, 10 * 60 * 1000, async () => {
        for (const model of [MM_MODEL, MM_FALLBACK_MODEL]) {
          const r = await fetch(`https://api.meteomatics.com/wms?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&LAYERS=${model}:precip_1h:mm&STYLES=&CRS=EPSG:3857&BBOX=${bbox}&WIDTH=256&HEIGHT=256&FORMAT=image/png&TRANSPARENT=true&TIME=${ts}`,
            { headers: { 'User-Agent': UA, Authorization: 'Basic ' + Buffer.from(`${MM_USER}:${MM_PASS}`).toString('base64') }, signal: AbortSignal.timeout(30000) });
          if (r.ok && (r.headers.get('content-type') || '').startsWith('image/')) return Buffer.from(await r.arrayBuffer());
        }
        return null;
      });
      if (!buf) { res.writeHead(204); return res.end(); }
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=600' });
      return res.end(buf);
    }
    if (u.pathname === '/api/geocode') {
      const q = (u.searchParams.get('q') || '').trim();
      if (q.length < 3) return send(res, 200, []);
      const j = await cached('geo:' + q.toLowerCase(), 3600e3, () => fetchJson(`https://nominatim.openstreetmap.org/search?format=jsonv2&limit=6&countrycodes=us&addressdetails=0&q=${encodeURIComponent(q)}`));
      return send(res, 200, j.map((x) => ({ label: x.display_name.replace(/, United States$/, ''), lat: +x.lat, lon: +x.lon })));
    }
    if (u.pathname === '/api/plan' && req.method === 'POST') {
      return send(res, 200, await plan(JSON.parse(await readBody(req) || '{}')));
    }
    // static
    let p = path.normalize(decodeURIComponent(u.pathname)).replace(/^(\.\.[/\\])+/, '');
    if (p === '/' || p === path.sep) p = '/index.html';
    const f = path.join(__dirname, 'public', p);
    if (!f.startsWith(path.join(__dirname, 'public')) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    fs.createReadStream(f).pipe(res);
  } catch (e) {
    console.error(e);
    send(res, 500, { error: e.message });
  }
}).listen(PORT, () => console.log(`Meteomatics Route Planner (BETA) → http://localhost:${PORT}  [${LIVE ? 'LIVE ' + MM_MODEL : 'DEMO data'}]`));
