// Ghostflix (ghostflix.st) provider for Nuvio. Plain ES5 + promise chains: no async/await, Buffer, TextEncoder, crypto, WebAssembly.
//
// ghostflix.st is an aggregator front end. Its default "Direct" mode is an iframe on vidbolt.st, which resolves a TMDB id to
// 7 servers (Orion, Atlas, Comet, Quantum, Vega, Dracula, Stray). This plugin talks to the same two vidbolt.st endpoints
// the iframe uses:
//   1. GET  https://vidbolt.st/movie/<tmdb>  (TV: /tv/<tmdb>/<season>/<episode>)  -> page with a per-title token (window.__vbTok)
//   2. GET  https://vidbolt.st/api/resolve?type=..&id=..[&season=..&episode=..][&only=<server>]  header x-vb-token
// Returns "Ghostflix - Auto (Best)" first, then one entry per working server/quality.
//
// Nuvio's QuickJS fetch is synchronous under the hood, so requests run one after another (a chain with a time budget), never as
// a Promise.all fan-out that could blow the 45 s kill on titles the site does not have.

var BASE = 'https://vidbolt.st';
var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
// Headers the streams need: the proxy hosts (*.vidbolt.xyz) are behind a Cloudflare bot rule that wants a browser User-Agent,
// and Orion (api.vidbolt.cymru) answers 404 unless the request carries a vidbolt Referer.
var STREAM_HEADERS = { 'User-Agent': UA, 'Referer': BASE + '/', 'Origin': BASE };
// Atlas' MP4 host answers 429 to a vidbolt Referer and Comet's hosts time out or 404 with one.
var NO_REFERER = { atlas: 1, comet: 1 };

var SERVERS = ['orion', 'stray', 'dracula', 'vega', 'atlas', 'comet', 'quantum'];   // request order = importance
var LABEL = { orion: 'Orion', atlas: 'Atlas', comet: 'Comet', quantum: 'Quantum', vega: 'Vega', dracula: 'Dracula', stray: 'Stray' };
// Added to the pick score (see pickScore).
var BONUS = { orion: 60, stray: 0, dracula: -30, vega: -10, atlas: -20, comet: -50, quantum: -400 };

var BUDGET_MS = 13000;     // no new request after this much time
var CACHE_MS = 5 * 60 * 1000;
var MAX_SUBTITLES = 2;
var DEBUG = true;
var T0 = Date.now();
function log() { if (DEBUG) console.log.apply(console, ['[Ghostflix +' + (Date.now() - T0) + 'ms]'].concat([].slice.call(arguments))); }

var cache = {};

function settings() { return (typeof SCRAPER_SETTINGS !== 'undefined' && SCRAPER_SETTINGS) || {}; }
function flag(v, dflt) { return v === undefined || v === null || v === '' ? dflt : (v === true || v === 'true'); }

// ---------------------------------------------------------------------------------------------------------------------------
function loadPage(path) {
  return fetch(BASE + '/' + path, { headers: { 'User-Agent': UA, 'Accept': 'text/html', 'Sec-Fetch-Dest': 'iframe' } }).then(function (r) {
    if (!r.ok) { log('page', path, 'status', r.status); return { token: null, servers: null }; }
    return r.text().then(function (html) {
      var tok = /__vbTok\s*=\s*"([^"]+)"/.exec(html);
      var servers = null;
      var m = /window\.__VB__=(\{[\s\S]*?\});window\.__vbTok/.exec(html);
      if (m) { try { servers = JSON.parse(m[1]).servers.map(function (s) { return s.id; }); } catch (e) { servers = null; } }
      return { token: tok ? tok[1] : null, servers: servers };
    });
  }).catch(function (e) { log('page ERROR', String(e && e.message || e)); return { token: null, servers: null }; });
}

