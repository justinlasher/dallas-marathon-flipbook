/* Dallas Marathon course flipbook — Mapillary street-level imagery played along the course at race pace. */
{
'use strict';

// ---------- constants ----------
const MI = 1609.344;
const OFFICIAL = { full: 42195, half: 21097.5 };        // certified distances (m)
const STEP = 8;            // station spacing along the GPX line (m)
const MATCH_R = 20;        // max image distance from the course line (m)
const HEAD_MAX = 40;       // max angle between a flat photo and the running direction (deg); checked against Mapillary's computed heading
const FPS_CAP = 12;        // max distinct frames shown per second
const LOOKAHEAD_S = 8;     // seconds of playback to prefetch
const PANO_FOV = 100;      // horizontal field of view cut from 360° panoramas (deg)
const PANO_YAW_OFFSET = 0; // calibration if pano centre ≠ compass angle
const API = 'https://graph.mapillary.com';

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
// Coverage comes from Mapillary's vector tiles (one z14 tile ≈ 2 km square, CDN-cached):
// each lists every photo's position, heading, date and sequence. Photo URLs are looked up
// later, in small batches, only for the stretch about to play.
const tileCache = new Map();   // "x,y" -> Promise<images[]>
const imgById = new Map();
const TZ = 14;

const lon2x = (lon, n) => (lon + 180) / 360 * n;
const lat2y = (lat, n) => (1 - Math.asinh(Math.tan(rad(lat))) / Math.PI) / 2 * n;
function tilesFor(route) {
  const n = 2 ** TZ, keys = new Set();
  for (const s of route.st) for (const dy of [-0.0003, 0.0003]) for (const dx of [-0.0003, 0.0003])
    keys.add(`${Math.floor(lon2x(s.lon + dx, n))},${Math.floor(lat2y(s.lat + dy, n))}`);
  return [...keys];
}

async function fetchT(url, ms = 20000) {
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), ms);
  try { return await fetch(url, { signal: ac.signal }); } finally { clearTimeout(t); }
}
const authErr = () => Object.assign(new Error('Mapillary rejected the token.'), { auth: true });
async function getWithRetry(url, as) {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetchT(url);
      if (r.status === 401 || r.status === 403) throw authErr();
      if (r.status === 204 || r.status === 404) return null;           // empty tile
      if (r.ok) return as === 'buf' ? r.arrayBuffer() : r.json();
      if (r.status < 500 && r.status !== 429) throw Object.assign(new Error(`HTTP ${r.status}`), { final: true }); // won't improve on retry
      lastErr = new Error(`HTTP ${r.status}`);
    } catch (e) { if (e.auth || e.final) throw e; lastErr = e; }
    await new Promise(res => setTimeout(res, 500 * (attempt + 1)));
  }
  throw lastErr;
}

// Minimal Mapbox Vector Tile (protobuf) reader: just what the "image" point layer needs.
function readMVT(buf) {
  const b = new Uint8Array(buf);
  const varint = (p) => { let v = 0, s = 1, c; do { c = b[p.i++]; v += (c & 127) * s; s *= 128; } while (c & 128); return v; };
  const bigVarint = (p) => { let v = 0n, s = 0n, c; do { c = b[p.i++]; v |= BigInt(c & 127) << s; s += 7n; } while (c & 128); return v; };
  const skip = (p, wt) => { if (wt === 0) varint(p); else if (wt === 1) p.i += 8; else if (wt === 2) p.i += varint(p); else if (wt === 5) p.i += 4; };
  const str = (p, len) => new TextDecoder().decode(b.subarray(p.i, p.i += len));
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const layers = {};
  const p = { i: 0 };
  while (p.i < b.length) {
    const tag = varint(p), f = Math.floor(tag / 8), wt = tag & 7;
    if (f !== 3 || wt !== 2) { skip(p, wt); continue; }
    const end = varint(p) + p.i, L = { name: '', extent: 4096, keys: [], values: [], feats: [] };
    while (p.i < end) {
      const t2 = varint(p), f2 = Math.floor(t2 / 8), w2 = t2 & 7;
      if (f2 === 1) L.name = str(p, varint(p));
      else if (f2 === 3) L.keys.push(str(p, varint(p)));
      else if (f2 === 5) L.extent = varint(p);
      else if (f2 === 4) {
        const ve = varint(p) + p.i; let val = null;
        while (p.i < ve) {
          const t3 = varint(p), f3 = Math.floor(t3 / 8), w3 = t3 & 7;
          if (f3 === 1) val = str(p, varint(p));
          else if (f3 === 2) { val = dv.getFloat32(p.i, true); p.i += 4; }
          else if (f3 === 3) { val = dv.getFloat64(p.i, true); p.i += 8; }
          else if (f3 === 4 || f3 === 5) { const v = bigVarint(p); val = f3 === 4 ? BigInt.asIntN(64, v) : v; }
          else if (f3 === 6) { const v = bigVarint(p); val = (v >> 1n) ^ -(v & 1n); }
          else if (f3 === 7) val = !!varint(p);
          else skip(p, w3);
        }
        L.values.push(val);
      } else if (f2 === 2) {
        const fe = varint(p) + p.i, F = { tags: [], geom: [] };
        while (p.i < fe) {
          const t3 = varint(p), f3 = Math.floor(t3 / 8), w3 = t3 & 7;
          if ((f3 === 2 || f3 === 4) && w3 === 2) { const pe = varint(p) + p.i, arr = f3 === 2 ? F.tags : F.geom; while (p.i < pe) arr.push(varint(p)); }
          else skip(p, w3);
        }
        L.feats.push(F);
      } else skip(p, w2);
    }
    layers[L.name] = L;
  }
  return layers;
}

