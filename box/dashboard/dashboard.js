#!/usr/bin/env node
// Yosu dashboard: test every provider of a yosu-box from one page. UI: public/ (built from ui/). Zero dependencies, Node >= 18.
//   node dashboard.js            -> http://127.0.0.1:7900   (env DASH_PORT, DASH_HOST, YOSU_BASE)
// The browser only talks to this server; this server talks to yosu-box and probes stream URLs (arbitrary headers, no CORS).
'use strict';
const http = require('http'), fs = require('fs'), path = require('path');

const PORT = +process.env.DASH_PORT || 7900;
const HOST = process.env.DASH_HOST || '127.0.0.1';
const DEFAULT_BASE = (process.env.YOSU_BASE || 'http://127.0.0.1:7861').replace(/\/+$/, '');
const TEST_TIMEOUT = 120e3, PROBE_TIMEOUT = 10e3, PLAYLIST_CAP = 2 << 20;

const send = (res, code, body, type) => {
  const buf = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  res.writeHead(code, { 'Content-Type': type || 'application/json; charset=utf-8', 'Content-Length': buf.length, 'Cache-Control': 'no-store' });
  res.end(buf);
};

function baseOf(q) {
  const b = String(q.get('base') || DEFAULT_BASE).trim().replace(/\/+$/, '');
  if (!/^https?:\/\/[^/\s]+$/i.test(b)) throw new Error('bad base URL (expected http://host:port)');
  return b;
}

async function getJson(url, ms) {
  const r = await fetch(url, { signal: AbortSignal.timeout(ms), headers: { accept: 'application/json' } }).catch(e => { throw new Error(e.name === 'TimeoutError' ? 'timeout' : String((e.cause && (e.cause.code || e.cause.message)) || e.message)); });
  const text = await r.text();
  let j = null; try { j = JSON.parse(text); } catch (_) { /* not json */ }
  return { status: r.status, json: j, text };
}

// ---- /api/providers ---------------------------------------------------------------------------------------------------------
async function apiProviders(q) {
  const base = baseOf(q);
  const h = await getJson(base + '/health', 8e3);
  if (!h.json || !Array.isArray(h.json.providers)) throw new Error('not a yosu-box (/health -> HTTP ' + h.status + ')');
  const providers = await Promise.all(h.json.providers.map(async id => {
    try {
      const m = (await getJson(base + '/' + id + '/manifest.json', 8e3)).json || {};
      return { id, name: m.name || id, description: m.description || '', types: m.types || [], manifestUrl: base + '/' + id + '/manifest.json' };
    } catch (e) { return { id, name: id, description: '', types: [], manifestUrl: base + '/' + id + '/manifest.json' }; }
  }));
  return { base, providers };
}

// ---- /api/settings ----------------------------------------------------------------------------------------------------------
// Per-provider settings live in the box (config.json -> providers.<id>, handed to the provider as SCRAPER_SETTINGS). The box serves
// them to this machine only, so the box must be a local one. Secret or long text values never reach the browser: it only gets a
// short preview, and an empty field means "keep the saved value".
const SECRET = /cookie|clearance|token|secret|pass|auth|key/i;
const mask = (k, v) => {
  const s = String(v);
  if (typeof v !== 'string' || (!SECRET.test(k) && s.length <= 40)) return { value: v };
  return { masked: true, length: s.length, preview: s.length <= 12 ? '…' : SECRET.test(k) ? '…' + s.slice(-4) : s.slice(0, 4) + '…' + s.slice(-4) };
};
async function boxAdmin(base, init) {
  const r = await fetch(base + '/_admin/settings', Object.assign({ signal: AbortSignal.timeout(10e3) }, init)).catch(e => { throw new Error(e.name === 'TimeoutError' ? 'timeout' : String((e.cause && (e.cause.code || e.cause.message)) || e.message)); });
  const j = await r.json().catch(() => null);
  if (!r.ok || !j) throw new Error((j && j.error) || 'HTTP ' + r.status + ' from ' + base + '/_admin/settings (a box older than the settings feature? restart it)');
  return j;
}
async function apiSettings(q) {
  const base = baseOf(q), j = await boxAdmin(base, {});
  const providers = {};
  for (const [id, p] of Object.entries(j.providers)) {
    const values = {};
    for (const [k, v] of Object.entries(p.values || {})) values[k] = mask(k, v);
    providers[id] = { name: p.name, schema: p.schema, values };
  }
  return { base, providers };
}
async function apiSettingsSave(q, body) {
  const base = baseOf(q);
  const j = await boxAdmin(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: body.id, set: body.set }) });
  const values = {};
  for (const [k, v] of Object.entries(j.values || {})) values[k] = mask(k, v);
  return { ok: true, id: j.id, values };
}

