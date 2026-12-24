// SnugTV (snugtv.one) provider for Nuvio. Promise chains, plain ES5. No Buffer / TextEncoder / TextDecoder / crypto.subtle / WebAssembly.
//
// How snugtv.one plays something (recon in README):
//   snugtv.one/watch/movie/<tmdb>  or  /watch/tv/<tmdb>/<season>/<episode>   ->  <iframe src="https://vidly.pro/movie/<tmdb>"> (tv: /tv/<tmdb>/<s>/<e>)
//   The vidly.pro page is server-rendered Next.js. Its RSC payload carries  { sealed, token, meta }:
//     sealed = "v1.<base64url>"  a JSON blob XOR-ed with a keyed stream cipher (key constant lives in the player bundle, see unseal()).
//              It holds { provider, servers[], streams[], failed[] }: the server list and the streams of the FIRST server that works.
//              It can be null: the same blob then comes from /api/sources with an empty provider.
//     token  = per-title ticket for the API
//     meta   = null when TMDB does not know the title/episode (the servers then happily return unrelated videos, so this is the existence check)
//   Other servers:  GET https://vidly.pro/api/sources?kind=<movie|tv>&provider=<id>&t=<token>&tmdb=<id>[&s=<season>&e=<episode>]
//                   -> the same sealed format as plain text.
// The HLS hosts need a browser-like User-Agent (some 403 okhttp) and Orbit needs Referer https://vidly.pro/, so every stream carries both.

var SITE = 'https://vidly.pro';
var EMBEDDER = 'https://snugtv.one/';
var USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
var STREAM_HEADERS = { 'User-Agent': USER_AGENT, 'Referer': SITE + '/' };
var SEAL_KEY = 'vY7#qL2!mZ9@wK4$';
var REQUEST_TIMEOUT_MS = 20000;
var PAGE_TIMEOUT_MS = 30000;
var CACHE_MS = 5 * 60 * 1000;
var MAX_SUBS = 2;
var CONCURRENCY = 3;           // the API answers 429 to a burst of requests; Nuvio's own fetch is blocking, so this only matters elsewhere
var DEBUG = true;
var T0 = Date.now();
function log() { if (DEBUG) console.log.apply(console, ['[SnugTV +' + (Date.now() - T0) + 'ms]'].concat([].slice.call(arguments))); }

// Servers by label (the id of the Edge server differs per media type). Order = what "Auto (Best)" prefers.
var SERVERS = [
  { key: 'zephyr', label: 'Zephyr', on: true, desc: 'adaptive up to 4K, H.264 fMP4' },
  { key: 'orbit', label: 'Orbit', on: true, desc: '1080p, plus a 4K entry when available' },
  { key: 'edge', label: 'Edge', on: true, desc: '1080p HLS, several audio languages' },
  { key: 'ember', label: 'Ember', on: true, desc: '1080p HLS, several audio languages' },
  { key: 'comet', label: 'Comet', on: true, desc: '720p HLS, AES-128' },
  { key: 'flux', label: 'Flux', on: true, desc: '720p HLS, French and English audio' },
  { key: 'citadel', label: 'Citadel', on: true, desc: '720p/480p HLS with subtitle files' },
  { key: 'prism', label: 'Prism', on: true, desc: 'HEVC, 480p, many dubs' },
  { key: 'nimbus', label: 'Nimbus', on: true, desc: 'last resort: TS segments behind a 64-byte fake PNG header, not verified on ExoPlayer' }
];
var BY_KEY = {};
SERVERS.forEach(function (s) { BY_KEY[s.key] = s; });
function serverKey(label) { return String(label || '').toLowerCase(); }

// ---- settings ----
function settings() { return (typeof SCRAPER_SETTINGS !== 'undefined' && SCRAPER_SETTINGS) || {}; }
function isOn(v, dflt) { return v === undefined || v === null || v === '' ? dflt : (v === true || v === 'true'); }
function serverEnabled(key) {
  var s = BY_KEY[key];
  if (key === 'nimbus') return nimbusMode() !== 'never';
  return !!s && isOn(settings()['srv_' + key], s.on);
}
// Nimbus's segments start with a 64-byte PNG header before the MPEG-TS data. A player that scans for the sync byte copes, others may not,
// so by default Nimbus is only offered when no other server has the title.
function nimbusMode() { var v = String(settings().nimbus || ''); return v === 'always' || v === 'never' ? v : 'fallback'; }

