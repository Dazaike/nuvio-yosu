#!/usr/bin/env node
// Every Yosu provider as its own Stremio-style addon, served by ONE process on ONE port, for a device on YOUR home network
// (cookie-bound sites like nepu.is only work from the IP that solved the challenge). Node >= 18.   node server.js
//
//   http://<ip>:7861/                       index: one manifest URL per provider
//   http://<ip>:7861/<id>/manifest.json     add THIS in Nuvio (Addons), one per provider
//   http://<ip>:7861/<id>/stream/<type>/<imdb or tmdb:id>.json
//
// Providers are the unchanged files from the repo's providers/ (same code path as the Nuvio plugin), run in a vm sandbox with the globals they
// expect (fetch, URL, Buffer, require("cheerio-without-node-native"), require("crypto-js") ...). Provider settings (cookies, resolution
// filters, ...) come from config.json -> providers.<id>, the same keys the plugin settings gear uses.
// Nepu additionally gets a persistent page cache, lazy playlists and an IPv4 segment proxy (/nepu/play, /nepu/s), see the NEPU block.
// PROVIDERS=id,id (env) loads only those providers, e.g. a second loopback-only copy that just mints tokens.
'use strict';
const http = require('http'), https = require('https'), fs = require('fs'), path = require('path'), vm = require('vm'), zlib = require('zlib'), crypto = require('crypto'), os = require('os');
// Cookies belong to the home IPv4 address: never let Node reach a site over IPv6 on a dual-stack network. Both settings are needed
// (IPv4 first in DNS order AND no happy-eyeballs race, otherwise a slow IPv4 connect lets an IPv6 attempt win).
require('dns').setDefaultResultOrder('ipv4first');
require('net').setDefaultAutoSelectFamily(false);