// Verified headings survive reloads: id -> computed heading (null = Mapillary has none).
const CH_KEY = 'mly_ch_v1', CH_MAX = 40000;
const knownCh = (() => { try { return new Map(Object.entries(JSON.parse(store.get(CH_KEY) || '{}'))); } catch { return new Map(); } })();
let saveChTimer = 0;
function rememberCh(im) {
  knownCh.delete(im.id); knownCh.set(im.id, im.ch);          // re-insert = most recent last
  clearTimeout(saveChTimer);
  saveChTimer = setTimeout(() => {
    while (knownCh.size > CH_MAX) knownCh.delete(knownCh.keys().next().value);
    store.set(CH_KEY, JSON.stringify(Object.fromEntries(knownCh)));
  }, 2000);
}

// Grid cells (≈50 m) that touch either course. A real z14 tile holds up to ~125,000 photos;
// only the few thousand near the course are kept.
const CG = 0.0005;
const corridor = (() => {
  const set = new Set();
  for (const r of Object.values(routes)) for (const s of r.st) {
    const i = Math.floor(s.lat / CG), j = Math.floor(s.lon / CG);
    for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) set.add(`${i + a},${j + b}`);
  }
  return set;
})();

function imagesFromTile(buf, tx, ty) {
  const L = readMVT(buf).image;
  if (!L) return [];
  const n = 2 ** TZ, out = [];
  const zz = v => (v >>> 1) ^ -(v & 1);
  const num = v => typeof v === 'bigint' ? Number(v) : v;
  for (const F of L.feats) {
    // Point geometry: MoveTo(1) with count, then zigzag dx, dy.
    const g = F.geom; if (g.length < 3) continue;
    const px = zz(g[1]), py = zz(g[2]);
    const lon = (tx + px / L.extent) / n * 360 - 180;
    const lat = deg(Math.atan(Math.sinh(Math.PI * (1 - 2 * (ty + py / L.extent) / n))));
    if (!corridor.has(`${Math.floor(lat / CG)},${Math.floor(lon / CG)}`)) continue;
    const pr = {};
    for (let i = 0; i + 1 < F.tags.length; i += 2) pr[L.keys[F.tags[i]]] = L.values[F.tags[i + 1]];
    if (pr.id == null) continue;
    out.push({
      id: String(pr.id), lat, lon,
      heading: num(pr.compass_angle) ?? 0,   // raw device compass: often wrong, re-checked later (see resolveBatch)
      ch: knownCh.get(String(pr.id)) ?? null, // Mapillary's computed heading, once looked up
      q: pr.quality_score != null ? +num(pr.quality_score) : null,
      t: num(pr.captured_at),
      pano: !!pr.is_pano, seq: pr.sequence_id != null ? String(pr.sequence_id) : null, by: '', url: null,
    });
  }
  return out;
}

