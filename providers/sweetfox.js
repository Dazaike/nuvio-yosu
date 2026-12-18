// SweetFox (sweetfox.st) provider for Nuvio. Plain ES5 promise chains, no async/await, no Buffer / TextEncoder / crypto / WASM.
//
// sweetfox.st is only a front end: its watch page iframes third-party players keyed by TMDB id (VidQueen, VidGold, VidRift,
// Cinezo, VidCine, VidMario, VidBolt, Vidora, Vidlink, Vidup, VsEmbed). This plugin skips the iframes and calls the JSON APIs
// those players call, with the headers each host insists on (see README for the chain, the source matrix and the limits).
//
// Returns "SweetFox - Auto (Best)" first, then every server that answered (the best one is listed again under its own name).
//
// Every fetch in Nuvio's QuickJS runs one after the other, so the number of hops is kept small and a deadline stops new hops.

var SF_NAME = 'SweetFox';
var DEBUG = true;
var T0 = Date.now();
var DEADLINE_MS = 24000;         // no new hop is started after this; the whole call is killed at 45 s by the app
var CACHE_MS = 5 * 60 * 1000;    // a title that returned streams is reused for 5 minutes
var EMPTY_CACHE_MS = 60 * 1000;  // an empty answer is reused for 1 minute (the hosts rate-limit bursts)
var MAX_SUBTITLES = 2;

function log() { if (DEBUG) console.log.apply(console, ['[SweetFox +' + (Date.now() - T0) + 'ms]'].concat([].slice.call(arguments))); }
function overDeadline() { return Date.now() - T0 > DEADLINE_MS; }

// A desktop Chrome UA is blocked by several of these hosts, an Android one is not; the "node"/default UA is blocked by others.
var UA = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
var CZ_ORIGIN = 'https://player.cinezo.live';
var VB_BASE = 'https://vidbolt.pro';
var PF_BASE = 'https://punkflix.net';
var VQ_API = 'https://q.vidgold.vip';
var VQ_ORIGIN = 'https://player.vidqueen.st';

// ---------------------------------------------------------------------------------------------------------------------------
// settings (gear icon of the plugin row)
// ---------------------------------------------------------------------------------------------------------------------------
function readSettings() {
  var s = (typeof SCRAPER_SETTINGS !== 'undefined' && SCRAPER_SETTINGS) || {};
  function on(v, d) { if (v === undefined || v === null || v === '') return d; return v === true || v === 'true' || v === 1 || v === '1'; }
  return {
    audio: typeof s.audio === 'string' && s.audio ? s.audio : 'English',
    hevc: on(s.hevc, true),
    pngServers: on(s.png_servers, false)
  };
}

function onSettings() {
  return [
    { type: 'info', label: 'Nothing is required. SweetFox streams come from VidBolt, Cinezo (PunkFlix 4K) and VidQueen.' },
    { type: 'select', key: 'audio', label: 'Audio language for MP4 servers', description: 'VidBolt Callisto and a few titles serve one MP4 per language.', defaultValue: 'English',
      options: [
        { label: 'English', value: 'English' }, { label: 'Hindi', value: 'Hindi' }, { label: 'French', value: 'French' },
        { label: 'Spanish', value: 'Spanish' }, { label: 'Portuguese', value: 'Portuguese' }, { label: 'Arabic', value: 'Arabic' }, { label: 'Russian', value: 'Russian' }
      ] },
    { type: 'toggle', key: 'hevc', label: 'List HEVC (H.265) files', description: 'Some MP4s exist only as HEVC. Turn off if your device cannot decode it.', defaultValue: true },
    { type: 'toggle', key: 'png_servers', label: 'List VidQueen Nightshade (PNG-wrapped segments)', description: 'Its TS segments start with a fake PNG header. Not tested on a real player.', defaultValue: false }
  ];
}

// ---------------------------------------------------------------------------------------------------------------------------
// http
// ---------------------------------------------------------------------------------------------------------------------------
function getJson(url, headers) {
  if (overDeadline()) { log('deadline, skip', url.slice(0, 60)); return Promise.resolve(null); }
  var t = Date.now();
  return fetch(url, { headers: headers || {} }).then(function (r) {
    if (!r || !r.ok) { log('HTTP', r && r.status, url.slice(0, 70), (Date.now() - t) + 'ms'); return null; }
    return r.json().then(function (j) { log('ok', url.slice(0, 70), (Date.now() - t) + 'ms'); return j; });
  }).catch(function (e) { log('fetch failed', url.slice(0, 70), String(e && e.message || e)); return null; });
}