const ROOT = __dirname;   // config.json and cache/ live here
// providers/ and manifest.json sit one level up in the repo, or next to this file when the folder is deployed on its own
const REPO = fs.existsSync(path.join(ROOT, 'manifest.json')) ? ROOT : path.join(ROOT, '..');
let cfg = {};
try { cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')); } catch (e) { /* optional */ }
const PORT = +process.env.PORT || cfg.port || 7861;
const HOST = process.env.HOST || cfg.host || '0.0.0.0';
const VERBOSE = !!process.env.VERBOSE;
const TMDB_KEY = cfg.tmdb_key || '439c478a771f35c05022f9feabcca01c';   // the public key the providers themselves use
const MANIFEST = JSON.parse(fs.readFileSync(path.join(REPO, 'manifest.json'), 'utf8'));
const DISABLED = new Set(cfg.disabled || []);
const ONLY = (process.env.PROVIDERS || '').split(',').filter(Boolean);
// A token_url (moanatv: pass_url) on another port means a different server mints that token, so this one does not try to.
const delegated = c => { const u = String(c.token_url || c.pass_url || ''); return !!u && !u.includes(':' + PORT + '/'); };
const stamp = () => new Date().toTimeString().slice(0, 8);

// ---------------------------------------------------------------------------------------------------------------------------
// persistent cache (gzip files) + small in-memory layer, for the slow stable requests (TMDB lookups, nepu search/title pages)
// ---------------------------------------------------------------------------------------------------------------------------
const CACHE_DIR = path.join(ROOT, 'cache');
fs.mkdirSync(CACHE_DIR, { recursive: true });
const MEM_MAX = 40, DAY = 864e5, HOUR = 36e5;
const mem = new Map();
const fileOf = k => path.join(CACHE_DIR, crypto.createHash('sha1').update(k).digest('hex') + '.gz');
function ttlFor(u) {
  let x; try { x = new URL(u); } catch (e) { return 0; }
  if (x.hostname === 'api.themoviedb.org') return 30 * DAY;
  if (x.hostname === 'nepu.is' && /^\/(search|movie|show)\//.test(x.pathname)) return 12 * HOUR;
  return 0;
}
function cacheGet(k, ttl) {
  let e = mem.get(k);
  if (!e) { try { e = JSON.parse(zlib.gunzipSync(fs.readFileSync(fileOf(k)))); } catch (_) { return null; } }
  if (Date.now() - e.t > ttl) return null;
  mem.delete(k); mem.set(k, e);
  if (mem.size > MEM_MAX) mem.delete(mem.keys().next().value);
  return e;
}
function cacheSet(k, body, ctype) {
  const e = { t: Date.now(), body, ctype };
  mem.delete(k); mem.set(k, e);
  if (mem.size > MEM_MAX) mem.delete(mem.keys().next().value);
  fs.writeFile(fileOf(k), zlib.gzipSync(JSON.stringify(e)), () => { });
}
function cacheDel(k) { mem.delete(k); try { fs.unlinkSync(fileOf(k)); } catch (_) { } }
function prune() {
  let n = 0;
  for (const f of fs.readdirSync(CACHE_DIR)) {
    const p = path.join(CACHE_DIR, f);
    try { if (Date.now() - fs.statSync(p).mtimeMs > 30 * DAY) { fs.unlinkSync(p); n++; } } catch (_) { }
  }
  return n;
}
// fetch handed to a provider: caches the stable GETs, passes everything else straight through. `touched` records what was used.
function makeFetch(touched) {
  return async function (url, opts) {
    const u = String(url);
    const method = String((opts && opts.method) || 'GET').toUpperCase();
    const ttl = method === 'GET' ? ttlFor(u) : 0;
    const site = u.indexOf('https://nepu.is/') === 0;
    if (ttl) {
      const e = cacheGet(u, ttl);
      if (e) { touched.push({ k: u, hit: true, site }); return new Response(e.body, { status: 200, headers: { 'content-type': e.ctype || 'text/html' } }); }
    }
    const r = await fetch(u, opts);
    if (!ttl || r.status !== 200) return r;
    const body = await r.text();
    const ctype = r.headers.get('content-type') || 'text/html';
    if (body.length > 500) cacheSet(u, body, ctype);
    touched.push({ k: u, hit: false, site });
    return new Response(body, { status: 200, headers: { 'content-type': ctype } });
  };
}

// ---------------------------------------------------------------------------------------------------------------------------
// providers
// ---------------------------------------------------------------------------------------------------------------------------
function loadModule(names) {
  for (const n of names) { try { return require(n); } catch (e) { /* try next */ } }
  throw new Error('missing npm module ' + names[0] + ' (run: npm install)');
}
const MODULES = {
  'cheerio-without-node-native': () => loadModule(['cheerio-without-node-native', 'cheerio']),
  'crypto-js': () => loadModule(['crypto-js'])
};
function sandboxRequire(name) {
  if (!MODULES[name]) throw new Error('provider asked for unsupported module ' + name);
  return MODULES[name]();
}

class Provider {
  constructor(s) {
    this.id = s.id;
    this.name = s.name;
    this.description = s.description || '';
    this.types = (s.supportedTypes || ['movie', 'tv']).map(t => (t === 'tv' ? 'series' : t));
    this.script = new vm.Script(fs.readFileSync(path.join(REPO, s.filename), 'utf8'), { filename: path.basename(s.filename) });
    this.settings = Object.assign({}, (cfg.providers || {})[s.id]);
    this.cur = { logs: [], touched: [] };
    this.chain = Promise.resolve();
    this.main = null;
  }
  // `log` receives console output, `touched` the cache bookkeeping of that sandbox's fetch
  sandbox(log, fetchFn) {
    const sb = {
      console: { log: log, info: log, warn: log, error: log, debug: () => { } },
      fetch: fetchFn, setTimeout, clearTimeout, setInterval, clearInterval, URL, URLSearchParams, Buffer, TextEncoder, TextDecoder, atob, btoa,
      AbortController, Headers, Response, Request, FormData, crypto: crypto.webcrypto, require: sandboxRequire, SCRAPER_SETTINGS: this.settings,
      module: { exports: {} }
    };
    sb.global = sb;
    vm.createContext(sb);
    sb.exports = sb.module.exports;
    this.script.runInContext(sb);
    return sb;
  }
  mainSandbox() {
    if (!this.main) {
      const self = this;
      const f = makeFetch({ push: x => self.cur.touched.push(x) });
      this.main = this.sandbox((...a) => self.cur.logs.push(a.join(' ')), f);
      if (this.id === 'nepu') this.main.LAZY_RELAY = true;   // stream rows carry "nepu-lazy:" placeholders; /nepu/play creates the real playlist on demand
    }
    return this.main;
  }
  // One request at a time per provider: keeps logs and cache bookkeeping exact, and the provider's own in-memory caches warm.
  queue(fn) {
    const p = this.chain.then(fn, fn);
    this.chain = p.catch(() => { });
    return p;
  }
  async runOnce(ids, mt) {
    this.cur = { logs: [], touched: [] };
    const sb = this.mainSandbox();
    // CommonJS-style providers export getStreams through module.exports, the others define it as a global
    const streams = await (sb.module.exports.getStreams || sb.getStreams)(String(ids.tmdb), mt, ids.season ? +ids.season : undefined, ids.episode ? +ids.episode : undefined);
    return { streams: Array.isArray(streams) ? streams : [], logs: this.cur.logs, touched: this.cur.touched };
  }
  async run(ids, mt) {
    if (this.id === 'moanatv' && !MOANA_MANUAL && !delegated(this.settings)) { const p = await moanaPassNow(); if (p) this.settings.pass = p.pass; }
    return this.queue(async () => {
      let r = await this.runOnce(ids, mt);
      const stale = r.touched.filter(x => x.hit && x.site);
      if (!r.streams.length && stale.length) {   // a cached page may be outdated (site re-uploaded): drop it and try once live
        stale.forEach(x => cacheDel(x.k));
        r = await this.runOnce(ids, mt);
        r.logs.unshift('retried live after dropping ' + stale.length + ' cached page(s)');
      }
      r.hits = r.touched.filter(x => x.hit).length;
      return r;
    });
  }
}

const providers = new Map();
for (const s of MANIFEST.scrapers) {
  if (s.enabled === false || DISABLED.has(s.id) || (ONLY.length && !ONLY.includes(s.id))) continue;
  try { providers.set(s.id, new Provider(s)); } catch (e) { console.log('skipping ' + s.id + ': ' + e.message); }
}

// moanatv. bot-check pass (Turnstile, valid ~2 h): minted in a real Chrome by moanatv-pass.js and renewed before it expires. The providers
// get it through their settings, a Nuvio plugin fetches it from /moanatv/pass. config.json -> providers.moanatv.pass overrides the minting.
const MOANA_MANUAL = String(((cfg.providers || {}).moanatv || {}).pass || '');
let moanaPass = null, moanaMint = null, moanaFailAt = 0;
const moanaFresh = min => !!moanaPass && moanaPass.exp * 1000 - Date.now() > min * 60000;
function mintMoanaPass() {
  if (moanaMint || Date.now() - moanaFailAt < 120000) return moanaMint || Promise.resolve(null);   // one at a time, 2 min pause after a failure
  moanaMint = require('./moanatv-pass.js').mintPass().then(v => {
    moanaPass = v;
    console.log('[' + stamp() + '] moanatv pass minted, valid until ' + new Date(v.exp * 1000).toTimeString().slice(0, 8));
    return v;
  }, e => {
    moanaFailAt = Date.now();
    console.log('[' + stamp() + '] moanatv pass mint failed: ' + (e && e.message || e));
    return null;
  }).then(v => { moanaMint = null; return v; });
  return moanaMint;
}
async function moanaPassNow() {   // a pass good for 10+ more minutes; the stale one (or null) when minting fails
  if (!moanaFresh(10)) await mintMoanaPass();
  return moanaPass;
}

// cinelite.st API clearance (Turnstile, valid 24 h, bound to the User-Agent of the Chrome that earned it): minted by cinelite-clearance.js
// and renewed before it expires; a Nuvio plugin fetches it from /cinelite/clearance. config.json -> providers.cinelite.clearance
// (+ user_agent) overrides the minting.
const CINE_CFG = (cfg.providers || {}).cinelite || {};
const CINE_MANUAL = String(CINE_CFG.clearance || ''), CINE_MANUAL_UA = String(CINE_CFG.user_agent || '');
let cineTok = null, cineMint = null, cineFailAt = 0;
const cineFresh = min => !!cineTok && cineTok.exp * 1000 - Date.now() > min * 60000;
function mintCineTok() {
  if (cineMint || Date.now() - cineFailAt < 120000) return cineMint || Promise.resolve(null);   // one at a time, 2 min pause after a failure
  cineMint = require('./cinelite-clearance.js').mintClearance().then(v => {
    cineTok = v;
    console.log('[' + stamp() + '] cinelite clearance minted, valid until ' + new Date(v.exp * 1000).toTimeString().slice(0, 8));
    return v;
  }, e => {
    cineFailAt = Date.now();
    console.log('[' + stamp() + '] cinelite clearance mint failed: ' + (e && e.message || e));
    return null;
  }).then(v => { cineMint = null; return v; });
  return cineMint;
}
async function cineTokNow() {   // a clearance good for 90+ more minutes; the stale one (or null) when minting fails
  if (!cineFresh(90)) await mintCineTok();
  return cineTok && cineFresh(0) ? cineTok : null;
}

// reelby.st entry cookie (__Host-vesper-entry, ~6 h, bound to the User-Agent of the browser that earned it). The site shows a visible
// Turnstile checkbox, so the box never fetches it: the user's own browser pushes it (yosu-plugin/tools/reelby-cookie-push) with
// POST /reelby/entry {entry, ua[, exp]} and the plugin reads GET /reelby/entry -> {entry, ua, exp}. Kept in memory and in
// .reelby-entry.json. POST only from loopback / private addresses. config.json -> providers.reelby.cookie (+ user_agent) overrides.
const REEL_CFG = (cfg.providers || {}).reelby || {};
const REEL_MANUAL = String(REEL_CFG.cookie || ''), REEL_MANUAL_UA = String(REEL_CFG.user_agent || '');
const REEL_FILE = process.env.REELBY_STORE || path.join(ROOT, '.reelby-entry.json');
let reelTok = null;
try { reelTok = JSON.parse(fs.readFileSync(REEL_FILE, 'utf8')); } catch (e) { /* none yet */ }
const reelValid = () => !!reelTok && typeof reelTok.entry === 'string' && reelTok.exp * 1000 > Date.now();
const isPrivateAddr = a => /^(::1|127(\.\d+){3}|10(\.\d+){3}|192\.168(\.\d+){2}|172\.(1[6-9]|2\d|3[01])(\.\d+){2}|169\.254(\.\d+){2}|f[cd][0-9a-f]{2}:.*|fe80:.*)$/i.test(String(a || '').replace(/^::ffff:/i, ''));
async function reelStore(req, res) {
  if (!isPrivateAddr(req.socket.remoteAddress)) return send(res, 403, { error: 'forbidden', hint: 'the cookie can only be stored from the local network' });
  let b;
  try { b = await readJson(req, 8192); } catch (e) { return send(res, 400, { error: String(e.message) }); }
  const entry = String(b && b.entry || '').trim(), ua = String(b && b.ua || '').trim();
  if (!/^[A-Za-z0-9._~+\/=-]{20,2000}$/.test(entry) || !/^[\x20-\x7e]{10,400}$/.test(ua)) return send(res, 400, { error: 'bad-body', hint: 'expected {entry: cookie value, ua: User-Agent}' });
  const now = Math.floor(Date.now() / 1000);
  const exp = Number.isFinite(+b.exp) && +b.exp > now ? Math.min(+b.exp, now + 24 * 3600) : now + 6 * 3600;   // the cookie's own expiry when sent
  reelTok = { entry, ua, exp };
  try { fs.writeFileSync(REEL_FILE, JSON.stringify(reelTok), { mode: 0o600 }); } catch (e) { console.log('[' + stamp() + '] reelby entry: could not save ' + REEL_FILE + ': ' + e.message); }
  console.log('[' + stamp() + '] reelby entry cookie stored (' + entry.length + ' chars), valid until ' + new Date(exp * 1000).toTimeString().slice(0, 8));
  return send(res, 200, { ok: true, exp });
}

// koddo.to player session (cookie sid, valid 24 h, bound to the User-Agent + sec-ch-ua of the Chrome that earned it): minted by
// koddo-session.js at startup, then renewed in the background before it expires; a Nuvio plugin fetches it from /koddo/session.
// config.json -> providers.koddo.sid (+ user_agent, sec_ch_ua) overrides the minting.
const KODDO_CFG = (cfg.providers || {}).koddo || {};
const KODDO_MANUAL = String(KODDO_CFG.sid || ''), KODDO_MANUAL_UA = String(KODDO_CFG.user_agent || '');
let koddoSess = null, koddoMint = null, koddoFailAt = 0;
const koddoFresh = min => !!koddoSess && koddoSess.exp * 1000 - Date.now() > min * 60000;
function mintKoddoSess() {
  if (koddoMint || Date.now() - koddoFailAt < 120000) return koddoMint || Promise.resolve(null);   // one at a time, 2 min pause after a failure
  koddoMint = require('./koddo-session.js').mintSession().then(v => {
    koddoSess = v;
    console.log('[' + stamp() + '] koddo session minted, valid until ' + new Date(v.exp * 1000).toTimeString().slice(0, 8));
    return v;
  }, e => {
    koddoFailAt = Date.now();
    console.log('[' + stamp() + '] koddo session mint failed: ' + (e && e.message || e));
    return null;
  }).then(v => { koddoMint = null; return v; });
  return koddoMint;
}
async function koddoSessNow() {   // a session good for 90+ more minutes; the stale one (or null) when minting fails
  if (!koddoFresh(90)) await mintKoddoSess();
  return koddoSess && koddoFresh(0) ? koddoSess : null;
}

// Nuvio id -> TMDB id (results are stable; the fetch cache keeps them 30 d)
const lookup = makeFetch([]);
async function resolveIds(type, rawId) {
  const parts = decodeURIComponent(rawId).split(':');
  if (parts[0] === 'tmdb' && /^\d+$/.test(parts[1] || '')) return { tmdb: parts[1], season: parts[2], episode: parts[3] };
  if (!/^tt\d+$/.test(parts[0])) return null;
  const r = await lookup('https://api.themoviedb.org/3/find/' + parts[0] + '?api_key=' + TMDB_KEY + '&external_source=imdb_id');
  if (!r.ok) return null;
  const d = await r.json();
  const first = type === 'series' ? (d.tv_results || [])[0] || (d.movie_results || [])[0] : (d.movie_results || [])[0] || (d.tv_results || [])[0];
  return first ? { tmdb: String(first.id), season: parts[1], episode: parts[2] } : null;
}

const inflight = new Map();
function streamsFor(p, type, id) {
  const key = p.id + '/' + type + '/' + id;
  if (inflight.has(key)) return inflight.get(key);
  const job = (async () => {
    const ids = await resolveIds(type, id);
    if (!ids) return { streams: [], logs: ['unsupported or unknown id ' + id], hits: 0 };
    return p.run(ids, type === 'series' ? 'tv' : 'movie');
  })().finally(() => inflight.delete(key));
  inflight.set(key, job);
  return job;
}

function toStremio(p, s, origin) {
  const lazy = typeof s.url === 'string' && s.url.indexOf('nepu-lazy:') === 0;
  const o = { name: s.name, title: s.title, description: s.description };
  o.url = lazy ? origin + '/nepu/play/' + Buffer.from(decodeURIComponent(s.url.slice('nepu-lazy:'.length))).toString('base64url') + '.m3u8' : s.url;
  if (s.subtitles && s.subtitles.length) o.subtitles = s.subtitles.map((x, i) => ({ id: p.id + '-' + i, url: x.url, lang: x.lang || 'en' }));
  o.behaviorHints = { notWebReady: true, bingeGroup: p.id + '-' + (s.quality || '') };
  if (!lazy && s.headers && Object.keys(s.headers).length) o.behaviorHints.proxyHeaders = { request: s.headers };
  return o;
}

// ---------------------------------------------------------------------------------------------------------------------------
// NEPU: lazy playlists + IPv4 segment proxy
// ---------------------------------------------------------------------------------------------------------------------------
// "nepu-lazy:<embed id>|<page>" becomes a URL on THIS server (same host the client used to reach us, so it works over LAN or Tailscale).
// The playlist is created when the player asks for it, so nothing expires while the list is on screen. The CDN ties each segment link to
// the IP that created the playlist (and the TV's player prefers IPv6), so segments are streamed through here over IPv4 only.
let playSb = null;
function playSandbox() {
  if (!playSb) playSb = providers.get('nepu').sandbox(a => { if (VERBOSE) console.log('    [play] ' + a); }, makeFetch([]));
  return playSb;
}
// Token = base64url("<embed id>|<page url>"): only [A-Za-z0-9_-], so nothing in the player's stack can decode or split it.
function parseToken(token) {
  let raw = token;
  if (/^[A-Za-z0-9_-]+$/.test(token)) raw = Buffer.from(token, 'base64url').toString('utf8');
  else { try { raw = decodeURIComponent(token); } catch (e) { /* keep as is */ } }
  const i = raw.indexOf('|');
  const id = raw.slice(0, i), pageUrl = raw.slice(i + 1);
  return i > 0 && /^\d+$/.test(id) && /^https:\/\/nepu\.is\/(movie|show)\//.test(pageUrl) ? { id, pageUrl } : null;
}
// One tap makes the player ask several times within a second or two; they share one playlist.
const PLAY_TTL = 60 * 1000;
const playCache = new Map();
function playlistFor(token) {
  const t = parseToken(token);
  if (!t) return Promise.resolve(null);
  const hit = playCache.get(token);
  if (hit && Date.now() - hit.t < PLAY_TTL) return hit.p;
  const p = (async () => {
    const sb = playSandbox();
    sb.applyAppSettings();
    const relay = await sb.relayUrl(t.id, t.pageUrl);
    const text = relay ? await sb.siteText(relay, { headers: { Referer: t.pageUrl } }, 'playlist') : '';
    if (text.indexOf('#EXTM3U') !== 0) { cacheDel(t.pageUrl); return { error: relay ? 'playlist request failed' : 'no relay url (page may be outdated)' }; }
    return { text };
  })();
  playCache.set(token, { t: Date.now(), p });
  p.then(r => { if (!r.text) playCache.delete(token); }, () => playCache.delete(token));
  for (const [k, v] of playCache) if (Date.now() - v.t > PLAY_TTL) playCache.delete(k);
  return p;
}
const segAgent = new https.Agent({ keepAlive: true, family: 4, maxSockets: 32 });
const SEG_RE = /^https:\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)*\.maho-cdn\.com)\/cdn-m3u8\?payload=([A-Za-z0-9._~-]+)$/;
function rewriteSegments(text, origin) {
  let direct = 0;
  const out = text.split('\n').map(l => {
    const t = l.trim();
    if (!t || t[0] === '#') return l;
    const m = SEG_RE.exec(t);
    if (m) return origin + '/nepu/s/' + m[1] + '/' + m[2];
    direct++;
    return l;
  }).join('\n');
  if (direct) console.log('    warning: ' + direct + ' playlist line(s) did not match the CDN pattern and were left pointing at the CDN');
  return out;
}
// The CDN answers 429 when one IP opens many segment requests at once, so at most SEG_MAX upstream requests run at a time. A 429/503 is
// retried with a short backoff; a stalled attempt (10 s of silence) or a reset connection is retried on a fresh connection, only while
// nothing has been sent to the player yet.
const SEG_MAX = 3;
let segActive = 0;
const segQueue = [];
function segAcquire() {
  return new Promise(resolve => {
    const go = () => {
      segActive++;
      let released = false;
      resolve(() => { if (released) return; released = true; segActive--; const next = segQueue.shift(); if (next) next(); });
    };
    if (segActive < SEG_MAX) go(); else segQueue.push(go);
  });
}
async function proxySegment(req, res, host, payload) {
  if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.maho-cdn\.com$/.test(host) || !/^[A-Za-z0-9._~-]+$/.test(payload)) return send(res, 400, 'bad segment');
  const headers = {};
  if (req.headers.range) headers.Range = req.headers.range;
  const release = await segAcquire();
  if (res.destroyed) return release();
  let cur = null, finished = false;
  const done = () => { if (!finished) { finished = true; release(); } };
  res.on('close', () => { if (!res.writableFinished && cur) cur.destroy(); done(); });
  (function attempt(n) {
    let gotResponse = false;
    const up = cur = https.request({ host, path: '/cdn-m3u8?payload=' + payload, method: req.method === 'HEAD' ? 'HEAD' : 'GET', agent: segAgent, family: 4, headers }, ur => {
      gotResponse = true;
      if ((ur.statusCode === 429 || ur.statusCode === 503) && n < 3 && !res.headersSent) {
        ur.resume();
        const wait = Math.min(2000, (+ur.headers['retry-after'] || 0) * 1000 || 300 * (n + 1));
        console.log('    segment upstream ' + ur.statusCode + ' on ' + host + ', retry ' + (n + 1) + ' in ' + wait + ' ms');
        return setTimeout(() => { if (!res.destroyed) attempt(n + 1); }, wait);
      }
      up.setTimeout(20000);
      const h = { 'Cache-Control': 'no-store' };
      for (const k of ['content-type', 'content-length', 'content-range', 'accept-ranges']) if (ur.headers[k]) h[k] = ur.headers[k];
      res.writeHead(ur.statusCode, h);
      ur.pipe(res);
      ur.on('error', () => res.destroy());
    });
    up.setTimeout(10000, () => up.destroy(new Error('timeout')));
    up.on('error', e => {
      if (res.headersSent || res.destroyed) return res.destroy();
      if (!gotResponse && n < 3) { console.log('    segment upstream ' + (e.code || e.message) + ' on ' + host + ', retry ' + (n + 1)); return attempt(n + 1); }
      send(res, 502, 'upstream ' + (e.code || e.message));
    });
    up.end();
  })(0);
}