function onSettings() {
  var out = [{ type: 'header', label: 'SnugTV servers' }];
  SERVERS.forEach(function (s) {
    if (s.key !== 'nimbus') out.push({ type: 'toggle', key: 'srv_' + s.key, label: s.label, description: s.desc, defaultValue: s.on });
  });
  out.push({
    type: 'select', key: 'nimbus', label: 'Nimbus (' + BY_KEY.nimbus.desc + ')', defaultValue: 'fallback',
    options: [{ label: 'Only when nothing else has the title', value: 'fallback' }, { label: 'Always list it', value: 'always' }, { label: 'Never', value: 'never' }]
  });
  out.push({ type: 'toggle', key: 'subs', label: 'Attach English subtitles', defaultValue: true });
  out.push({ type: 'info', label: 'Auto (Best) is the best enabled server for the title; each other server is listed on its own.' });
  return out;
}

// ---- tiny runtime helpers ----
// Runs task functions (each returning a promise) with at most n in flight; resolves to the results in task order.
function runPool(tasks, n) {
  var results = new Array(tasks.length), next = 0;
  function worker() {
    if (next >= tasks.length) return Promise.resolve();
    var i = next++;
    return tasks[i]().then(function (v) { results[i] = v; return worker(); });
  }
  var workers = [];
  for (var k = 0; k < Math.min(n, tasks.length); k++) workers.push(worker());
  return Promise.all(workers).then(function () { return results; });
}
function withTimeout(p, ms, what, ctl) {
  if (typeof setTimeout !== 'function') return p;
  return new Promise(function (resolve, reject) {
    var t = setTimeout(function () { try { if (ctl) ctl.abort(); } catch (e) {} reject(new Error('timeout ' + what)); }, ms);
    p.then(function (v) { clearTimeout(t); resolve(v); }, function (e) { clearTimeout(t); reject(e); });
  });
}
function get(url, headers, ms) {
  var ctl = typeof AbortController === 'function' ? new AbortController() : null;
  var opts = { headers: headers };
  if (ctl) opts.signal = ctl.signal;
  return withTimeout(fetch(url, opts), ms || REQUEST_TIMEOUT_MS, url, ctl);
}
function pageHeaders() {
  return { 'User-Agent': USER_AGENT, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'en-US,en;q=0.9', 'Referer': EMBEDDER };
}
function apiHeaders(path) {
  return { 'User-Agent': USER_AGENT, 'Accept': '*/*', 'Accept-Language': 'en-US,en;q=0.9', 'Referer': SITE + path };
}

// ---- the "v1." sealed payload (port of the player bundle's tg()) ----
var B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
function b64urlBytes(s) {
  var map = {}, i;
  for (i = 0; i < 64; i++) map[B64URL.charAt(i)] = i;
  map['+'] = 62; map['/'] = 63;
  var out = [], buf = 0, bits = 0;
  for (i = 0; i < s.length; i++) {
    var v = map[s.charAt(i)];
    if (v === undefined) continue;
    buf = (buf << 6) | v; bits += 6;
    if (bits >= 8) { bits -= 8; out.push((buf >> bits) & 255); buf &= (1 << bits) - 1; }
  }
  return out;
}
function utf8Decode(b) {
  var s = '', i = 0;
  while (i < b.length) {
    var c = b[i++];
    if (c < 0x80) s += String.fromCharCode(c);
    else if (c < 0xe0) s += String.fromCharCode(((c & 31) << 6) | (b[i++] & 63));
    else if (c < 0xf0) { s += String.fromCharCode(((c & 15) << 12) | ((b[i] & 63) << 6) | (b[i + 1] & 63)); i += 2; }
    else {
      var cp = ((c & 7) << 18) | ((b[i] & 63) << 12) | ((b[i + 1] & 63) << 6) | (b[i + 2] & 63); i += 3;
      cp -= 0x10000; s += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 1023));
    }
  }
  return s;
}
function unseal(str) {
  if (typeof str !== 'string' || str.indexOf('v1.') !== 0) throw new Error('bad payload');
  var raw = b64urlBytes(str.slice(3));
  var nonce = raw.slice(0, 12), data = raw.slice(12);
  var st = [], k, i;
  for (k = 0; k < 4; k++) {
    var x = (0x811c9dc5 ^ Math.imul(0x9e3779b9, k)) >>> 0;
    for (i = 0; i < SEAL_KEY.length; i++) x = Math.imul(x ^ SEAL_KEY.charCodeAt(i), 0x1000193) >>> 0;
    for (i = 0; i < nonce.length; i++) x = Math.imul(x ^ nonce[i], 0x1000193) >>> 0;
    st.push(x);
  }
  var a = st[0], b = st[1], c = st[2], d = st[3], r = 0;
  for (i = 0; i < data.length; i++) {
    if ((i & 3) === 0) {
      c >>>= 0; d >>>= 0; b >>>= 0; a >>>= 0;
      var e = (a + b) | 0;
      a = b ^ (b >>> 9);
      b = (c + (c << 3)) | 0;
      c = (((c << 21) | (c >>> 11)) + (e = (e + (d = (d + 1) | 0)) | 0)) | 0;
      r = e >>> 0;
    }
    data[i] ^= (r >>> ((i & 3) * 8)) & 255;
  }
  return JSON.parse(utf8Decode(data));
}