// ---- /api/test --------------------------------------------------------------------------------------------------------------
const textOf = s => [s.name, s.title, s.description].filter(Boolean).join(' ');
function parseQuality(t) {
  const m = /\b(2160p|4k|uhd|1440p|1080p|720p|576p|480p|360p)\b/i.exec(t);
  return m ? m[1].toLowerCase().replace('uhd', '2160p').replace('4k', '2160p') : '';
}
function parseSize(t) {
  const m = /(\d+(?:[.,]\d+)?)\s?(GB|GiB|MB|MiB)\b/i.exec(t);
  return m ? m[1].replace(',', '.') + ' ' + m[2].toUpperCase().replace('IB', 'B') : '';
}
function normalize(s) {
  const t = textOf(s);
  const req = s.behaviorHints && s.behaviorHints.proxyHeaders && s.behaviorHints.proxyHeaders.request;
  const headers = req && Object.keys(req).length ? req : null;
  return {
    name: s.name || '', title: s.title || '', description: s.description || '',
    url: s.url || '', quality: parseQuality(t), size: parseSize(t),
    headers, needsHeaders: !!headers, subtitles: Array.isArray(s.subtitles) ? s.subtitles.length : 0,
  };
}
async function apiTest(q) {
  const base = baseOf(q);
  const id = String(q.get('id') || ''), type = q.get('type') === 'series' ? 'series' : 'movie';
  const imdb = String(q.get('imdb') || '').trim();
  if (!/^[\w-]+$/.test(id)) throw new Error('bad provider id');
  if (!/^(tt\d+|tmdb:\d+)$/.test(imdb)) throw new Error('title must be an IMDb id (tt123) or tmdb:ID');
  let vid = imdb;
  if (type === 'series') {
    const s = parseInt(q.get('season'), 10), e = parseInt(q.get('episode'), 10);
    if (!(s >= 0) || !(e >= 0)) throw new Error('series needs season and episode');
    vid += ':' + s + ':' + e;
  }
  const url = base + '/' + id + '/stream/' + type + '/' + encodeURIComponent(vid).replace(/%3A/gi, ':') + '.json';
  const t0 = Date.now();
  try {
    const r = await getJson(url + (q.get('logs') === '1' ? '?logs=1' : ''), TEST_TIMEOUT);
    const ms = Date.now() - t0;
    if (r.status !== 200 || !r.json) return { id, ok: false, ms, status: r.status, error: (r.json && r.json.error) || ('HTTP ' + r.status + ' ' + r.text.slice(0, 200)), streams: [], url };
    const streams = (r.json.streams || []).map(normalize);
    // Cloudflare challenge seen by the provider: only that one log line is passed on, never the whole log
    const cf = (Array.isArray(r.json.logs) ? r.json.logs : []).find(l => /cloudflare|cf_clearance|challenge|\b403\b/i.test(l));
    return { id, ok: true, ms, status: 200, error: r.json.error || '', streams, url, cf: cf ? String(cf).slice(0, 200) : '' };
  } catch (e) {
    return { id, ok: false, ms: Date.now() - t0, status: 0, error: e.message === 'timeout' ? 'timeout after ' + TEST_TIMEOUT / 1e3 + ' s' : String(e.message || e), streams: [], url };
  }
}