// resolves to { status, stream }  (stream null when the server has none)
function resolve(page, query, path, only) {
  var headers = { 'User-Agent': UA, 'Accept': '*/*', 'Referer': BASE + '/' + path, 'Sec-Fetch-Dest': 'empty', 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Site': 'same-origin' };
  if (page.token) headers['x-vb-token'] = page.token;
  return fetch(BASE + '/api/resolve?' + query + (only ? '&only=' + only : ''), { headers: headers }).then(function (r) {
    if (!r.ok) return { status: r.status, stream: null, retryAfter: parseInt(r.headers.get('retry-after'), 10) || 10 };
    return r.json().then(function (j) { return { status: 200, stream: j && j.stream && j.stream.sources && j.stream.sources.length ? j.stream : null }; });
  }).catch(function (e) { log('resolve ERROR', only || 'default', String(e && e.message || e)); return { status: 0, stream: null }; });
}

// vidbolt.st answers HTTP 429 (Retry-After: 10) after about 9 API calls in 10 s. There is no setTimeout in the runtime and fetch is
// synchronous there anyway, so the one retry we allow (only for the first call of a title) waits by spinning on the clock.
function pause(ms) { var end = Date.now() + ms; while (Date.now() < end) { /* wait */ } }

// ---------------------------------------------------------------------------------------------------------------------------
var HEIGHTS = [[2000, '2160p'], [1000, '1080p'], [700, '720p'], [450, '480p'], [0, '360p']];
function labelFor(px) { for (var i = 0; i < HEIGHTS.length; i++) if (px >= HEIGHTS[i][0]) return HEIGHTS[i][1]; return '360p'; }
function heightOf(label) { var m = /(\d{3,4})p/i.exec(label || ''); return m ? +m[1] : (/4k/i.test(label || '') ? 2160 : 0); }

// Reads the master playlist the API ships inline: best resolution (width aware, so 1920x800 is 1080p), audio names.
function readMaster(text) {
  var px = 0, audios = [], re = /RESOLUTION=(\d+)x(\d+)/g, m;
  text = text || '';
  while ((m = re.exec(text))) px = Math.max(px, +m[2], Math.round(+m[1] * 9 / 16));
  var are = /#EXT-X-MEDIA:TYPE=AUDIO[^\n]*?NAME="([^"]+)"/g;
  while ((m = are.exec(text))) audios.push(m[1].replace(/^\d+\.\s*/, ''));
  return { quality: px ? labelFor(px) : '', audios: audios, subs: /TYPE=SUBTITLES/.test(text) };
}

function describe(server, src) {
  var info = src.kind === 'hls' ? readMaster(src.master) : { quality: '', audios: [], subs: false };
  var q = /^\d+p$/i.test(src.quality || '') ? src.quality : (/4k/i.test(src.quality || '') ? '2160p' : (info.quality || ''));
  return { server: server, url: src.url, kind: src.kind, quality: q, height: heightOf(q), language: src.language || '', audios: info.audios, subsInMaster: info.subs };
}

function pickScore(c) { return Math.min(c.height || 480, 1080) + (c.kind === 'hls' ? 20 : 0) + (BONUS[c.server] || 0) - (c.dub ? 2000 : 0); }

function headersFor(c) { return NO_REFERER[c.server] ? { 'User-Agent': UA } : STREAM_HEADERS; }

function toStream(c, name, subs) {
  var bits = [];
  bits.push(c.quality || 'Auto');
  bits.push(c.kind === 'hls' ? 'HLS' : String(c.kind || '').toUpperCase());
  if (c.audios.length > 1) bits.push(c.audios.length + ' audio');
  else if (c.language) bits.push(c.language);
  var s = { name: name || ('Ghostflix - ' + (LABEL[c.server] || c.server) + (c.showLang && c.language ? ' ' + c.language : '') + (c.multi ? ' ' + c.quality : '')), title: bits.join(' · '), url: c.url, quality: c.quality || 'Auto', headers: headersFor(c) };
  if (subs && subs.length) s.subtitles = subs;
  return s;
}

function absUrl(base, rel) {
  if (/^https?:\/\//i.test(rel)) return rel;
  if (rel.charAt(0) === '/') return /^https?:\/\/[^\/?#]+/i.exec(base)[0] + rel;
  return base.replace(/[?#].*$/, '').replace(/[^\/]*$/, '') + rel;
}

// Dracula can serve its playlists while the proxy's upstream refuses every segment ({"error":"upstream refused"}), so its first
// segment is requested before the server is listed.
function playable(c) {
  var headers = headersFor(c);
  function text(url) { return fetch(url, { headers: headers }).then(function (r) { return r.ok ? r.text() : ''; }); }
  return text(c.url).then(function (master) {
    var v = /#EXT-X-STREAM-INF[^\n]*\n([^#\r\n]+)/.exec(master);
    if (!v) return false;
    var variant = absUrl(c.url, v[1].trim());
    return text(variant).then(function (list) {
      var seg = /^[^#\r\n].*$/m.exec(list);
      if (!seg) return false;
      return fetch(absUrl(variant, seg[0].trim()), { headers: { 'User-Agent': UA, 'Referer': BASE + '/', 'Origin': BASE, 'Range': 'bytes=0-1' } }).then(function (r) { return r.ok; });
    });
  }).catch(function () { return false; });
}

function pickSubtitles(streams) {
  var out = [], seen = {};
  streams.forEach(function (st) {
    (st.subtitles || []).forEach(function (s) {
      if (out.length >= MAX_SUBTITLES || !s || !s.url || seen[s.url]) return;
      if (!/^en/i.test(s.lang || s.label || '')) return;
      seen[s.url] = 1;
      out.push({ url: s.url, lang: 'en', label: 'English' + (out.length ? ' ' + (out.length + 1) : '') });
    });
  });
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------
function fetchStreams(tmdbId, mediaType, season, episode) {
  T0 = Date.now();
  var id = String(tmdbId == null ? '' : tmdbId).trim();
  if (!/^\d{1,9}$/.test(id)) { log('bad id', id); return Promise.resolve([]); }
  var isTv = mediaType === 'tv';
  var s = parseInt(season, 10), e = parseInt(episode, 10);
  if (isTv) { if (!(s >= 0)) s = 1; if (!(e >= 0)) e = 1; }
  var path = isTv ? 'tv/' + id + '/' + s + '/' + e : 'movie/' + id;
  var query = 'type=' + (isTv ? 'tv' : 'movie') + '&id=' + id + (isTv ? '&season=' + s + '&episode=' + e : '');
  var cfg = settings();
  var wantQuantum = flag(cfg.quantum, false), showAll = flag(cfg.show_all, true), wantSubs = flag(cfg.subtitles, true);
  function skipped(srv) { return srv === 'quantum' && !wantQuantum; }
  var cands = [], rawSubs = [], got = {}, stop = false;
  log('getStreams', id, mediaType, isTv ? s + 'x' + e : '');

  function add(stream) {
    if (!stream || got[stream.server]) return;
    got[stream.server] = 1;
    var list = stream.sources.map(function (src) { return describe(stream.server, src); });
    list.sort(function (a, b) { return b.height - a.height; });
    // English (or untagged) sources keep every quality >= 480p; every other language keeps only its best one
    var langSeen = {}, keep = list.filter(function (c) {
      var en = !c.language || /english/i.test(c.language);
      if (en) return c.height >= 480 || !langSeen['*'] && (langSeen['*'] = 1);
      if (langSeen[c.language]) return false;
      langSeen[c.language] = 1; return true;
    });
    var langs = {}; keep.forEach(function (c) { langs[c.language || ''] = 1; });
    var multiLang = Object.keys(langs).length > 1;
    var perLang = {}; keep.forEach(function (c) { perLang[c.language || ''] = (perLang[c.language || ''] || 0) + 1; });
    keep.forEach(function (c) { c.showLang = multiLang; c.multi = perLang[c.language || ''] > 1; c.dub = !!c.language && !/english/i.test(c.language); cands.push(c); });
    if (stream.subtitles && stream.subtitles.length) rawSubs.push({ subtitles: stream.subtitles });
    log('server', stream.server, keep.map(function (c) { return c.kind + ' ' + c.quality + (c.language ? ' ' + c.language : ''); }).join(', '));
  }

  return loadPage(path).then(function (page) {
    var order = (page.servers && page.servers.length ? SERVERS.filter(function (x) { return page.servers.indexOf(x) >= 0; }) : SERVERS)
      .filter(function (x) { return skipped(x) === false; });
    // 1) site default: also proves the title exists. null -> nothing to look for on the other servers (that call can take ~9 s).
    return resolve(page, query, path, null).then(function (r) {
      if (r.status !== 429 || Date.now() - T0 > 4000) return r;
      log('rate limited, waiting', r.retryAfter, 's for one retry');
      pause(r.retryAfter * 1000 + 300);
      return resolve(page, query, path, null);
    }).then(function (r) {
      if (r.status === 429) stop = true;
      if (!r.stream) { log('default resolve:', r.status === 429 ? 'rate limited' : 'no stream'); return []; }
      var first = r.stream.server;
      if (!skipped(first)) add(r.stream);
      // 2) every other server, one at a time, in importance order, until the time budget runs out
      var chain = Promise.resolve();
      order.forEach(function (srv) {
        if (srv === first) return;
        chain = chain.then(function () {
          if (stop || Date.now() - T0 > BUDGET_MS) return null;
          return resolve(page, query, path, srv).then(function (x) {
            if (x.status === 429) { stop = true; log('rate limited at', srv); }
            if (x.stream && x.stream.server === srv) add(x.stream);
          });
        });
      });
      return chain.then(function () {
        var keep = [], probes = Promise.resolve();
        cands.forEach(function (c) {
          probes = probes.then(function () { return c.server !== 'dracula' || Date.now() - T0 > BUDGET_MS ? true : playable(c); })
            .then(function (ok) { if (ok) keep.push(c); else log('dracula dropped: segment refused'); });
        });
        return probes.then(function () { return keep; });
      });
    });
  }).then(function (list) {
    if (!list || !list.length) return [];
    var subs = wantSubs ? pickSubtitles(rawSubs) : [];
    var sorted = list.slice().sort(function (a, b) { return pickScore(b) - pickScore(a) || b.height - a.height; });
    var best = sorted[0];
    log('best', best.server, best.quality, 'servers', Object.keys(got).join(','), 'subs', subs.length);
    if (!showAll) return [toStream(best, null, subs)];
    var out = [toStream(best, 'Ghostflix - Auto (Best)', subs)];
    sorted.forEach(function (c) { out.push(toStream(c, null, subs)); });
    return out;
  }).catch(function (err) { log('FATAL', String(err && err.message || err)); return []; });
}

function getStreams(tmdbId, mediaType, season, episode) {
  var key = [tmdbId, mediaType, season || '', episode || '', JSON.stringify(settings())].join(':');
  var hit = cache[key];
  if (hit && Date.now() - hit.t < CACHE_MS) { log('cache hit', key); return Promise.resolve(hit.v); }
  return fetchStreams(tmdbId, mediaType, season, episode).then(function (v) {
    if (v && v.length) cache[key] = { t: Date.now(), v: v };
    return v || [];
  }, function () { return []; });
}

function onSettings() {
  return [
    { type: 'header', label: 'Servers' },
    { type: 'toggle', key: 'show_all', label: 'List every server', description: 'List each server and quality as its own entry. Off: only the best one.', defaultValue: true },
    { type: 'toggle', key: 'quantum', label: 'Include Quantum (experimental)', description: 'HLS whose segments are MPEG-TS bytes behind a fake PNG header. ffmpeg reads them as PNG images; not verified on ExoPlayer.', defaultValue: false },
    { type: 'toggle', key: 'subtitles', label: 'Attach English subtitles', description: 'Only titles where a server lists external subtitle files (Vega, Atlas). Other servers carry subtitle tracks inside the stream.', defaultValue: true },
    { type: 'info', label: 'Links are short-lived (minutes). Dracula starts on its Hindi audio track on titles that have one; change the audio track in the player.' }
  ];
}

if (typeof module !== 'undefined' && module.exports) module.exports = { getStreams: getStreams, onSettings: onSettings, _internals: { readMaster: readMaster, pickScore: pickScore, describe: describe } };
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