// ---- reading the vidly page without a DOM or a big regex ----
// In the HTML the Next.js payload is JSON-escaped, so a property looks like  \"token\":\"abc\"  (backslash-quote).
function escapedProp(html, name) {
  var needle = '\\"' + name + '\\":\\"';
  var i = html.indexOf(needle);
  if (i < 0) return null;
  i += needle.length;
  var j = html.indexOf('\\"', i);
  return j < 0 ? null : html.slice(i, j);
}
// "sealed" is either inline (v1....) or a reference "$17" to a text chunk  "17:T<hexlen>,<data>"  streamed in the following pushes.
function readSealed(html) {
  var ref = escapedProp(html, 'sealed');
  if (!ref) return null;
  if (ref.indexOf('v1.') === 0) return ref;
  if (ref.charAt(0) !== '$') return null;
  var id = ref.slice(1);
  var at = html.indexOf('\\n' + id + ':T');
  if (at < 0) return null;
  var comma = html.indexOf(',', at);
  var len = parseInt(html.slice(at + id.length + 4, comma), 16), pos = comma + 1, data = '', PUSH = 'self.__next_f.push([1,"', END = '"])</script>';
  for (var guard = 0; guard < 64 && data.length < len; guard++) {
    var end = html.indexOf(END, pos);
    if (end < 0) { data += html.slice(pos); break; }
    data += html.slice(pos, end);
    var nx = html.indexOf(PUSH, end);
    if (nx < 0) break;
    pos = nx + PUSH.length;
  }
  return data.length >= len ? data.slice(0, len) : null;
}
// meta is null when TMDB does not know the title or episode.
function metaOf(html) {
  var m = html.indexOf('\\"meta\\":');
  if (m < 0) return undefined;
  if (html.substr(m + 9, 4) === 'null') return null;
  var part = html.slice(m + 9, m + 700);
  var y = escapedProp(part, 'year');
  return { title: escapedProp(part, 'title') || '', year: y && /^\d{4}$/.test(y) ? y : '' };
}

function apiPath(kind, tmdb, season, episode) {
  var p = '/api/sources?kind=' + kind + '&tmdb=' + encodeURIComponent(tmdb);
  if (kind === 'tv') p += '&s=' + season + '&e=' + episode;
  return p;
}

// The page streams its HTML only after the servers have been tried one by one (up to ~15 s for something that does not exist),
// so a season TMDB does not have is rejected first through the cheap episode-list endpoint the player itself uses.
function seasonExists(tmdb, season) {
  var path = '/api/episodes?kind=tv&tmdb=' + encodeURIComponent(tmdb) + '&s=' + season;
  return get(SITE + path, apiHeaders('/tv/' + tmdb + '/' + season + '/1')).then(function (r) {
    log('HTTP', r.status, path);
    return r.ok ? r.json() : null;
  }).then(function (j) { return !(j && j.error); }).catch(function (err) {
    log('episode list check failed (continuing):', String(err && err.message || err));
    return true;
  });
}

function loadPage(kind, tmdb, season, episode) {
  var path = kind === 'tv' ? '/tv/' + encodeURIComponent(tmdb) + '/' + season + '/' + episode : '/movie/' + encodeURIComponent(tmdb);
  // vidly answers every dynamic request only after ~10-17 s, and now and then with a 502 after that: one retry if there is time left (Nuvio kills the whole call at 45 s)
  function fetchPage() {
    return get(SITE + path, pageHeaders(), PAGE_TIMEOUT_MS).then(function (r) {
      log('HTTP', r.status, path);
      if (r.status >= 502 && r.status <= 504 && Date.now() - T0 < 20000) return fetchPage();
      if (!r.ok) throw new Error('page HTTP ' + r.status);
      return r.text();
    });
  }
  return withTimeout(fetchPage(), PAGE_TIMEOUT_MS + 10000, 'page body').then(function (html) {
    var meta = metaOf(html);
    var token = escapedProp(html, 'token');
    var sealed = readSealed(html);
    if (meta === null) return { missing: true };
    if (!token) throw new Error('page without token');
    return (sealed ? Promise.resolve(unseal(sealed)) : loadServer(kind, tmdb, season, episode, token, ''))
      .then(function (data) { return { token: token, data: data, title: meta && meta.title, year: meta && meta.year }; });
  });
}