// ---------------------------------------------------------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------------------------------------------------------
function heightOfLabel(q) {
  var s = String(q || '').toLowerCase();
  if (s === '4k' || s === '2160p') return 2160;
  var m = /(\d{3,4})p?/.exec(s);
  return m ? +m[1] : 0;
}
function qualityText(h) { return h >= 2000 ? '2160p' : h >= 1400 ? '1440p' : h >= 1000 ? '1080p' : h >= 700 ? '720p' : h >= 440 ? '480p' : h > 0 ? '360p' : 'Auto'; }
function heightOfResolution(res) {
  var m = /^(\d+)x(\d+)$/.exec(String(res || ''));
  if (!m) return 0;
  var w = +m[1], h = +m[2];
  var byW = w >= 3000 ? 2160 : w >= 1800 ? 1080 : w >= 1200 ? 720 : w >= 700 ? 480 : 360; // scope titles are wide, not tall
  return Math.max(byW, h >= 2000 ? 2160 : 0);
}
function stripQuery(u) { var i = String(u).indexOf('?'); return i < 0 ? String(u) : String(u).slice(0, i); }

// Resolves a playlist URI against its playlist URL without the runtime's URL class (its relative resolution is naive).
function absUrl(base, rel) {
  rel = String(rel).trim();
  if (/^https?:\/\//i.test(rel)) return rel;
  var m = /^(https?:\/\/[^\/?#]+)([^?#]*)/i.exec(base);
  if (!m) return null;
  if (rel.indexOf('//') === 0) return base.slice(0, base.indexOf('//')) + rel;
  if (rel.charAt(0) === '/') return m[1] + rel;
  return m[1] + m[2].replace(/[^\/]*$/, '') + rel;
}
function playlistLines(text) { return String(text || '').split(/\r?\n/); }
// Best variant of a master playlist (highest RESOLUTION height), or null when the text is already a media playlist.
function bestVariant(text, base) {
  var lines = playlistLines(text), best = null, bh = -1;
  for (var i = 0; i < lines.length; i++) {
    if (lines[i].indexOf('#EXT-X-STREAM-INF') !== 0) continue;
    var r = /RESOLUTION=(\d+)x(\d+)/.exec(lines[i]), h = r ? +r[2] : 0;
    var u = lines[i + 1] && lines[i + 1].charAt(0) !== '#' ? lines[i + 1] : null;
    if (u && h >= bh) { bh = h; best = u; }
  }
  return best ? absUrl(base, best) : null;
}
function firstSegment(text, base) {
  var lines = playlistLines(text);
  for (var i = 0; i < lines.length; i++) if (lines[i] && lines[i].charAt(0) !== '#') return absUrl(base, lines[i]);
  return null;
}
function isRelativeFirstUri(text) {
  var lines = playlistLines(text);
  for (var i = 0; i < lines.length; i++) if (lines[i] && lines[i].charAt(0) !== '#') return !/^(https?:\/\/|\/)/i.test(lines[i].trim());
  return false;
}

// ---------------------------------------------------------------------------------------------------------------------------
// probe: a server that lists a stream can still serve 403 for the segments of one title (seen on VidBolt Orion and Luna). The first
// segment (or the first bytes of an MP4) is requested with the headers the stream carries; a server that fails is dropped.
// ---------------------------------------------------------------------------------------------------------------------------
function getBytes(url, headers) {
  var h = {}, k;
  for (k in headers) h[k] = headers[k];
  h['Range'] = 'bytes=0-1023';
  return fetch(url, { headers: h }).then(function (r) {
    if (!r || (r.status !== 200 && r.status !== 206)) return { status: r ? r.status : 0, bytes: null };
    return r.arrayBuffer().then(function (ab) { return { status: r.status, bytes: new Uint8Array(ab) }; });
  });
}
function looksLikeHtml(b) {
  if (!b || !b.length) return true;
  var s = '';
  for (var i = 0; i < Math.min(b.length, 16); i++) s += String.fromCharCode(b[i]);
  return /^\s*<(!doctype|html)/i.test(s);
}
function probe(c) {
  if (overDeadline()) return Promise.resolve(true);   // out of time: keep it rather than drop it blind
  var t = Date.now();
  var done = function (ok, why) { log('probe', c.server, ok ? 'ok' : 'DROP ' + why, (Date.now() - t) + 'ms'); return ok; };
  var p;
  if (c.kind === 'mp4') {
    p = getBytes(c.url, c.headers || {}).then(function (r) {
      if (!r.bytes) return done(false, 'HTTP ' + r.status);
      var s = '';
      for (var i = 4; i < 8 && i < r.bytes.length; i++) s += String.fromCharCode(r.bytes[i]);
      return s === 'ftyp' ? done(true) : done(false, 'not an mp4');
    });
  } else {
    // Relative playlist URIs resolve against the master's final URL (the CDN redirects some masters), so a master whose inline
    // text has relative URIs is fetched again for r.url. Masters with absolute or root-relative URIs are used as delivered.
    var inline = c.masterText && !isRelativeFirstUri(c.masterText);
    var textP = inline ? Promise.resolve({ text: c.masterText, base: c.url })
      : fetch(c.url, { headers: c.headers || {} }).then(function (r) { return r && r.ok ? r.text().then(function (t) { return { text: t, base: r.url || c.url }; }) : null; });
    p = textP.then(function (m) {
      if (!m || !m.text || m.text.indexOf('#EXTM3U') < 0) return null;
      var variant = bestVariant(m.text, m.base);
      if (!variant) return firstSegment(m.text, m.base);
      return fetch(variant, { headers: c.headers || {} }).then(function (r) { return r && r.ok ? r.text().then(function (txt) { return firstSegment(txt, r.url || variant); }) : null; });
    }).then(function (seg) {
      if (!seg) return done(false, 'no playlist or segment');
      return getBytes(seg, c.headers || {}).then(function (r) {
        if (!r.bytes) return done(false, 'segment HTTP ' + r.status);
        return looksLikeHtml(r.bytes) ? done(false, 'segment is HTML') : done(true);
      });
    });
  }
  return p.catch(function (e) { return done(false, String(e && e.message || e)); });
}

var SERVER_ORDER = ['PunkFlix', 'VidBolt Orion', 'VidBolt Dracula', 'VidQueen Bloodstone', 'VidQueen Amethyst', 'VidBolt Luna', 'VidBolt Vega', 'VidBolt Callisto', 'VidQueen Nightshade'];
function score(c) {
  var i = SERVER_ORDER.indexOf(c.server); if (i < 0) i = SERVER_ORDER.length;
  var h = c.height || 720;
  return h + (SERVER_ORDER.length - i) * 15 - (c.hevc ? 150 : 0) - (c.png ? 100 : 0);
}

// ---------------------------------------------------------------------------------------------------------------------------
// resolvers: each returns a Promise of candidates { server, url, kind, height, hevc, png, language, headers, embeddedSubs }
// ---------------------------------------------------------------------------------------------------------------------------

// Cinezo's "Jennifer 4K" server: punkflix.net serves its own HLS ladder (up to 2160p wide). Needs a cinezo Referer.
function punkflix(ctx) {
  var url = ctx.isTv ? PF_BASE + '/tv/' + ctx.id + '/' + ctx.season + '/' + ctx.episode + '.json' : PF_BASE + '/movie/' + ctx.id + '.json';
  var hdr = { 'User-Agent': UA, 'Referer': CZ_ORIGIN + '/', 'Origin': CZ_ORIGIN, 'Accept': '*/*' };
  return getJson(url, hdr).then(function (j) {
    var hls = j && j.stream && (j.stream.hls || j.stream.original);
    if (!hls) return [];
    var h = heightOfResolution(j.quality && j.quality.resolution);
    return [{ server: 'PunkFlix', url: hls, kind: 'hls', height: h, hevc: false, language: null, headers: { 'User-Agent': UA, 'Referer': CZ_ORIGIN + '/', 'Origin': CZ_ORIGIN }, embeddedSubs: true }];
  });
}

// VidBolt: GET /api/resolve?type=..&id=..&prefer=<server>. A server answers either HLS (one master) or one MP4 per language.
function vidbolt(ctx, server) {
  var q = 'type=' + (ctx.isTv ? 'tv' : 'movie') + '&id=' + ctx.id + (ctx.isTv ? '&season=' + ctx.season + '&episode=' + ctx.episode : '') + '&prefer=' + server;
  var label = 'VidBolt ' + server.charAt(0).toUpperCase() + server.slice(1);
  return getJson(VB_BASE + '/api/resolve?' + q, { 'User-Agent': UA, 'Referer': VB_BASE + '/', 'Accept': '*/*' }).then(function (j) {
    var st = j && j.stream;
    if (!st || !st.sources || !st.sources.length) return { cands: [], subs: [], empty: !!(j && j.stream === null) };
    var hls = [], mp4 = [];
    st.sources.forEach(function (s) {
      if (!s || !s.url) return;
      var c = { server: label, url: s.url, kind: s.kind === 'mp4' ? 'mp4' : 'hls', height: heightOfLabel(s.quality), hevc: !!s.hevc, language: s.language || null, headers: { 'User-Agent': UA }, masterText: s.master || null, embeddedSubs: !!(s.master && /TYPE=SUBTITLES/.test(s.master)) };
      (c.kind === 'hls' ? hls : mp4).push(c);
    });
    var out = [];
    var best = function (list) { var b = null; list.forEach(function (c) { if (!b || c.height > b.height) b = c; }); return b; };
    if (hls.length) { var okHls = hls.filter(function (c) { return !c.hevc || ctx.settings.hevc; }); var h = best(okHls); if (h) out.push(h); }
    if (!out.length && mp4.length) {
      var want = ctx.settings.audio.toLowerCase();
      var inLang = mp4.filter(function (c) { return c.language && c.language.toLowerCase().indexOf(want) === 0 && (!c.hevc || ctx.settings.hevc); });
      var plain = inLang.filter(function (c) { return !c.hevc; });
      var m = best(plain.length ? plain : inLang);
      if (m) { m.headers = {}; out.push(m); }
    }
    var subs = [];
    (st.subtitles || []).forEach(function (s) { if (s && s.url && (s.lang === 'en' || s.label === 'en')) subs.push({ url: s.url, lang: 'en', label: 'English' }); });
    return { cands: out, subs: subs, empty: false };
  });
}

// VidQueen / VidGold / VidMario share one API (g.vidgold.vip, q.vidgold.vip). It answers only to a browser-like request:
// Sec-Fetch-* and Accept-Language present, and a non-Windows UA.
var VQ_SERVERS = { s1: 'Bloodstone', s7: 'Amethyst', s6: 'Nightshade' };
function vidqueen(ctx, key) {
  var url = VQ_API + (ctx.isTv ? '/tv?id=' + ctx.id + '&season=' + ctx.season + '&episode=' + ctx.episode : '/movie?id=' + ctx.id) + '&mode=json&sources=' + key;
  var hdr = { 'User-Agent': UA, 'Accept': '*/*', 'Accept-Language': 'en-US,en;q=0.9', 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty', 'Origin': VQ_ORIGIN, 'Referer': VQ_ORIGIN + '/' };
  return getJson(url, hdr).then(function (j) {
    var s = j && j.source;
    if (!s || !s.url) return [];
    var name = s.label || VQ_SERVERS[key];
    var png = key === 's6';
    return [{ server: 'VidQueen ' + name, url: s.url, kind: 'hls', height: 0, hevc: false, png: png, language: null, masterText: s.manifest || null,
      headers: { 'User-Agent': UA, 'Origin': VQ_ORIGIN, 'Referer': VQ_ORIGIN + '/' }, embeddedSubs: false }];
  });
}

// ---------------------------------------------------------------------------------------------------------------------------
// assemble
// ---------------------------------------------------------------------------------------------------------------------------
function toStream(c, label, subs) {
  var q = qualityText(c.height);
  var parts = [q === 'Auto' ? 'Auto quality' : q, c.kind === 'mp4' ? 'MP4' : 'HLS'];
  if (c.hevc) parts.push('HEVC');
  if (c.png) parts.push('PNG-wrapped TS');
  if (c.language) parts.push(c.language);
  var useSubs = !c.embeddedSubs && subs && subs.length ? subs : [];
  var s = { name: label || (SF_NAME + ' - ' + c.server), title: (label ? c.server + ' | ' : '') + parts.join(' | ') + (useSubs.length ? ' | ' + useSubs.length + ' sub' + (useSubs.length > 1 ? 's' : '') : ''),
    url: c.url, quality: q, headers: c.headers || {}, subtitles: useSubs };
  return s;
}

var cache = {};
function getStreams(tmdbId, mediaType, season, episode) {
  try {
    T0 = Date.now();
    var id = String(tmdbId == null ? '' : tmdbId).trim();
    var isTv = mediaType === 'tv';
    if (!/^\d{1,9}$/.test(id) || (mediaType !== 'movie' && mediaType !== 'tv')) { log('bad id', id, mediaType); return Promise.resolve([]); }
    var s = isTv ? (season === 0 || season ? +season : 1) : 0, e = isTv ? (episode === 0 || episode ? +episode : 1) : 0;
    if (isTv && (isNaN(s) || isNaN(e) || s < 0 || e < 0)) return Promise.resolve([]);
    var settings = readSettings();
    var key = [id, mediaType, s, e, settings.audio, settings.hevc, settings.pngServers].join(':');
    var hit = cache[key];
    if (hit && Date.now() - hit.t < hit.ttl) { log('cache hit', key); return Promise.resolve(hit.v); }
    return resolve({ id: id, isTv: isTv, season: s, episode: e, settings: settings }).then(function (v) {
      cache[key] = { t: Date.now(), v: v, ttl: v.length ? CACHE_MS : EMPTY_CACHE_MS };
      return v;
    });
  } catch (err) {
    log('FATAL', String(err && err.message || err));
    return Promise.resolve([]);
  }
}

function resolve(ctx) {
  log('getStreams', ctx.id, ctx.isTv ? 'tv ' + ctx.season + 'x' + ctx.episode : 'movie');
  var cands = [], subs = [], seen = {};
  function add(list) {
    list.forEach(function (c) {
      var k = stripQuery(c.url);
      if (seen[k]) return;
      seen[k] = 1; cands.push(c);
    });
  }
  function addVb(r) { if (!r) return; add(r.cands); r.subs.forEach(function (x) { if (subs.length < MAX_SUBTITLES && !subs.some(function (y) { return y.url === x.url; })) subs.push(x); }); }
  var vqDone = {};
  function vq(key) { if (vqDone[key]) return Promise.resolve(); vqDone[key] = 1; return vidqueen(ctx, key).then(add); }

  // 1. the two cheapest answers decide whether the title exists on the PunkFlix / VidBolt side at all
  return punkflix(ctx).then(add).then(function () { return vidbolt(ctx, 'orion'); }).then(addVb)
    .then(function () {
      // 2. a title unknown to both: two VidQueen probes, then stop (garbage ids and unreleased episodes return [] fast)
      if (cands.length) return null;
      return vq('s1').then(function () { return cands.length ? null : vq('s7'); });
    })
    .then(function () {
      if (!cands.length) return null;
      var chain = Promise.resolve();
      ['dracula', 'luna', 'vega', 'callisto'].forEach(function (sv) { chain = chain.then(function () { return vidbolt(ctx, sv).then(addVb); }); });
      ['s1', 's7'].concat(ctx.settings.pngServers ? ['s6'] : []).forEach(function (k) { chain = chain.then(function () { return vq(k); }); });
      return chain;
    })
    .then(function () {
      // 3. drop servers whose first segment does not download for this title
      var chain = Promise.resolve(), keep = [];
      cands.forEach(function (c) { chain = chain.then(function () { return probe(c); }).then(function (ok) { if (ok) keep.push(c); }); });
      return chain.then(function () { cands = keep; });
    })
    .then(function () {
      if (!cands.length) { log('no streams'); return []; }
      cands.forEach(function (c) { c._score = score(c); });
      cands.sort(function (a, b) { return b._score - a._score; });
      var best = cands[0];
      log('best', best.server, best.height, 'of', cands.length, cands.map(function (c) { return c.server; }).join(','));
      var out = [toStream(best, SF_NAME + ' - Auto (Best)', subs)];
      cands.forEach(function (c) { out.push(toStream(c, null, subs)); });
      return out;
    })
    .catch(function (e) { log('FATAL', String(e && e.message || e)); return []; });
}

if (typeof module !== 'undefined' && module.exports) module.exports = { getStreams: getStreams, onSettings: onSettings };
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
