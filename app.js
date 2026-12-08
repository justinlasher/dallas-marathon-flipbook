/* Dallas Marathon course flipbook — Mapillary street-level imagery played along the course at race pace. */
{
'use strict';

// ---------- constants ----------
const MI = 1609.344;
const OFFICIAL = { full: 42195, half: 21097.5 };        // certified distances (m)
const STEP = 8;            // station spacing along the GPX line (m)
const MATCH_R = 20;        // max image distance from the course line (m)
const HEAD_MAX = 55;       // max angle between a flat photo and the running direction (deg)
const CELL = 0.004;        // API search bbox cell (deg), well under Mapillary's bbox size limit
const FPS_CAP = 12;        // max distinct frames shown per second
const LOOKAHEAD_S = 8;     // seconds of playback to prefetch
const PANO_FOV = 100;      // horizontal field of view cut from 360° panoramas (deg)
const PANO_YAW_OFFSET = 0; // calibration if pano centre ≠ compass angle
const API = 'https://graph.mapillary.com';
const FIELDS = 'id,computed_geometry,geometry,computed_compass_angle,compass_angle,captured_at,is_pano,sequence,creator,thumb_1024_url,thumb_2048_url';

const PACES = [['Elite', 285], ['6:00', 360], ['7:00', 420], ['8:00', 480], ['9:00', 540], ['10:00', 600], ['12:00', 720], ['15:00', 900], ['Walk', 1200]];
const SPEEDS = [10, 30, 60, 120, 300];
const MARKS = {
  full: [['Start', 0], ['Turtle Creek', 2.2], ['Greenville', 6.9], ['White Rock Lake', 11], ['Winsted hill', 19.5], ['Ross Ave', 20.9], ['Finish', 26.2]],
  half: [['Start', 0], ['Turtle Creek', 2.2], ['Greenville', 6.9], ['Ross Ave', 7.8], ['Finish', 13.1]],
};

// ---------- tiny helpers ----------
const $ = id => document.getElementById(id);
const rad = d => d * Math.PI / 180, deg = r => r * 180 / Math.PI;
const hav = (a, b) => {
  const p1 = rad(a[0]), p2 = rad(b[0]), dp = p2 - p1, dl = rad(b[1] - a[1]);
  const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
};
const bearing = (a, b) => {
  const p1 = rad(a[0]), p2 = rad(b[0]), dl = rad(b[1] - a[1]);
  return (deg(Math.atan2(Math.sin(dl) * Math.cos(p2), Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl))) + 360) % 360;
};
const angDiff = (a, b) => { const d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d; };
const hms = s => { s = Math.max(0, Math.round(s)); return `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
const mmss = s => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch { /* private mode */ } },
};
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------- route preparation ----------
function prepRoute(name) {
  const p = window.ROUTES[name];
  const cum = [0];
  for (let i = 1; i < p.length; i++) cum.push(cum[i - 1] + hav(p[i - 1], p[i]));
  const len = cum[cum.length - 1];
  const st = [];
  let j = 0;
  for (let d = 0; d <= len; d += STEP) {
    while (j < p.length - 2 && cum[j + 1] < d) j++;
    const f = (d - cum[j]) / ((cum[j + 1] - cum[j]) || 1);
    st.push({ lat: p[j][0] + (p[j + 1][0] - p[j][0]) * f, lon: p[j][1] + (p[j + 1][1] - p[j][1]) * f, ele: p[j][2] + (p[j + 1][2] - p[j][2]) * f, brg: 0 });
  }
  const W = 5; // bearing over ±40 m smooths GPS wiggle
  st.forEach((s, i) => {
    const a = st[Math.max(0, i - W)], b = st[Math.min(st.length - 1, i + W)];
    s.brg = bearing([a.lat, a.lon], [b.lat, b.lon]);
  });
  return { name, st, len, k: OFFICIAL[name] / len, total: OFFICIAL[name], frames: null, fos: null, coverage: 0, gaps: [] };
}
const routes = { full: prepRoute('full'), half: prepRoute('half') };

// ---------- state ----------
const S = {
  route: store.get('route') === 'half' ? 'half' : 'full',
  pace: +store.get('pace') || 600,
  speed: +store.get('speed') || 60,
  pos: 0,               // course metres
  playing: false,
  buffering: false,
  token: store.get('mly_token') || '',
  siteToken: false,     // true while using the token from config.js
  demo: false,
};
const CFG_TOKEN = String(window.APP_CONFIG?.mapillaryToken || '').trim();
if (!S.token && /^MLY\|/.test(CFG_TOKEN)) { S.token = CFG_TOKEN; S.siteToken = true; }
const R = () => routes[S.route];
const stationAt = pos => Math.min(R().st.length - 1, Math.max(0, Math.floor(pos / R().k / STEP)));

// ---------- Mapillary data ----------
const cellCache = new Map();   // "i,j" -> Promise<images[]>
const imgById = new Map();

function cellsFor(route) {
  const keys = new Set();
  for (const s of route.st) for (const dy of [-0.00025, 0.00025]) for (const dx of [-0.0003, 0.0003])
    keys.add(`${Math.floor((s.lat + dy) / CELL)},${Math.floor((s.lon + dx) / CELL)}`);
  return [...keys];
}

async function apiGet(url) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await fetch(url);
    if (r.status === 401 || r.status === 403) throw Object.assign(new Error('Mapillary rejected the token.'), { auth: true });
    if (r.ok) return r.json();
    await new Promise(res => setTimeout(res, 600 * (attempt + 1)));
  }
  throw new Error('Mapillary request failed');
}

function fetchCell(key) {
  if (cellCache.has(key)) return cellCache.get(key);
  const [i, j] = key.split(',').map(Number);
  const bbox = [j * CELL, i * CELL, (j + 1) * CELL, (i + 1) * CELL].map(v => v.toFixed(6)).join(',');
  const pr = (async () => {
    let url = `${API}/images?access_token=${encodeURIComponent(S.token)}&fields=${FIELDS}&bbox=${bbox}&limit=2000`;
    const out = [];
    for (let page = 0; url && page < 4; page++) {
      const js = await apiGet(url);
      for (const o of js.data || []) {
        const g = (o.computed_geometry || o.geometry)?.coordinates;
        if (!g) continue;
        const im = {
          id: o.id, lat: g[1], lon: g[0],
          heading: o.computed_compass_angle ?? o.compass_angle ?? 0,
          t: o.captured_at, pano: !!o.is_pano, seq: o.sequence, by: o.creator?.username || '',
          url: o.is_pano ? (o.thumb_2048_url || o.thumb_1024_url) : (o.thumb_1024_url || o.thumb_2048_url),
        };
        if (im.url) { out.push(im); imgById.set(im.id, im); }
      }
      url = js.paging?.next || null;
    }
    return out;
  })();
  pr.catch(() => cellCache.delete(key));
  cellCache.set(key, pr);
  return pr;
}

async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) await fn(items[i++]); }));
}

// Synthetic imagery so the player can be tried without a token.
function demoImages(route) {
  const out = [];
  route.st.forEach((s, i) => {
    const mile = i * STEP * route.k / MI;
    if (i % 2 || (mile > 9.3 && mile < 9.8)) return; // deliberate gap to show the fallback
    out.push({ id: `demo-${route.name}-${i}`, lat: s.lat, lon: s.lon, heading: s.brg, t: Date.now(), pano: false, seq: 'demo', by: 'demo', url: null, demo: { mile, brg: s.brg } });
  });
  return out;
}

async function loadImagery(route) {
  if (route.frames) return;
  showLoading(true, 0, S.demo ? 'Building demo frames…' : 'Scanning Mapillary coverage…');
  let imgs;
  if (S.demo) imgs = demoImages(route);
  else {
    const cells = cellsFor(route);
    let done = 0;
    const all = new Map();
    await pool(cells, 6, async key => {
      const list = await fetchCell(key);
      for (const im of list) all.set(im.id, im);
      done++;
      showLoading(true, done / cells.length, `Scanning Mapillary coverage… ${done}/${cells.length} areas, ${all.size.toLocaleString()} photos`);
    });
    imgs = [...all.values()];
  }
  buildFrames(route, imgs);
  showLoading(false);
}

// Pick one photo per 8 m station: close to the line, facing the running direction, recent, same sequence as the last pick.
function buildFrames(route, imgs) {
  const G = 0.0005, grid = new Map();
  route.st.forEach((s, i) => {
    const key = `${Math.floor(s.lat / G)},${Math.floor(s.lon / G)}`;
    (grid.get(key) || grid.set(key, []).get(key)).push(i);
  });
  const cands = route.st.map(() => []);
  const mLat = 111320, mLon = 111320 * Math.cos(rad(32.8));
  for (const im of imgs) {
    const gi = Math.floor(im.lat / G), gj = Math.floor(im.lon / G);
    for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) {
      for (const i of grid.get(`${gi + a},${gj + b}`) || []) {
        const s = route.st[i];
        const d = Math.hypot((im.lat - s.lat) * mLat, (im.lon - s.lon) * mLon);
        if (d < MATCH_R) cands[i].push({ im, d });
      }
    }
  }
  const now = Date.now(), sel = new Array(route.st.length).fill(null), usedAt = new Map();
  let prevSeq = null, prevId = null;
  route.st.forEach((s, i) => {
    let best = null, bestScore = Infinity;
    for (const { im, d } of cands[i]) {
      const hd = im.pano ? 0 : angDiff(im.heading, s.brg);
      if (hd > HEAD_MAX) continue;
      if (usedAt.has(im.id) && im.id !== prevId) continue; // no A-B-A flicker
      const age = (now - (im.t || now)) / 3.15e10;
      const score = d + hd * 0.12 + age * 1.5 + (im.pano ? 5 : 0) - (im.seq === prevSeq ? 10 : 0);
      if (score < bestScore) { bestScore = score; best = im; }
    }
    sel[i] = best;
    if (best) { usedAt.set(best.id, i); prevSeq = best.seq; prevId = best.id; }
  });
  // Bridge tiny holes (≤ 3 stations) by holding the previous photo.
  for (let i = 1; i < sel.length; i++) if (!sel[i] && sel[i - 1]) {
    let j = i; while (j < sel.length && !sel[j] && j - i < 3) j++;
    if (j < sel.length && sel[j] && j - i <= 3) for (let k = i; k < j; k++) sel[k] = sel[i - 1];
  }
  const frames = [], fos = new Int32Array(sel.length);
  sel.forEach((im, i) => {
    const last = frames[frames.length - 1];
    if (last && last.im === im) last.s1 = i;
    else frames.push({ im, s0: i, s1: i, brg: route.st[i].brg });
    fos[i] = frames.length - 1;
  });
  route.frames = frames; route.fos = fos;
  route.coverage = sel.filter(Boolean).length / sel.length;
  route.gaps = frames.filter(f => !f.im).map(f => [f.s0, f.s1]);
  route.photos = frames.filter(f => f.im).length;
}

// ---------- image loading ----------
const cache = new Map(); // id -> {el, state: 'loading'|'ok'|'err'}
let inflight = 0, queue = [];
const MAX_INFLIGHT = 8;

function demoCanvas(d) {
  const c = document.createElement('canvas'); c.width = 960; c.height = 540;
  const g = c.getContext('2d');
  const sky = g.createLinearGradient(0, 0, 0, 300);
  const hue = (d.mile * 23) % 360;
  sky.addColorStop(0, `hsl(${hue} 45% 30%)`); sky.addColorStop(1, `hsl(${hue} 45% 62%)`);
  g.fillStyle = sky; g.fillRect(0, 0, 960, 300);
  g.fillStyle = '#2a2f38'; g.fillRect(0, 300, 960, 240);
  g.fillStyle = '#596170'; g.beginPath(); g.moveTo(380, 300); g.lineTo(580, 300); g.lineTo(980, 540); g.lineTo(-20, 540); g.fill();
  const off = (d.mile * 1609 / 4) % 60;
  g.fillStyle = '#ffd34d';
  for (let y = 305 + off / 3; y < 540; y += 40) { const w = (y - 300) / 30; g.fillRect(480 - w, y, w * 2, 14 + (y - 300) / 12); }
  g.fillStyle = '#fff'; g.font = '700 54px Archivo, sans-serif'; g.textAlign = 'center';
  g.fillText(`Demo · mile ${d.mile.toFixed(2)}`, 480, 140);
  g.font = '500 24px Inter, sans-serif'; g.fillText(`heading ${Math.round(d.brg)}°`, 480, 190);
  return c;
}

function request(im) {
  if (!im || cache.has(im.id)) return;
  const entry = { el: null, state: 'loading' };
  cache.set(im.id, entry);
  if (im.demo) { entry.el = demoCanvas(im.demo); entry.state = 'ok'; return; }
  queue.push([im, entry]);
  pump();
}
function pump() {
  while (inflight < MAX_INFLIGHT && queue.length) {
    const [im, entry] = queue.shift();
    inflight++;
    const el = new Image();
    el.decoding = 'async';
    el.onload = () => { entry.el = el; entry.state = 'ok'; inflight--; pump(); };
    el.onerror = () => { entry.state = 'err'; inflight--; pump(); };
    el.src = im.url;
  }
}
const ready = f => !f || !f.im || cache.get(f.im.id)?.state === 'ok' || cache.get(f.im.id)?.state === 'err';

function trimCache(keep) {
  if (cache.size < 500) return;
  for (const [id, e] of cache) { if (cache.size < 350) break; if (!keep.has(id) && e.state !== 'loading') cache.delete(id); }
}

// ---------- playback grid & prefetch ----------
const mps = () => MI / S.pace * S.speed;                         // course metres per real second
const gridStep = () => Math.max(STEP * R().k, mps() / FPS_CAP);   // course metres between displayed frames
const gridPos = pos => Math.floor(pos / gridStep()) * gridStep();
const frameAt = pos => R().frames ? R().frames[R().fos[stationAt(pos)]] : null;

let lastPrefetch = 0;
function prefetch(force) {
  const now = performance.now();
  if (!R().frames || (!force && now - lastPrefetch < 250)) return;
  lastPrefetch = now;
  const keep = new Set(), want = [], step = gridStep();
  const end = Math.min(R().total, S.pos + Math.max(400, mps() * LOOKAHEAD_S));
  for (let p = gridPos(S.pos); p <= end; p += step) {
    const f = frameAt(p);
    if (f?.im && !keep.has(f.im.id)) { keep.add(f.im.id); want.push(f.im); }
  }
  // Drop queued (not yet started) downloads that fell out of the window, e.g. after a seek.
  queue = queue.filter(([im]) => { if (keep.has(im.id)) return true; cache.delete(im.id); return false; });
  for (const im of want) request(im);
  trimCache(keep);
}

// ---------- rendering ----------
const cv = $('view'), ctx = cv.getContext('2d');
let shown = null, fadeFrom = null, fadeT0 = 0, lastSwap = 0;

function sizeCanvas() {
  const r = cv.getBoundingClientRect(), dpr = Math.min(2, devicePixelRatio || 1);
  cv.width = Math.round(r.width * dpr); cv.height = Math.round(r.height * dpr);
  paint(1);
}
const ro = new ResizeObserver(sizeCanvas); ro.observe(cv);

function drawFrame(f, alpha) {
  if (!f?.im) return;
  const e = cache.get(f.im.id);
  if (!e?.el) return;
  const el = e.el, W = cv.width, H = cv.height;
  const iw = el.naturalWidth || el.width, ih = el.naturalHeight || el.height;
  ctx.globalAlpha = alpha;
  if (f.im.pano) {
    const sw = iw * PANO_FOV / 360, sh = Math.min(ih, sw * H / W);
    const rel = ((f.brg - f.im.heading + PANO_YAW_OFFSET) % 360 + 540) % 360 - 180;
    let sx = (iw / 2 + rel / 360 * iw - sw / 2 + iw) % iw;
    const sy = ih / 2 - sh / 2;
    const w1 = Math.min(sw, iw - sx);
    ctx.drawImage(el, sx, sy, w1, sh, 0, 0, W * w1 / sw, H);
    if (w1 < sw) ctx.drawImage(el, 0, sy, sw - w1, sh, W * w1 / sw, 0, W * (sw - w1) / sw, H);
  } else {
    const s = Math.max(W / iw, H / ih), dw = iw * s, dh = ih * s;
    ctx.drawImage(el, (W - dw) / 2, (H - dh) / 2, dw, dh);
  }
  ctx.globalAlpha = 1;
}

function paint(a) {
  ctx.fillStyle = '#000'; ctx.fillRect(0, 0, cv.width, cv.height);
  if (fadeFrom && a < 1) drawFrame(fadeFrom, 1);
  drawFrame(shown, a < 1 ? a : 1);
}

function show(f) {
  if (f === shown) return;
  const now = performance.now();
  const fade = now - lastSwap > 250 && !matchMedia('(prefers-reduced-motion: reduce)').matches;
  fadeFrom = fade ? shown : null; fadeT0 = now; lastSwap = now;
  shown = f;
  $('gap').hidden = !!(f?.im) || !R().frames;
  if (f?.im) {
    const d = f.im.t ? new Date(f.im.t).toLocaleDateString(undefined, { month: 'short', year: 'numeric' }) : '';
    $('credit').innerHTML = f.im.demo ? 'Demo frame — connect a Mapillary token for real imagery'
      : `<a href="https://www.mapillary.com/app/?pKey=${encodeURIComponent(f.im.id)}&focus=photo" target="_blank" rel="noopener">Photo${f.im.by ? ' © ' + esc(f.im.by) : ''}</a> · Mapillary, CC BY-SA · ${esc(d)}${f.im.pano ? ' · 360°' : ''}`;
  }
  paint(fadeFrom ? 0 : 1);
}

// ---------- HUD, profile, map ----------
function hud() {
  const mi = S.pos / MI;
  $('hudMile').textContent = mi.toFixed(2);
  $('hudClock').textContent = hms(mi * S.pace);
  $('hudPace').textContent = mmss(S.pace);
  $('hudFinish').textContent = hms(R().total / MI * S.pace);
  $('buffer').hidden = !S.buffering;
  $('playBtn').textContent = S.playing ? '❚❚' : '▶';
  $('playBtn').setAttribute('aria-label', S.playing ? 'Pause' : 'Play');
  const x = S.pos / R().total * profW;
  head?.setAttribute('transform', `translate(${x},0)`);
  const s = R().st[stationAt(S.pos)];
  runner?.setLatLng([s.lat, s.lon]);
  if (map && runner && !map.getBounds().pad(-0.1).contains(runner.getLatLng())) map.panTo(runner.getLatLng(), { animate: false });
}

let profW = 0, head = null;
const svg = $('profSvg');
function drawProfile() {
  const r = R(), W = svg.clientWidth, H = svg.clientHeight;
  if (!W) return;
  profW = W;
  const ele = r.st.map(s => s.ele), lo = Math.min(...ele) - 5, hi = Math.max(...ele) + 5;
  const top = 8, bot = H - 22, y = e => bot - (e - lo) / (hi - lo) * (bot - top);
  const n = r.st.length, step = Math.max(1, Math.floor(n / W));
  let d = `M0,${bot}`;
  for (let i = 0; i < n; i += step) d += `L${(i / (n - 1) * W).toFixed(1)},${y(ele[i]).toFixed(1)}`;
  d += `L${W},${bot}Z`;
  const miles = r.total / MI, every = W / miles > 34 ? 1 : W / miles > 14 ? 5 : 10;
  let ticks = '';
  for (let m = every; m < miles; m += every) {
    const x = m / miles * W;
    ticks += `<line x1="${x}" x2="${x}" y1="${bot}" y2="${bot + 4}" stroke="#5b6888"/><text x="${x}" y="${H - 6}" fill="#93a0bb" font-size="11" text-anchor="middle">${m}</text>`;
  }
  let cov = '';
  if (r.frames) for (const [a, b] of r.gaps) cov += `<rect x="${a / n * W}" y="${bot - 3}" width="${Math.max(1.5, (b - a + 1) / n * W)}" height="3" fill="#8892a8"/>`;
  const color = getComputedStyle(document.documentElement).getPropertyValue('--route');
  svg.innerHTML = `<path d="${d}" fill="${color}" fill-opacity=".28" stroke="${color}" stroke-width="1.5"/>
    ${r.frames ? `<rect x="0" y="${bot - 3}" width="${W}" height="3" fill="${color}"/>` : ''}${cov}${ticks}
    <text x="6" y="16" fill="#93a0bb" font-size="11">${Math.round(lo * 3.281)}–${Math.round(hi * 3.281)} ft</text>
    <g id="ph"><line x1="0" x2="0" y1="0" y2="${bot}" stroke="#ffd34d" stroke-width="2"/><circle cx="0" cy="${top}" r="4" fill="#ffd34d"/></g>`;
  head = svg.querySelector('#ph');
  hud();
}
new ResizeObserver(() => drawProfile()).observe(svg);

let dragging = false;
const seekFromProfile = ev => { const r = svg.getBoundingClientRect(); seek((ev.clientX - r.left) / r.width * R().total); };
$('profile').addEventListener('pointerdown', ev => { dragging = true; $('profile').setPointerCapture(ev.pointerId); seekFromProfile(ev); });
$('profile').addEventListener('pointermove', ev => dragging && seekFromProfile(ev));
$('profile').addEventListener('pointerup', () => { dragging = false; });

let map = null, runner = null, routeLayer = null;
function initMap() {
  if (!window.L) { $('map').textContent = 'Map unavailable offline.'; return; }
  map = L.map('map', { zoomControl: true, attributionControl: true });
  L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png', {
    maxZoom: 19, subdomains: 'abcd', attribution: '© OpenStreetMap contributors © CARTO',
  }).addTo(map);
  routeLayer = L.layerGroup().addTo(map);
  runner = L.circleMarker([0, 0], { radius: 7, color: '#111', weight: 2, fillColor: '#ffd34d', fillOpacity: 1 }).addTo(map);
  map.on('click', ev => {
    const r = R(); let best = 0, bd = Infinity;
    r.st.forEach((s, i) => { const d = hav([s.lat, s.lon], [ev.latlng.lat, ev.latlng.lng]) + Math.abs(i * STEP * r.k - S.pos) * 0.01; if (d < bd) { bd = d; best = i; } });
    if (bd < 300) seek(best * STEP * r.k);
  });
}
function drawMap() {
  const r = R();
  $('covTxt').textContent = r.frames
    ? `${Math.round(r.coverage * 100)}% of the course has street imagery (${r.photos.toLocaleString()} photos). Dashed = no imagery. Click the map to jump.`
    : 'Click the map to jump.';
  if (!map) return;
  const color = r.name === 'half' ? '#2f63d6' : '#e0313d';
  routeLayer.clearLayers();
  const line = r.st.map(s => [s.lat, s.lon]);
  L.polyline(line, { color, weight: 5, opacity: .95 }).addTo(routeLayer);
  for (const [a, b] of r.gaps) L.polyline(line.slice(a, b + 2), { color: '#c9cfdb', weight: 5, dashArray: '4 6' }).addTo(routeLayer);
  for (let m = 1; m < r.total / MI; m++) {
    const s = r.st[Math.round(m * MI / r.k / STEP)];
    L.marker([s.lat, s.lon], { icon: L.divIcon({ className: '', html: `<div style="background:${color};color:#fff;border:2px solid #fff;border-radius:50%;width:20px;height:20px;font:700 10px/16px Inter;text-align:center">${m}</div>`, iconSize: [20, 20], iconAnchor: [10, 10] }), interactive: false }).addTo(routeLayer);
  }
  map.fitBounds(L.latLngBounds(line), { padding: [12, 12] });
  runner.bringToFront();
}

// ---------- controls ----------
function chips(el, items, isOn, onClick) {
  el.innerHTML = items.map((it, i) => `<button type="button" data-i="${i}" aria-pressed="${isOn(it)}">${it.html}</button>`).join('');
  el.onclick = ev => { const b = ev.target.closest('button'); if (b) onClick(items[+b.dataset.i]); };
}
function renderControls() {
  const fin = p => hms(R().total / MI * p).replace(/:\d\d$/, '');
  chips($('paceChips'), PACES.map(([l, p]) => ({ p, html: `${l}<small>${l.includes(':') ? fin(p) : mmss(p) + ' · ' + fin(p)}</small>` })),
    it => it.p === S.pace, it => setPace(it.p));
  $('paceRange').value = S.pace;
  chips($('speedChips'), SPEEDS.map(s => ({ s, html: `${s}×` })), it => it.s === S.speed, it => { S.speed = it.s; store.set('speed', it.s); renderControls(); prefetch(true); });
  const watch = R().total / MI * S.pace / S.speed;
  $('watchLen').textContent = `Whole ${S.route === 'half' ? 'half' : 'marathon'} plays in ${watch >= 3600 ? hms(watch) : mmss(watch)} at ${mmss(S.pace)}/mi, ${S.speed}× speed.`;
  chips($('mileChips'), MARKS[S.route].map(([l, m]) => ({ m, html: `${l}<small>${m}</small>` })), () => false, it => seek(it.m * MI));
  document.querySelectorAll('#routeSeg button').forEach(b => b.setAttribute('aria-pressed', b.dataset.route === S.route));
  document.documentElement.style.setProperty('--route', S.route === 'half' ? 'var(--half)' : 'var(--full)');
}
function setPace(p) { S.pace = Math.min(1200, Math.max(270, p)); store.set('pace', S.pace); renderControls(); prefetch(true); hud(); }
$('paceRange').addEventListener('input', e => setPace(+e.target.value));

function seek(pos) {
  S.pos = Math.min(R().total, Math.max(0, pos));
  prefetch(true);
  hud();
}

async function setRoute(name) {
  if (name === S.route && R().frames) return;
  const here = R().st[stationAt(S.pos)], oldPos = S.pos, oldFrac = S.pos / R().total;
  S.route = name; store.set('route', name);
  const r = R();
  let best = 0, bd = Infinity; // keep the runner at the same place on the shared streets
  r.st.forEach((s, i) => { const d = hav([s.lat, s.lon], [here.lat, here.lon]) + Math.abs(i * STEP * r.k - oldPos) * 0.002; if (d < bd) { bd = d; best = i; } });
  S.pos = bd < 40 ? best * STEP * r.k : oldFrac * r.total; // off the shared streets: same fraction of the race
  shown = null;
  renderControls(); drawProfile(); drawMap();
  if (S.token || S.demo) {
    try { await loadImagery(r); } catch (e) { return onLoadError(e); }
    drawProfile(); drawMap(); prefetch(true);
  }
}
document.querySelectorAll('#routeSeg button').forEach(b => b.addEventListener('click', () => setRoute(b.dataset.route)));

function togglePlay() {
  if (!R().frames) return openToken();
  if (S.pos >= R().total) S.pos = 0;
  S.playing = !S.playing; S.buffering = false; hud();
}
$('playBtn').addEventListener('click', togglePlay);

addEventListener('keydown', e => {
  if (e.target.closest('input,dialog')) return;
  const k = e.key;
  if (k === ' ') { e.preventDefault(); togglePlay(); }
  else if (k === 'ArrowRight' || k === 'ArrowLeft') { e.preventDefault(); seek(S.pos + (k === 'ArrowRight' ? 1 : -1) * (e.shiftKey ? MI : MI / 10)); }
  else if (k === '[' || k === ']') { const i = PACES.findIndex(p => p[1] >= S.pace); setPace(PACES[Math.min(PACES.length - 1, Math.max(0, (i < 0 ? PACES.length - 1 : i) + (k === ']' ? 1 : -1)))][1]); }
  else if (k === 'h' || k === 'H') setRoute('half');
  else if (k === 'f' || k === 'F') setRoute('full');
});

// ---------- token dialog & loading ----------
function showLoading(on, frac = 0, txt = '') {
  $('loading').hidden = !on;
  $('loadBar').style.width = `${Math.round(frac * 100)}%`;
  if (txt) $('loadTxt').textContent = txt;
}
function openToken(msg = '') {
  $('tokenInput').value = S.siteToken ? '' : S.token; // don't echo the site token
  $('tokenInput').placeholder = S.siteToken ? 'Using this site\'s built-in token. Paste your own to override.' : 'MLY|1234…|abcd…';
  $('tokenErr').textContent = msg;
  if (!$('tokenDlg').open) $('tokenDlg').showModal();
}
$('tokenBtn').addEventListener('click', () => openToken());
$('tokenForm').addEventListener('submit', async e => {
  e.preventDefault();
  const v = e.submitter?.value;
  if (v === 'demo') { S.demo = true; } else {
    const t = $('tokenInput').value.trim();
    if (!/^MLY\|/.test(t)) { $('tokenErr').textContent = 'A Mapillary client token starts with MLY|'; return; }
    S.token = t; S.siteToken = false; S.demo = false; store.set('mly_token', t);
  }
  $('tokenDlg').close();
  for (const r of Object.values(routes)) r.frames = null;
  cache.clear(); cellCache.clear(); imgById.clear(); shown = null;
  try { await loadImagery(R()); } catch (err) { return onLoadError(err); }
  drawProfile(); drawMap(); prefetch(true);
});
function onLoadError(err) {
  showLoading(false);
  const wasSite = S.siteToken;
  if (err.auth) { S.token = ''; S.siteToken = false; store.set('mly_token', null); }
  openToken(err.auth ? (wasSite ? 'This site\'s built-in Mapillary token was rejected. Paste your own client token, or update config.js.' : 'Mapillary rejected that token. Check it is the client token for your app.') : `Could not load imagery: ${err.message}. Check your connection and try again.`);
}

// ---------- main loop ----------
let last = performance.now();
function tick(now) {
  const dt = Math.min(0.1, (now - last) / 1000); last = now;
  const r = R();
  if (S.playing && r.frames) {
    const next = Math.min(r.total, S.pos + dt * mps());
    const want = frameAt(gridPos(next));
    S.buffering = !ready(want);
    if (!S.buffering) S.pos = next;
    if (S.pos >= r.total) S.playing = false;
    hud();
  }
  if (r.frames) {
    prefetch(false);
    const want = frameAt(gridPos(S.pos));
    if (ready(want) && want !== shown) show(want);
    else if (!S.playing) S.buffering = !ready(want);
  }
  if (fadeFrom) { const a = Math.min(1, (now - fadeT0) / 140); paint(a); if (a >= 1) fadeFrom = null; }
  requestAnimationFrame(tick);
}

// ---------- boot ----------
initMap();
renderControls();
drawProfile();
drawMap();
hud();
requestAnimationFrame(tick);
if (new URLSearchParams(location.search).has('demo')) { S.demo = true; setRoute(S.route); }
else if (S.token) loadImagery(R()).then(() => { drawProfile(); drawMap(); prefetch(true); }, onLoadError);
else openToken();
}