function loadServer(kind, tmdb, season, episode, token, id) {
  var base = apiPath(kind, tmdb, season, episode) + '&provider=' + encodeURIComponent(id) + '&t=' + encodeURIComponent(token);
  var path = kind === 'tv' ? '/tv/' + tmdb + '/' + season + '/' + episode : '/movie/' + tmdb;
  function once() { return get(SITE + base, apiHeaders(path)); }
  return once().then(function (r) { return r.status === 503 || r.status === 429 ? once() : r; }).then(function (r) {
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.text();
  }).then(function (t) { return unseal(String(t).replace(/^\s+|\s+$/g, '')); });
}

// ---- turning payload streams into Nuvio streams ----
function heightText(h) {
  if (h >= 2000) return '2160p';
  if (h >= 1000) return '1080p';
  if (h >= 700) return '720p';
  if (h > 0) return h + 'p';
  return '';
}
function topHeight(master) {
  var h = 0, re = /#EXT-X-STREAM-INF:[^\n]*RESOLUTION=\d+x(\d+)/g, m;
  while ((m = re.exec(master))) h = Math.max(h, +m[1]);
  return h;
}
function isEnglish(s) {
  var t = (s.language || '') + ' ' + (s.label || '');
  return /english|original/i.test(t);
}
function englishSubs(list) {
  var out = [], seen = {}, i, vtt = [], other = [];
  for (i = 0; i < (list || []).length; i++) {
    var s = list[i];
    if (!s || !s.url || !/^en/i.test(String(s.lang || ''))) continue;
    (/\.vtt(\?|$)/i.test(s.url) ? vtt : other).push(s);
  }
  vtt.concat(other).forEach(function (s) {
    if (out.length >= MAX_SUBS || seen[s.url]) return;
    seen[s.url] = 1;
    out.push({ url: s.url, lang: 'en', label: s.label || 'English' });
  });
  return out;
}

// Chooses which of a server's streams to offer.
function pick(key, streams) {
  var list = (streams || []).filter(function (s) { return s && s.url; });
  if (!list.length) return [];
  if (key === 'prism') {
    var en = list.filter(function (s) { return /^english/i.test(s.label || '') || /^eng/i.test(s.language || ''); });
    return [(en.length ? en : list)[0]];
  }
  if (key === 'citadel') {
    var e2 = list.filter(isEnglish);
    return (e2.length ? e2 : list.slice(0, 1)).slice(0, 2);
  }
  if (key === 'flux') {
    var e3 = list.filter(function (s) { return !s.language || /english/i.test(s.language); });
    return e3.slice(0, 1);
  }
  return list.slice(0, 2);
}

function qualityOf(key, s, master) {
  if (master) { var h = topHeight(master); if (h) return heightText(h); }
  if (key === 'prism') return '480p';
  var q = String(s.quality || '');
  if (/^4k$/i.test(q)) return '2160p';
  if (/^\d{3,4}p$/i.test(q)) return q.toLowerCase();
  return q.toLowerCase() === 'auto' ? '' : q;
}

// For streams whose label does not tell the real resolution (Auto, Prism) read the master once.
function resolveQuality(key, s) {
  var need = key === 'prism' || !/^\d{3,4}p$|^4k$/i.test(String(s.quality || ''));
  if (!need) return Promise.resolve(qualityOf(key, s, null));
  return get(s.url, STREAM_HEADERS).then(function (r) { return r.ok ? r.text() : ''; }).then(function (t) {
    return qualityOf(key, s, t && t.indexOf('#EXTM3U') === 0 ? t : null);
  }).catch(function () { return qualityOf(key, s, null); });
}

var cache = {};