// ---------------------------------------------------------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------------------------------------------------------
function send(res, status, obj) {
  const body = typeof obj === 'string' ? obj : JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': typeof obj === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Cache-Control': 'no-store' });
  res.end(body);
}
const originOf = req => 'http://' + (req.headers.host || ('127.0.0.1:' + PORT));
function manifestFor(p) {
  return {
    id: 'local.yosu.' + p.id,
    version: String(MANIFEST.version || '1.0.0'),
    name: p.name,
    description: p.description + ' (Yosu, via your own home network)',
    resources: ['stream'],
    types: p.types,
    idPrefixes: ['tt', 'tmdb:'],
    catalogs: []
  };
}
function indexText(origin) {
  return 'Yosu addons. Add each one you want in Nuvio (Addons) as its own URL:\n\n' +
    [...providers.values()].map(p => '  ' + p.name.padEnd(14) + origin + '/' + p.id + '/manifest.json').join('\n') + '\n';
}

// ---------------------------------------------------------------------------------------------------------------------------
// ADMIN: per-provider settings (SCRAPER_SETTINGS). The box listens on 0.0.0.0, so these routes answer only to a loopback peer that
// also addressed us as a loopback host and sent no Origin header (= not a web page in a browser: no CSRF, no DNS rebinding).
// Changes are written to config.json (other keys kept) and take effect on the next request, no restart.
// ---------------------------------------------------------------------------------------------------------------------------
const isLoopback = req => /^(::1|127(\.\d+){3}|::ffff:127(\.\d+){3})$/.test(req.socket.remoteAddress || '') &&
  /^(127(\.\d+){3}|localhost|\[::1\])(:\d+)?$/i.test(req.headers.host || '') && !req.headers.origin;