function fetchTile(key) {
  if (tileCache.has(key)) return tileCache.get(key);
  const [x, y] = key.split(',').map(Number);
  const pr = getWithRetry(`https://tiles.mapillary.com/maps/vtp/mly1_public/2/${TZ}/${x}/${y}?access_token=${encodeURIComponent(S.token)}`, 'buf')
    .then(buf => buf ? imagesFromTile(buf, x, y) : []);
  pr.catch(() => tileCache.delete(key));
  tileCache.set(key, pr);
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

function loadImagery(route) {
  if (route.frames) return Promise.resolve();
  if (route.loading) return route.loading;                 // one scan per route at a time
  route.loading = (async () => {
    showLoading(true, 0, S.demo ? 'Building demo frames…' : 'Finding street photos along the course…');
    let imgs, failed = 0;
    if (S.demo) imgs = demoImages(route);
    else {
      const tiles = tilesFor(route), all = new Map();
      let done = 0, authFail = null;
      await pool(tiles, 6, async key => {
        if (authFail) return;
        try { for (const im of await fetchTile(key)) all.set(im.id, im); }
        catch (e) { if (e.auth) authFail = e; else failed++; }
        done++;
        showLoading(true, done / tiles.length, `Finding street photos along the course… ${done}/${tiles.length} map tiles, ${all.size.toLocaleString()} photos nearby${S.autoplay ? ' · will start playing when ready' : ''}`);
      });
      if (authFail) throw authFail;
      if (failed === tiles.length) throw new Error('Mapillary did not respond');
      imgs = [...all.values()];
      for (const im of imgs) if (!imgById.has(im.id)) imgById.set(im.id, im);
      imgs = imgs.map(im => imgById.get(im.id));               // share objects (and looked-up URLs) across routes
    }
    buildFrames(route, imgs);
    route.failedTiles = failed;
  })().finally(() => { route.loading = null; showLoading(false); });
  return route.loading;
}

// Pick one photo per 8 m station: close to the line, facing the running direction, recent, same sequence as the last pick.
const headingOf = im => im.ch ?? im.heading;
// A photo is off-course if its true heading (computed when known) points away from the running direction.
const facesCourse = (im, brg) => im.pano || angDiff(headingOf(im), brg) <= HEAD_MAX;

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
  route.cands = cands;
  selectFrames(route);
}