function fetchStreams(tmdbId, mediaType, season, episode) {
  try {
    var isTv = mediaType === 'tv' || mediaType === 'series';
    var kind = isTv ? 'tv' : 'movie';
    var tmdb = String(tmdbId == null ? '' : tmdbId).replace(/^\s+|\s+$/g, '');
    if (!/^\d{1,9}$/.test(tmdb)) { log('bad id', tmdbId); return Promise.resolve([]); }
    var s = parseInt(season, 10), e = parseInt(episode, 10);
    s = isNaN(s) || s < 0 ? 1 : s; e = isNaN(e) || e < 1 ? 1 : e;
    var on = {};
    SERVERS.forEach(function (x) { on[x.key] = serverEnabled(x.key); });
    var wantSubs = isOn(settings().subs, true);
    var key = [tmdb, kind, isTv ? s : '', isTv ? e : '', SERVERS.map(function (x) { return on[x.key] ? 1 : 0; }).join(''), nimbusMode(), wantSubs ? 1 : 0].join(':');
    var hit = cache[key];
    if (hit && Date.now() - hit.t < CACHE_MS) { log('cache hit', key); return Promise.resolve(hit.v); }
    T0 = Date.now();
    log('getStreams', tmdb, kind, isTv ? s : '', isTv ? e : '');

    return (isTv ? seasonExists(tmdb, s) : Promise.resolve(true)).then(function (ok) {
      return ok ? loadPage(kind, tmdb, s, e) : { missing: true };
    }).then(function (pg) {
      if (pg.missing) { log('title/episode unknown to the site'); return []; }
      var d = pg.data || {};
      var primary = d.provider && d.provider.id;
      var failed = {};
      var errored = {};   // failed for a reason other than "has no stream for this title" (rate limit, timeout...): worth one retry
      (d.failed || []).forEach(function (f) {
        if (!f || !f.id) return;
        failed[f.id] = 1;
        if (!/no stream/i.test(String(f.reason || ''))) errored[f.id] = 1;
      });
      var jobs = [];
      // best servers first, so the ones that matter are asked before any rate limit can bite
      var order = (d.servers || []).slice().sort(function (a, b) {
        function rank(x) { for (var i = 0; i < SERVERS.length; i++) if (SERVERS[i].key === serverKey(x.label)) return i; return 99; }
        return rank(a) - rank(b);
      });
      order.forEach(function (sv) {
        var k = serverKey(sv.label);
        if (!BY_KEY[k] || !on[k]) return;
        if (k === 'nimbus' && nimbusMode() === 'fallback' && sv.id !== primary) return;   // fetched later, only if everything else came up empty
        if (sv.id === primary) {
          jobs.push(function () { return Promise.resolve({ key: k, label: BY_KEY[k].label, streams: d.streams || [] }); });
        } else if (!failed[sv.id]) {
          jobs.push(function () {
            return loadServer(kind, tmdb, s, e, pg.token, sv.id).then(function (o) {
              return { key: k, label: BY_KEY[k].label, streams: (o && o.streams) || [] };
            }).catch(function (err) {
              log(sv.label, 'failed:', String(err && err.message || err));
              return { key: k, label: BY_KEY[k].label, streams: [] };
            });
          });
        }
      });
      function nimbusStage(results) {
        if (!on.nimbus || nimbusMode() !== 'fallback') return results;
        var others = results.filter(function (r) { return r.key !== 'nimbus' && r.streams.length; });
        var rest = results.filter(function (r) { return r.key !== 'nimbus'; });
        if (others.length) return rest;
        var have = results.filter(function (r) { return r.key === 'nimbus'; })[0];
        if (have) return results;                                   // Nimbus was the server the page itself used
        var nv = null;
        (d.servers || []).forEach(function (sv) { if (serverKey(sv.label) === 'nimbus' && !failed[sv.id]) nv = sv; });
        if (!nv) return results;
        log('nothing else has it, trying Nimbus');
        return loadServer(kind, tmdb, s, e, pg.token, nv.id).then(function (o) {
          return results.concat([{ key: 'nimbus', label: 'Nimbus', streams: (o && o.streams) || [] }]);
        }).catch(function (err) { log('Nimbus failed:', String(err && err.message || err)); return results; });
      }
      // The page marks a server "failed" when it errored at render time (often a transient rate limit). If nothing at all came back,
      // ask those servers once more through the API before giving up.
      function retryFailed(results) {
        if (results.some(function (r) { return r.streams.length; })) return results;
        var again = [];
        order.forEach(function (sv) {
          var k = serverKey(sv.label);
          if (!BY_KEY[k] || !on[k] || k === 'nimbus' || !errored[sv.id] || again.length >= 4) return;
          again.push(function () {
            return loadServer(kind, tmdb, s, e, pg.token, sv.id).then(function (o) {
              return { key: k, label: BY_KEY[k].label, streams: (o && o.streams) || [] };
            }).catch(function () { return { key: k, label: BY_KEY[k].label, streams: [] }; });
          });
        });
        if (!again.length) return results;
        log('nothing returned, retrying', again.length, 'server(s) the page reported as failed');
        return runPool(again, CONCURRENCY).then(function (more) { return results.concat(more); });
      }
      return runPool(jobs, CONCURRENCY).then(retryFailed).then(function (results) { return nimbusStage(results); }).then(function (results) {
        var byKey = {}, pool = [];
        results.forEach(function (r) {
          if (r.streams.length) log(r.label, r.streams.length, 'stream(s)');
          if (!byKey[r.key] || r.streams.length) byKey[r.key] = r;
          r.streams.forEach(function (st) { pool = pool.concat(st.subtitles || []); });
        });
        var poolSubs = wantSubs ? englishSubs(pool) : [];
        var jobs2 = [];
        SERVERS.forEach(function (sv) {
          var r = byKey[sv.key];
          if (!r) return;
          pick(sv.key, r.streams).forEach(function (st) {
            jobs2.push(function () { return resolveQuality(sv.key, st).then(function (q) { return { sv: sv, st: st, q: q }; }); });
          });
        });
        return runPool(jobs2, CONCURRENCY).then(function (picked) {
          var heading = (pg.title ? pg.title + (pg.year ? ' (' + pg.year + ')' : '') : '') + (isTv ? ' S' + s + 'E' + e : '');
          var perServer = {};
          picked.forEach(function (p) { perServer[p.sv.key] = (perServer[p.sv.key] || 0) + 1; });
          var entries = picked.map(function (p) {
            var own = wantSubs ? englishSubs(p.st.subtitles) : [];
            var lang = p.st.language && !/^original$/i.test(p.st.language) ? p.st.language.replace(/\s*sub$/i, '') : '';
            var name = 'SnugTV - ' + p.sv.label + (p.sv.key === 'nimbus' ? ' (last resort)' : '') + (p.st.manualOnly ? ' 4K' : '') + (perServer[p.sv.key] > 1 && !p.st.manualOnly ? ' ' + (p.q || p.st.label || '') : '');
            return {
              name: name,
              title: (heading ? heading + ' | ' : '') + (p.q || 'Auto') + (lang ? ' | ' + lang : ''),
              url: p.st.url,
              quality: p.q || 'Auto',
              type: 'hls',
              headers: STREAM_HEADERS,
              subtitles: own.length ? own : poolSubs,
              _manual: !!p.st.manualOnly
            };
          });
          // Auto (Best): the highest-priority entry; it replaces that entry in the list (no duplicate URL).
          var bestIdx = -1;
          for (var i = 0; i < entries.length && bestIdx < 0; i++) if (!entries[i]._manual) bestIdx = i;
          if (bestIdx >= 0) {
            var best = entries.splice(bestIdx, 1)[0];
            best.name = best.name.replace('SnugTV - ', 'SnugTV - Auto (Best) - ');
            entries.unshift(best);
          }
          entries.forEach(function (x) { delete x._manual; });
          log('returning', entries.length, 'stream(s)');
          if (entries.length) cache[key] = { t: Date.now(), v: entries };
          return entries;
        });
      });
    }).catch(function (err) { log('FATAL', String(err && err.message || err)); return []; });
  } catch (err) {
    log('FATAL (sync)', String(err && err.message || err));
    return Promise.resolve([]);
  }
}