const adminSend = (res, status, obj) => {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
};
function readJson(req, cap) {
  return new Promise((ok, no) => {
    const c = []; let n = 0;
    req.on('data', d => { n += d.length; if (n > cap) { no(new Error('body too large')); req.destroy(); } else c.push(d); });
    req.on('end', () => { try { ok(JSON.parse(Buffer.concat(c).toString('utf8') || '{}')); } catch (e) { no(new Error('bad JSON')); } });
    req.on('error', no);
  });
}
// The provider's own settings screen (header/info/text/select/toggle rows), exactly what the Nuvio gear shows.
function schemaOf(p) {
  if (!p.schema) {
    let rows = [];
    try {
      const sb = p.mainSandbox(), f = sb.module.exports.onSettings || sb.onSettings;
      if (typeof f === 'function') rows = JSON.parse(JSON.stringify(f()));
    } catch (e) { console.log('onSettings of ' + p.id + ' failed: ' + (e && e.message)); }
    p.schema = Array.isArray(rows) ? rows : [];
  }
  return p.schema;
}
// `set` maps key -> new value (string, boolean) or null to clear it. Returns what changed (key names only).
function saveSettings(p, set) {
  const rows = new Map(schemaOf(p).filter(r => r && r.key && r.type !== 'header' && r.type !== 'info').map(r => [r.key, r]));
  const clean = {};
  for (const [k, v] of Object.entries(set || {})) {
    const row = rows.get(k);
    if (!row) throw new Error('unknown setting "' + k + '" for ' + p.id);
    if (v === null || v === '') { clean[k] = null; continue; }
    if (row.type === 'toggle') { if (typeof v !== 'boolean') throw new Error(k + ' must be true or false'); clean[k] = v; }
    else if (row.type === 'select') {
      if (!(row.options || []).some(o => o.value === v)) throw new Error(k + ': not one of the options');
      clean[k] = v;
    } else {
      if (typeof v !== 'string' || v.length > 8192) throw new Error(k + ' must be text of at most 8192 characters');
      clean[k] = v.trim() || null;
    }
  }
  const file = path.join(ROOT, 'config.json');
  let disk = {};
  try { disk = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw new Error('config.json is not valid JSON, refusing to overwrite it'); }
  const all = disk.providers && typeof disk.providers === 'object' ? disk.providers : (disk.providers = {});
  const cur = Object.assign({}, all[p.id]);
  const changed = [], cleared = [];
  for (const [k, v] of Object.entries(clean)) {
    if (v === null) { if (k in cur) { delete cur[k]; cleared.push(k); } } else if (cur[k] !== v) { cur[k] = v; changed.push(k); }
  }
  if (Object.keys(cur).length) all[p.id] = cur; else delete all[p.id];
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(disk, null, 2) + '\n');
  fs.renameSync(tmp, file);
  cfg.providers = all;
  p.settings = Object.assign({}, cur);
  p.main = null;   // the next request builds a fresh sandbox that sees the new SCRAPER_SETTINGS (a running request keeps its own)
  if (p.id === 'nepu') playSb = null;
  return { changed, cleared };
}
async function admin(req, res, pn) {
  if (!isLoopback(req)) return adminSend(res, 403, { error: 'admin routes are only reachable from this machine' });
  if (req.method === 'GET' && pn === '/_admin/settings') {
    const out = {};
    for (const p of providers.values()) out[p.id] = { name: p.name, schema: schemaOf(p), values: p.settings };
    return adminSend(res, 200, { providers: out });
  }
  if (req.method === 'POST' && pn === '/_admin/settings') {
    if (!/^application\/json/i.test(req.headers['content-type'] || '')) return adminSend(res, 415, { error: 'send application/json' });
    const body = await readJson(req, 256 << 10);
    const p = providers.get(body.id);
    if (!p) return adminSend(res, 404, { error: 'unknown provider' });
    if (!body.set || typeof body.set !== 'object' || Array.isArray(body.set)) return adminSend(res, 400, { error: 'expected {"id": ..., "set": {key: value|null}}' });
    let r;
    try { r = saveSettings(p, body.set); } catch (e) { return adminSend(res, 400, { error: String(e.message || e) }); }
    console.log('[' + stamp() + '] settings ' + p.id + ': set [' + r.changed.join(', ') + '] cleared [' + r.cleared.join(', ') + ']');
    return adminSend(res, 200, { ok: true, id: p.id, values: p.settings });
  }
  return adminSend(res, 404, { error: 'not found' });
}