// ---- /api/probe -------------------------------------------------------------------------------------------------------------
async function readBody(r, cap) {
  if (!r.body) return Buffer.alloc(0);
  const chunks = []; let n = 0;
  const reader = r.body.getReader();
  try {
    while (n < cap) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value)); n += value.length;
    }
  } finally { reader.cancel().catch(() => { }); }
  return Buffer.concat(chunks).subarray(0, cap);
}
async function apiProbe(body) {
  const url = String(body.url || '');
  if (!/^https?:\/\//i.test(url)) throw new Error('url must be http(s)');
  const headers = {};
  for (const [k, v] of Object.entries(body.headers || {})) headers[k] = String(v);
  const t0 = Date.now();
  const deadline = AbortSignal.timeout(PROBE_TIMEOUT);
  const out = { url, ok: false, status: 0, contentType: '', contentLength: '', finalUrl: url, ms: 0, kind: 'other' };
  try {
    let r = await fetch(url, { headers: { ...headers, Range: 'bytes=0-1023' }, redirect: 'follow', signal: deadline });
    let buf = await readBody(r, 1024);
    let head = buf.toString('latin1', 0, 16);
    const ct = () => r.headers.get('content-type') || '';
    const isM3u8 = /\.m3u8(\?|#|$)/i.test(r.url) || /mpegurl/i.test(ct()) || head.startsWith('#EXTM3U');
    if (isM3u8 && r.ok) {
      // playlists are small: fetch the whole thing (no Range) to count variants / segments
      r = await fetch(url, { headers, redirect: 'follow', signal: deadline });
      buf = await readBody(r, PLAYLIST_CAP);
      head = buf.toString('latin1', 0, 16);
    }
    out.status = r.status; out.ok = r.ok; out.finalUrl = r.url; out.contentType = ct();
    const cr = r.headers.get('content-range'), cl = r.headers.get('content-length');
    out.contentLength = cr ? cr.split('/')[1] || '' : (cl || '');
    out.acceptRanges = r.headers.get('accept-ranges') || '';
    if (isM3u8) {
      const text = buf.toString('utf8');
      out.kind = 'hls';
      out.m3u8 = { valid: text.startsWith('#EXTM3U'), variants: (text.match(/^#EXT-X-STREAM-INF/gm) || []).length, segments: (text.match(/^#EXTINF/gm) || []).length, bytes: buf.length, head: text.slice(0, 200) };
      if (!out.m3u8.valid) out.ok = false;
    } else {
      out.kind = /^video\//i.test(out.contentType) || /\.(mp4|mkv|webm|ts)(\?|$)/i.test(r.url) ? 'video' : 'other';
      out.head = buf.toString('latin1', 0, 4).replace(/[^\x20-\x7e]/g, '.');
      if (/html|json|text\/plain/i.test(out.contentType)) { out.ok = false; out.note = 'looks like a web page, not media: ' + buf.toString('utf8', 0, 120).replace(/\s+/g, ' '); }
    }
  } catch (e) {
    out.error = e.name === 'TimeoutError' ? 'timeout after ' + PROBE_TIMEOUT / 1e3 + ' s' : String((e.cause && e.cause.message) || e.message || e);
  }
  out.ms = Date.now() - t0;
  return out;
}

// ---- server -----------------------------------------------------------------------------------------------------------------
const readPost = req => new Promise((ok, no) => {
  const c = []; let n = 0;
  req.on('data', d => { n += d.length; if (n > 1 << 20) { no(new Error('body too large')); req.destroy(); } else c.push(d); });
  req.on('end', () => { try { ok(JSON.parse(Buffer.concat(c).toString('utf8') || '{}')); } catch (e) { no(new Error('bad JSON')); } });
  req.on('error', no);
});

// ---- static UI (built from ui/, served from public/) -----------------------------------------------------------------------
const PUBLIC = path.join(__dirname, 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.woff': 'font/woff', '.png': 'image/png', '.ico': 'image/x-icon', '.map': 'application/json; charset=utf-8' };
function serveStatic(res, pn) {
  let rel;
  try { rel = decodeURIComponent(pn).replace(/^\/+/, ''); } catch (_) { return send(res, 400, { error: 'bad path' }); }
  let file = path.join(PUBLIC, rel || 'index.html');
  if (file !== PUBLIC && !file.startsWith(PUBLIC + path.sep)) return send(res, 403, { error: 'forbidden' });
  let st = fs.existsSync(file) && fs.statSync(file);
  if (st && st.isDirectory()) { file = path.join(file, 'index.html'); st = fs.existsSync(file) && fs.statSync(file); }
  if (!st) {
    if (path.extname(rel)) return send(res, 404, { error: 'not found' });
    file = path.join(PUBLIC, 'index.html');   // single-page app: unknown routes get the shell
    if (!fs.existsSync(file)) return send(res, 404, { error: 'UI not built: run npm run build in dashboard/ui' });
  }
  const ext = path.extname(file).toLowerCase();
  if (ext === '.html') return send(res, 200, fs.readFileSync(file, 'utf8').replace('__DEFAULT_BASE__', DEFAULT_BASE), 'text/html; charset=utf-8');
  const buf = fs.readFileSync(file);
  res.writeHead(200, { 'Content-Type': TYPES[ext] || 'application/octet-stream', 'Content-Length': buf.length, 'Cache-Control': 'public, max-age=31536000, immutable' });
  res.end(buf);
}

http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://x'), pn = u.pathname, q = u.searchParams;
    // a web page on another origin must not be able to rewrite cookies or make this server fetch URLs: JSON content type forces a CORS preflight (never granted here), Origin must be us
    if (req.method === 'POST' && (!/^application\/json/i.test(req.headers['content-type'] || '') || (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host))) return send(res, 403, { error: 'forbidden' });
    if (req.method === 'GET' && pn === '/api/providers') return send(res, 200, await apiProviders(q));
    if (req.method === 'GET' && pn === '/api/settings') return send(res, 200, await apiSettings(q));
    if (req.method === 'POST' && pn === '/api/settings') return send(res, 200, await apiSettingsSave(q, await readPost(req)));
    if (req.method === 'GET' && pn === '/api/test') return send(res, 200, await apiTest(q));
    if (req.method === 'POST' && pn === '/api/probe') return send(res, 200, await apiProbe(await readPost(req)));
    if (req.method === 'GET' && !pn.startsWith('/api/')) return serveStatic(res, pn);
    send(res, 404, { error: 'not found' });
  } catch (e) {
    send(res, 400, { error: String(e && e.message || e) });
  }
}).listen(PORT, HOST, () => console.log('Yosu dashboard: http://' + (HOST === '0.0.0.0' ? '127.0.0.1' : HOST) + ':' + PORT + '  (yosu-box: ' + DEFAULT_BASE + ')'));