// Nuvio gives up on a plugin after ~19-25 s, but vidly.pro often needs longer. So the answer to the caller is cut at DEADLINE_MS, while the real work keeps
// running and fills `cache` (and a repeated call for the same title joins it instead of starting over): the second ask is then instant.
var DEADLINE_MS = 17000;
var pending = {};
function getStreams(tmdbId, mediaType, season, episode) {
  var id = [tmdbId, mediaType, season, episode, JSON.stringify(settings())].join('|');
  var work = pending[id];
  if (!work) {
    work = pending[id] = fetchStreams(tmdbId, mediaType, season, episode);
    var clear = function () { if (pending[id] === work) delete pending[id]; };
    work.then(clear, clear);
  }
  if (typeof setTimeout !== 'function') return work;
  return new Promise(function (resolve) {
    var t = setTimeout(function () { log('deadline ' + DEADLINE_MS + ' ms: answering now, still working in the background'); resolve([]); }, DEADLINE_MS);
    work.then(function (v) { clearTimeout(t); resolve(v); });
  });
}

if (typeof module !== 'undefined' && module.exports) module.exports = { getStreams: getStreams, onSettings: onSettings, _internals: { unseal: unseal, readSealed: readSealed, metaOf: metaOf, escapedProp: escapedProp, topHeight: topHeight, englishSubs: englishSubs } };
else { global.getStreams = getStreams; global.onSettings = onSettings; }