const server = http.createServer(async (req, res) => {
  const t0 = Date.now();
  // access log: one line per request, so a failing player can be diagnosed from the log alone
  res.on('finish', () => { if (/^\/nepu\/s\//.test(req.url) && res.statusCode < 400) return; console.log('  req ' + req.method + ' ' + String(req.url).slice(0, 70) + ' -> ' + res.statusCode + ' (' + (Date.now() - t0) + ' ms) ua=' + String(req.headers['user-agent'] || '-').slice(0, 40) + (req.headers.range ? ' range=' + req.headers.range : '') + ' bytes=' + (res.getHeader('content-length') || '?')); });
  res.on('close', () => { if (!res.writableFinished) console.log('  req ' + req.method + ' ' + String(req.url).slice(0, 70) + ' ABORTED by client after ' + (Date.now() - t0) + ' ms'); });
  try {
    if (req.method === 'OPTIONS') return send(res, 204, '');
    const url = new URL(req.url, 'http://x');
    const pn = url.pathname;
    if (pn === '/') return send(res, 200, indexText(originOf(req)));
    if (pn === '/health') return send(res, 200, { ok: true, providers: [...providers.keys()] });
    if (pn.startsWith('/_admin/')) return await admin(req, res, pn);
    if (pn === '/moanatv/pass' && providers.has('moanatv')) {
      if (MOANA_MANUAL) return send(res, 200, { pass: MOANA_MANUAL, exp: Math.floor(Date.now() / 1000) + 900 });
      const p = await moanaPassNow();
      return p ? send(res, 200, { pass: p.pass, exp: p.exp }) : send(res, 503, { error: 'could not mint a moanatv pass, see the box log' });
    }

    if (pn === '/cinelite/clearance') {
      if (CINE_MANUAL && CINE_MANUAL_UA) return send(res, 200, { clearance: CINE_MANUAL, ua: CINE_MANUAL_UA, exp: Math.floor(Date.now() / 1000) + 900 });
      const c = await cineTokNow();
      return c ? send(res, 200, { clearance: c.clearance, ua: c.ua, exp: c.exp }) : send(res, 503, { error: 'could not mint a cinelite clearance (needs Chrome and an invisible Turnstile check), see the box log' });
    }

    if (pn === '/reelby/entry') {
      if (req.method === 'POST') return await reelStore(req, res);
      if (REEL_MANUAL && REEL_MANUAL_UA) return send(res, 200, { entry: REEL_MANUAL, ua: REEL_MANUAL_UA, exp: Math.floor(Date.now() / 1000) + 900 });
      if (reelValid()) return send(res, 200, { entry: reelTok.entry, ua: reelTok.ua, exp: reelTok.exp });
      return send(res, 503, { error: 'no-cookie', hint: 'open reelby.st in your normal browser; the extension sends the cookie' });
    }

    if (pn === '/koddo/session') {
      if (KODDO_MANUAL && KODDO_MANUAL_UA) return send(res, 200, { sid: KODDO_MANUAL, ua: KODDO_MANUAL_UA, sua: String(KODDO_CFG.sec_ch_ua || ''), exp: Math.floor(Date.now() / 1000) + 900 });
      const k = await koddoSessNow();
      return k ? send(res, 200, { sid: k.sid, ua: k.ua, sua: k.sua, exp: k.exp }) : send(res, 503, { error: 'could not mint a koddo session (needs Chrome and an invisible Turnstile check), see the box log' });
    }

    const pm = /^\/nepu\/play\/(.+?)\.m3u8$/.exec(pn);
    if (pm && providers.has('nepu')) {
      const r = await playlistFor(pm[1]);
      console.log('[' + stamp() + '] nepu play -> ' + (r && r.text ? 'playlist ' + (r.text.length >> 10) + ' KB' : (r && r.error) || 'bad token') + ', ' + (Date.now() - t0) + ' ms');
      if (!r || !r.text) return send(res, r ? 502 : 400, r ? r.error : 'bad token');
      // Sent as-is, never compressed: some players ask for gzip themselves and then do not decompress (ExoPlayer: "Input does not start with the #EXTM3U header").
      const body = Buffer.from(rewriteSegments(r.text, originOf(req)), 'utf8');
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Content-Length': body.length, 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
      return res.end(body);
    }
    const sm = /^\/nepu\/s\/([^/]+)\/([^/]+)$/.exec(pn);
    if (sm && providers.has('nepu')) return proxySegment(req, res, sm[1], sm[2]);

    const m = /^\/([\w-]+)\/(manifest\.json|stream\/(movie|series)\/(.+)\.json)?$/.exec(pn);
    const p = m && providers.get(m[1]);
    if (!p) return send(res, 404, { error: 'not found' });
    if (m[2] === 'manifest.json') return send(res, 200, manifestFor(p));
    if (!m[2]) return send(res, 200, p.name + ' addon running. Add this in Nuvio:  ' + originOf(req) + '/' + p.id + '/manifest.json\n');
    const r = await streamsFor(p, m[3], m[4]);
    console.log('[' + stamp() + '] ' + p.id + ' ' + m[3] + ' ' + decodeURIComponent(m[4]) + ' -> ' + r.streams.length + ' stream(s), ' + (Date.now() - t0) + ' ms, ' + r.hits + ' cache hit(s), settings: ' + (Object.keys(p.settings).join(',') || 'none'));
    if (VERBOSE || !r.streams.length) r.logs.forEach(l => console.log('    ' + l));
    const out = { streams: r.streams.map(s => toStremio(p, s, originOf(req))) };
    if (url.searchParams.get('logs') === '1' && isLoopback(req)) out.logs = r.logs.map(l => String(l).slice(0, 300));   // the dashboard's cookie check reads these
    return send(res, 200, out);
  } catch (e) {
    console.log('ERROR', req.url, e && e.stack || e);
    send(res, 500, { streams: [], error: String(e && e.message || e) });
  }
});

server.listen(PORT, HOST, () => {
  const pruned = prune();
  console.log('Yosu box v' + MANIFEST.version + ' listening on ' + HOST + ':' + PORT + ' with ' + providers.size + ' providers' + (pruned ? ' (pruned ' + pruned + ' old cache files)' : ''));
  const bases = ['http://127.0.0.1:' + PORT];
  if (HOST === '0.0.0.0') try {
    const ifs = os.networkInterfaces();
    Object.keys(ifs).forEach(n => ifs[n].forEach(a => { if (a.family === 'IPv4' && !a.internal) bases.push('http://' + a.address + ':' + PORT); }));
  } catch (e) { /* some Android builds block interface listing */ }
  console.log(bases.map(indexText).join('\n'));
  if (providers.has('moanatv') && !MOANA_MANUAL && !delegated(providers.get('moanatv').settings)) {
    mintMoanaPass();
    setInterval(() => { if (!moanaFresh(30)) mintMoanaPass(); }, 5 * 60000);
  }
  if (providers.has('cinelite') && !(CINE_MANUAL && CINE_MANUAL_UA) && !delegated(CINE_CFG)) {
    mintCineTok();
    setInterval(() => { if (!cineFresh(120)) mintCineTok(); }, 10 * 60000);
  }
  if (providers.has('koddo') && !(KODDO_MANUAL && KODDO_MANUAL_UA) && !delegated(KODDO_CFG)) {
    mintKoddoSess();
    setInterval(() => { if (!koddoFresh(120)) mintKoddoSess(); }, 10 * 60000);
  }
});