function selectFrames(route) {
  const cands = route.cands;
  const now = Date.now(), sel = new Array(route.st.length).fill(null), usedAt = new Map();
  let prevSeq = null, prevId = null;
  route.st.forEach((s, i) => {
    let best = null, bestScore = Infinity;
    for (const { im, d } of cands[i]) {
      if (im.bad) continue;                                  // URL lookup failed or image didn't load
      if (!facesCourse(im, s.brg)) continue;
      const hd = im.pano ? 0 : angDiff(headingOf(im), s.brg);
      if (usedAt.has(im.id) && im.id !== prevId) continue; // no A-B-A flicker
      const age = (now - (im.t || now)) / 3.15e10;
      const score = d + hd * 0.12 + age * 1.5 + (im.pano ? 5 : 0) - (im.seq === prevSeq ? 10 : 0)
        + (1 - (im.q ?? 0.6)) * 8                            // Mapillary's quality score (0–1)
        + (im.ch == null ? 0 : -2);                           // small nudge toward photos already verified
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
// Two steps per photo: look up its URL (batched Graph API call), then download it.
const cache = new Map(); // id -> {el, state: 'resolving'|'loading'|'ok'|'err'}
let inflight = 0, queue = [], needUrl = [], resolving = 0;
const MAX_INFLIGHT = 8, BATCH = 50, MAX_RESOLVE = 4;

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

// Look up URL + true heading without downloading (used further ahead than downloads).
function verify(im) {
  if (!im || im.demo || im.resolved || im.pending) return;
  im.pending = true; needUrl.push(im); resolveUrls();
}
function request(im) {
  if (!im || cache.has(im.id)) return;
  const entry = { el: null, state: 'loading' };
  cache.set(im.id, entry);
  if (im.demo) { entry.el = demoCanvas(im.demo); entry.state = 'ok'; return; }
  if (im.resolved) { if (im.url) { queue.push([im, entry]); pump(); } else entry.state = 'err'; }
  else { entry.state = 'resolving'; verify(im); }
}

async function resolveBatch(batch) {
  const ids = batch.map(im => im.id).join(',');
  const fields = 'id,thumb_1024_url,thumb_2048_url,creator,computed_compass_angle,camera_type';
  let got = {};
  try {
    const js = await getWithRetry(`${API}/images?image_ids=${ids}&fields=${fields}&access_token=${encodeURIComponent(S.token)}`);
    for (const o of js?.data || []) got[o.id] = o;
  } catch (e) { if (e.auth) { onLoadError(e); return; } }
  // Anything the batch call didn't return: ask for it on its own.
  await Promise.all(batch.filter(im => !got[im.id]).map(async im => {
    try { const o = await getWithRetry(`${API}/${im.id}?fields=${fields}&access_token=${encodeURIComponent(S.token)}`); if (o) got[im.id] = o; } catch { /* stays missing */ }
  }));
  let changed = false;
  for (const im of batch) {
    const o = got[im.id], entry = cache.get(im.id);
    im.pending = false; im.resolved = true;
    if (o) {
      im.url = im.pano ? (o.thumb_2048_url || o.thumb_1024_url) : (o.thumb_1024_url || o.thumb_2048_url);
      im.by = o.creator?.username || '';
      if (o.camera_type === 'spherical' || o.camera_type === 'equirectangular') im.pano = true;
      im.ch = typeof o.computed_compass_angle === 'number' ? o.computed_compass_angle : im.ch;
      rememberCh(im);
    }
    if (!im.url) { im.bad = true; changed = true; }
    // Is it still used somewhere it now turns out to face off the course?
    if (!im.pano && im.ch != null && usedOffCourse(im)) { changed = true; stats.rejected++; if (entry) { entry.state = 'err'; entry.rejected = true; } continue; }
    if (!entry || entry.state !== 'resolving') continue;     // dropped from the window meanwhile
    if (im.url) { entry.state = 'loading'; queue.push([im, entry]); } else entry.state = 'err';
  }
  if (changed) scheduleReselect();
  pump();
}
// Frames using this photo where its true heading points off the course.
function usedOffCourse(im) {
  for (const r of Object.values(routes)) {
    if (!r.frames) continue;
    for (const f of r.frames) if (f.im === im && !facesCourse(im, f.brg)) return true;
  }
  return false;
}
// Re-pick photos (cheap: candidates are kept) after lookups revealed bad ones.
let reselectTimer = 0;
const stats = { reselects: 0, rejected: 0 };
function scheduleReselect() {
  clearTimeout(reselectTimer);
  reselectTimer = setTimeout(() => {
    stats.reselects++;
    for (const r of Object.values(routes)) if (r.cands) selectFrames(r);
    for (const [id, e] of cache) if (e.rejected) cache.delete(id);
    drawProfile(); drawMap(); prefetch(true);
  }, 150);
}

function resolveUrls() {
  while (resolving < MAX_RESOLVE && needUrl.length) {
    const batch = needUrl.splice(0, BATCH);
    resolving++;
    resolveBatch(batch).finally(() => { resolving--; resolveUrls(); });
  }
}

function pump() {
  while (inflight < MAX_INFLIGHT && queue.length) {
    const [im, entry] = queue.shift();
    inflight++;
    const el = new Image();
    el.decoding = 'async';
    const done = ok => { if (ok) entry.el = el; else { im.bad = true; scheduleReselect(); } entry.state = ok ? 'ok' : 'err'; inflight--; pump(); };
    el.onload = () => done(true);
    el.onerror = () => done(false);
    el.src = im.url;
  }
}
const ready = f => {
  if (!f || !f.im) return true;
  const e = cache.get(f.im.id);
  return e?.state === 'ok' || (e?.state === 'err' && !e.rejected);
};

function trimCache(keep) {
  if (cache.size < 500) return;
  for (const [id, e] of cache) { if (cache.size < 350) break; if (!keep.has(id) && (e.state === 'ok' || e.state === 'err')) cache.delete(id); }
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
  const keep = new Set(), want = [], check = [], step = gridStep();
  const ahead = Math.max(400, mps() * LOOKAHEAD_S);
  const end = Math.min(R().total, S.pos + ahead), endCheck = Math.min(R().total, S.pos + 2 * ahead);
  for (let p = gridPos(S.pos); p <= endCheck; p += step) {
    const f = frameAt(p);
    if (!f?.im || keep.has(f.im.id)) continue;
    keep.add(f.im.id);
    (p <= end ? want : check).push(f.im);
  }
  // Drop queued (not yet started) downloads that fell out of the window, e.g. after a seek.
  queue = queue.filter(([im]) => { if (keep.has(im.id)) return true; cache.delete(im.id); return false; });
  needUrl = needUrl.filter(im => { if (keep.has(im.id)) return true; im.pending = false; if (cache.get(im.id)?.state === 'resolving') cache.delete(im.id); return false; });
  for (const im of want) request(im);
  for (const im of check) verify(im);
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
    const rel = ((f.brg - headingOf(f.im) + PANO_YAW_OFFSET) % 360 + 540) % 360 - 180;
    let sx = (iw / 2 + rel / 360 * iw - sw / 2 + iw) % iw;
    const sy = Math.max(0, ih / 2 - sh / 2 - ih * 0.05); // tilt up ~9° so the capture car's hood mostly drops out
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
  if (f?.im && !cache.get(f.im.id)?.el) return;   // failed download: keep the previous picture
  if (f === shown || (f?.im && f.im === shown?.im)) { shown = f; return; }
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
  if (map && map._loaded && runner && !map.getBounds().pad(-0.1).contains(runner.getLatLng())) map.panTo(runner.getLatLng(), { animate: false });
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
  const st = R().st;  // a map has no bounds until it has a view; set one before anything asks for it
  map.fitBounds(L.latLngBounds(st.map(s => [s.lat, s.lon])), { padding: [12, 12] });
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
    ? `${Math.round(r.coverage * 100)}% of the course has street imagery (${r.photos.toLocaleString()} photos). Dashed = no imagery.${r.failedTiles ? ` ${r.failedTiles} map tile(s) didn't load; reload to retry.` : ''} Click the map to jump.`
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
  if (S.token || S.demo) start();
}
document.querySelectorAll('#routeSeg button').forEach(b => b.addEventListener('click', () => setRoute(b.dataset.route)));

function togglePlay() {
  if (!R().frames) {
    if (!S.token && !S.demo) return openToken();
    S.autoplay = !S.autoplay;                    // start as soon as the scan finishes
    $('loadTxt').textContent = S.autoplay ? 'Will start playing as soon as the photos are found…' : 'Finding street photos along the course…';
    return;
  }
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
    let t = $('tokenInput').value.trim();
    if (!t && /^MLY\|/.test(CFG_TOKEN)) { t = CFG_TOKEN; store.set('mly_token', null); }   // empty = use the site's token
    if (!/^MLY\|/.test(t)) { $('tokenErr').textContent = 'A Mapillary client token starts with MLY|'; return; }
    S.siteToken = t === CFG_TOKEN; S.token = t; S.demo = false;
    if (!S.siteToken) store.set('mly_token', t);
  }
  $('tokenDlg').close();
  const key = `${S.demo}|${S.token}`;
  if (key !== loadedWith) {                       // only rescan when the source actually changed
    loadedWith = key;
    for (const r of Object.values(routes)) { r.frames = null; r.loading = null; }
    cache.clear(); tileCache.clear(); imgById.clear(); queue = []; needUrl = []; shown = null;
  }
  start();
});
let loadedWith = '';
async function start() {
  try { await loadImagery(R()); } catch (err) { return onLoadError(err); }
  drawProfile(); drawMap(); prefetch(true);
  if (S.autoplay && R().frames) { S.autoplay = false; S.playing = true; S.buffering = false; hud(); }
}
function onLoadError(err) {
  S.autoplay = false; S.playing = false;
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
    if (ready(want) && (want?.im !== shown?.im || !shown)) show(want);
    else if (!S.playing) S.buffering = !ready(want);
  }
  if (fadeFrom) { const a = Math.min(1, (now - fadeT0) / 140); paint(a); if (a >= 1) fadeFrom = null; }
  requestAnimationFrame(tick);
}

// ---------- boot ----------
// ?debug exposes internals for automated checks (read-only use).
if (new URLSearchParams(location.search).has('debug')) window.__fb = { routes, S, stats, selectFrames, get shown() { return shown; } };
initMap();
renderControls();
drawProfile();
drawMap();
hud();
requestAnimationFrame(tick);
if (new URLSearchParams(location.search).has('demo')) S.demo = true;
loadedWith = `${S.demo}|${S.token}`;
if (S.token || S.demo) start(); else openToken();
}