// ---- Yosu user settings (appended to every provider by build.js; edit tail.js, not providers/) ----
// Settings gear of the plugin row: resolution toggles, size limits, blocked words, hide subtitles, sort.
// Values arrive in SCRAPER_SETTINGS (per provider). Streams whose resolution or size cannot be read are kept.
(function () {
  var RES = [
    { key: 'res_4k', id: '4k', label: '4K / 2160p' },
    { key: 'res_1080p', id: '1080p', label: '1080p' },
    { key: 'res_720p', id: '720p', label: '720p' },
    { key: 'res_480p', id: '480p', label: '480p' },
    { key: 'res_360p', id: '360p', label: '360p' }
  ];
  var RANK = { '4k': 0, '1080p': 1, '720p': 2, '480p': 3, '360p': 4, unknown: 5 };

  function settings() { return (typeof SCRAPER_SETTINGS !== 'undefined' && SCRAPER_SETTINGS) || {}; }
  function on(v, dflt) { return v === undefined || v === null || v === '' ? dflt : (v === true || v === 'true'); }
  function numOrNull(v) { var n = parseFloat(v); return isFinite(n) && n >= 0 ? n : null; }
  function textOf(s) { return [s.name, s.title, s.quality, s.size].filter(Boolean).join(' '); }
  function parseRes(t) {
    if (/2160p|\b4k\b|\buhd\b/i.test(t)) return '4k';
    var r = ['1080p', '720p', '480p', '360p'];
    for (var i = 0; i < r.length; i++) if (t.toLowerCase().indexOf(r[i]) >= 0) return r[i];
    var h = /\b(\d{3,4})p\b/i.exec(t);   // odd heights (1079p, 800p) go to the nearest bucket
    if (h) { var n = +h[1]; return n >= 1800 ? '4k' : n >= 900 ? '1080p' : n >= 600 ? '720p' : n >= 420 ? '480p' : n >= 300 ? '360p' : 'unknown'; }
    return 'unknown';
  }
  function parseGB(t) {
    var m = /(\d+(?:\.\d+)?)\s*(GB|MB)/i.exec(t);
    if (!m) return null;
    var n = parseFloat(m[1]);
    return m[2].toUpperCase() === 'MB' ? n / 1024 : n;
  }

  // Bare heights ("1080", 2160, "4K") become "1080p" / "2160p" so Nuvio's resolution filters and parseRes recognise them.
  function fixQuality(s) {
    var q = s.quality;
    if (q === undefined || q === null || q === '') return s;
    var f = String(q).trim(), m = /^(\d{3,4})$/.exec(f);
    f = m ? m[1] + 'p' : /^(4k|uhd)$/i.test(f) ? '2160p' : f;
    if (f === q) return s;
    var o = {}; for (var k in s) o[k] = s[k];
    o.quality = f;
    return o;
  }

  // "Auto" streams are never listed. An adaptive playlist labelled Auto gets the real height of its best variant when its master
  // playlist can be read (RESOLUTION=WxH); anything still unlabelled afterwards is dropped.
  function isAuto(s) { return /\bauto\b/i.test(String(s.quality || '')) || /\bauto\b/i.test((s.name || '') + ' ' + (s.title || '')); }
  function bucket(w, h) {
    var e = Math.max(h, Math.round(w * 9 / 16));
    return e >= 1800 ? '2160p' : e >= 1000 ? '1080p' : e >= 700 ? '720p' : e >= 450 ? '480p' : '360p';
  }
  function probe(s) {
    if (!/^https?:/i.test(s.url || '') || typeof fetch !== 'function') return Promise.resolve(null);
    var req = fetch(s.url, { headers: s.headers || {} }).then(function (r) {
      return r.status === 200 ? r.text() : '';
    }).then(function (t) {
      var re = /RESOLUTION=(\d+)x(\d+)/gi, m, best = null;
      while ((m = re.exec(t))) { var h = +m[2], w = +m[1]; if (!best || h > best.h) best = { w: w, h: h }; }
      return best ? bucket(best.w, best.h) : null;
    }).then(null, function () { return null; });
    if (typeof setTimeout !== 'function') return req;
    return Promise.race([req, new Promise(function (res) { setTimeout(function () { res(null); }, 4000); })]);
  }
  function relabel(s, q) {
    var o = {}; for (var k in s) o[k] = s[k];
    o.quality = q;
    o.name = String(s.name || '').replace(/\s*\(?\bauto\b\)?(\s*\(best\))?\s*/ig, ' ').replace(/\s+/g, ' ').trim() + ' ' + q;
    if (s.title) o.title = String(s.title).replace(/auto( \(up to \d+p\))?( hls)?/ig, q);
    return o;
  }
  function resolveAuto(streams) {
    if (!Array.isArray(streams)) return streams;
    var keep = streams.filter(function (s) { return s && !/\bauto\s*\(best\)/i.test(s.name || ''); });
    return Promise.all(keep.map(function (s) {
      if (!isAuto(s)) return s;
      return probe(s).then(function (q) { return q ? relabel(s, q) : null; });
    })).then(function (rows) { return rows.filter(function (s) { return s; }); });
  }

  function apply(streams) {
    if (!Array.isArray(streams)) return streams;
    var st = settings();
    var allowed = {};
    RES.forEach(function (r) { allowed[r.id] = on(st[r.key], true); });
    var minGB = numOrNull(st.min_gb), maxGB = numOrNull(st.max_gb);
    var block = String(st.block || '').toLowerCase().split(',').map(function (b) { return b.trim(); }).filter(Boolean);
    var hideSubs = on(st.hide_subs, false);
    var sort = st.sort === 'quality' || st.sort === 'size' ? st.sort : 'provider';

    var rows = [];
    streams.forEach(function (s, n) {
      if (!s) return;
      s = fixQuality(s);
      var t = textOf(s), res = parseRes(t), gb = parseGB(t), low = t.toLowerCase();
      if (res !== 'unknown' && !allowed[res]) return;
      if (gb !== null && ((minGB !== null && gb < minGB) || (maxGB !== null && gb > maxGB))) return;
      if (block.some(function (b) { return low.indexOf(b) >= 0; })) return;
      var out = s;
      if (hideSubs && s.subtitles) { out = {}; for (var k in s) if (k !== 'subtitles') out[k] = s[k]; }
      rows.push({ s: out, r: RANK[res], gb: gb, n: n, a: /\bauto\b/i.test(s.name || s.title || '') ? 0 : 1 });
    });
    // "Auto (Best)" entries stay on top whichever sort is chosen
    if (sort === 'quality') rows.sort(function (a, b) { return a.a - b.a || a.r - b.r || a.n - b.n; });
    else if (sort === 'size') rows.sort(function (a, b) { return a.a - b.a || (a.gb === null) - (b.gb === null) || (b.gb || 0) - (a.gb || 0) || a.n - b.n; });
    return rows.map(function (x) { return x.s; });
  }

  // The provider's own settings (cookie, User-Agent, server toggles) come first and are kept as they are.
  function onSettings() {
    var own = typeof ownSettings === 'function' ? ownSettings() : [];
    var ownKeys = own.map(function (o) { return o.key; });
    var out = own.slice();
    out.push({ type: 'header', label: 'Resolutions to show' });
    RES.forEach(function (r) { out.push({ type: 'toggle', key: r.key, label: r.label, defaultValue: true }); });
    out.push({ type: 'info', label: 'Streams with no detectable resolution or size are always kept.' });
    out.push({ type: 'header', label: 'Size' });
    out.push({ type: 'text', key: 'min_gb', label: 'Minimum size (GB)', placeholder: 'no minimum' });
    out.push({ type: 'text', key: 'max_gb', label: 'Maximum size (GB)', placeholder: 'no maximum' });
    out.push({ type: 'header', label: 'Filtering' });
    out.push({ type: 'text', key: 'block', label: 'Blocked words', placeholder: 'cam, hdcam, hindi', description: 'Comma separated. A stream is hidden if its name or title contains any of them.' });
    if (ownKeys.indexOf('subtitles') < 0) out.push({ type: 'toggle', key: 'hide_subs', label: 'Hide subtitles', description: 'Drop the subtitles a stream comes with.', defaultValue: false });
    out.push({
      type: 'select', key: 'sort', label: 'Sort', defaultValue: 'provider',
      options: [
        { label: "Provider's order", value: 'provider' },
        { label: 'Best quality first', value: 'quality' },
        { label: 'Largest first', value: 'size' }
      ]
    });
    return out;
  }

  var hasModule = typeof module !== 'undefined' && module.exports;
  var host = hasModule ? module.exports : global;
  var inner = host.getStreams;
  var ownSettings = host.onSettings;
  function getStreams() { return Promise.resolve(inner.apply(null, arguments)).then(resolveAuto).then(apply); }
  if (hasModule) module.exports = { getStreams: getStreams, onSettings: onSettings };
  else { global.getStreams = getStreams; global.onSettings = onSettings; }
})();
