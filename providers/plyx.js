// Plyx (plyx.cc) - Nuvio local scraper.
//
// plyx.cc is a catalogue front end: its "Watchlane" source is an iframe of vidy.st, and vidy.st gets every stream from
// api.wecollege.net. This provider talks to that backend directly (plyx.cc's own edge refuses non-browser TLS clients, and the
// iframe hop adds nothing):
//
//   1. GET  db.wecollege.net/3/{movie|tv}/{tmdbId}   key-free TMDB mirror: title, year, imdb id, season count
//   2. GET  api.wecollege.net/seed?mediaId={tmdbId}  short-lived seed (30 s) used as the cipher key
//   3. GET  api.wecollege.net/{server}/sources?...&enc=2&seed=...   one call per server, body is a base64url ciphertext
//   4. decrypt (port of vidy.st's stream cipher, plain JS) -> { sources:[{quality,url}], subtitles, playlist }
//
// Every stream needs "Referer: https://www.vidy.st/" (hotlink check on the CDN hosts), nothing else.
// Written in ES5 promise chains for Nuvio's QuickJS runtime: no Buffer, TextEncoder, setTimeout or WebAssembly.

var TAG = '[Plyx]';
var META_BASE = 'https://db.wecollege.net/3';
var API_BASE = 'https://api.wecollege.net';
var VIDY_REFERER = 'https://www.vidy.st/';
// Accept-Language is mandatory: api.wecollege.net answers 403 {"error":"forbidden"} without it (Node fetch/browsers add one on their own, Nuvio's OkHttp does not).
var API_HEADERS = { 'Origin': 'https://www.vidy.st', 'Referer': VIDY_REFERER, 'Accept': 'application/json, text/plain, */*', 'Accept-Language': 'en-US,en;q=0.9' };
var STREAM_HEADERS = { 'Referer': VIDY_REFERER };
var CACHE_MS = 5 * 60 * 1000;
var SEED_MS = 25 * 1000; // the API says 30 s

// Servers tested from Node. core: always on, answers in about 0.15 to 5 s and its segments download fast.
// extra: opt-in; slow (5 to 16 s) or less reliable (Chicago's segments took up to 12 s; Seattle's TV segments answered 400 for every show
// tried, so it is movie-only). dub: other audio, opt-in. Left out: Portland (500/503), Cancun (0 sources or 500), Austin (same Hindi CDN as
// Delhi), Berlin (German MP4 only); Atlanta and Dallas are still in vidy.st's menu but their routes answer 404.
var SERVERS = [
  { id: 'miami', name: 'Miami', tier: 'core', note: 'HLS up to 2160p' },
  { id: 'boise', name: 'Boise', tier: 'core', note: 'HLS up to 2160p' },
  { id: 'phoenix', name: 'Phoenix', tier: 'core', note: 'HLS' },
  { id: 'reno', name: 'Reno', tier: 'core', note: 'HLS' },
  { id: 'nashville', name: 'Nashville', tier: 'core', note: 'HLS' },
  { id: 'seattle', name: 'Seattle', tier: 'extra', note: 'HLS', movieOnly: true },
  { id: 'chicago', name: 'Chicago', tier: 'extra', note: 'HLS' },
  { id: 'oakland', name: 'Oakland', tier: 'extra', note: 'HLS' },
  { id: 'vegas', name: 'Vegas', tier: 'extra', note: 'HLS' },
  { id: 'munich', name: 'Munich', tier: 'dub', note: 'German audio, HLS' },
  { id: 'paris', name: 'Paris', tier: 'dub', note: 'French audio, HLS' },
  { id: 'delhi', name: 'Delhi', tier: 'dub', note: 'Hindi audio, HLS' }
];
var PRIMARY = ['miami', 'boise']; // multi-quality masters, preferred for "Auto (Best)"

function log() {
  try { console.log.apply(console, [TAG].concat([].slice.call(arguments))); } catch (e) { /* ignore */ }
}

// ---------------------------------------------------------------------------------------------------------------------
// vidy.st payload cipher (port of the site's bundle; plain 32-bit integer maths)
// ---------------------------------------------------------------------------------------------------------------------
var K = [1116352408, 1899447441, 3049323471, 3921009573, 961987163, 1508970993, 2453635748, 2870763221, 3624381080, 310598401, 607225278, 1426881987, 1925078388, 2162078206, 2614888103, 3248222580];

function mix(e) {
  e >>>= 0; e ^= e >>> 16; e = Math.imul(e, 2246822507) >>> 0; e ^= e >>> 13; e = Math.imul(e, 3266489909) >>> 0; e ^= e >>> 16;
  return e >>> 0;
}
function rotl(e, t) {
  e >>>= 0; t &= 31;
  return t === 0 ? e : ((e << t) | (e >>> (32 - t))) >>> 0;
}
function cipherInit(seed, mediaId) {
  var h = 2166136261, i;
  for (i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619) >>> 0;
  h = mix(h);
  var s = mix(h ^ mix((mediaId >>> 0) ^ 2654435769)) >>> 0;
  var S = new Array(61);
  for (var e = 0; e < 8; e++) {
    var t = s % 61;
    s = rotl((s + 2654435769) >>> 0, 7 + (7 & e));
    S[t] = (s ^ mix(s)) >>> 0;
    s = mix((s + t) >>> 0);
  }
  return { S: S, acc: mix(2779096485 ^ s) >>> 0 };
}
function cipherStep(st, n) {
  var o = st.S, acc = st.acc, d = acc % 61;
  var r = 0 - Number(d in o);
  var i = o[d] >>> 0;
  var s = (i ^ (Math.imul(2654435769, n + 1) >>> 0)) >>> 0;
  var l = (((acc ^ s) >>> 0) | ((acc & s & r) >>> 0)) >>> 0;
  l = (rotl((l + acc) >>> 0, 31 & d) ^ rotl(acc, 31 & Math.imul(d, 7))) >>> 0;
  acc = mix((l + 2654435769) >>> 0);
  o[d] = acc >>> 0;
  st.acc = acc;
  return acc >>> 0;
}
function utf8Decode(bytes, from) {
  var out = '', i = from, c, c2, c3, c4, cp;
  while (i < bytes.length) {
    c = bytes[i++];
    if (c < 0x80) { out += String.fromCharCode(c); continue; }
    if (c >= 0xc0 && c < 0xe0) { c2 = bytes[i++] & 63; out += String.fromCharCode(((c & 31) << 6) | c2); continue; }
    if (c >= 0xe0 && c < 0xf0) { c2 = bytes[i++] & 63; c3 = bytes[i++] & 63; out += String.fromCharCode(((c & 15) << 12) | (c2 << 6) | c3); continue; }
    c2 = bytes[i++] & 63; c3 = bytes[i++] & 63; c4 = bytes[i++] & 63;
    cp = (((c & 7) << 18) | (c2 << 12) | (c3 << 6) | c4) - 0x10000;
    out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 1023));
  }
  return out;
}
// base64url ciphertext -> plaintext JSON string, or throws when the seed does not match
function decryptPayload(b64, seed, mediaId) {
  var t = b64.replace(/-/g, '+').replace(/_/g, '/');
  while (t.length % 4) t += '=';
  var bin = atob(t), data = new Array(bin.length), i;
  for (i = 0; i < bin.length; i++) data[i] = bin.charCodeAt(i);
  var st = cipherInit(seed, mediaId), n = 0, v, e = 0;
  while (e < data.length) {
    v = cipherStep(st, n++);
    data[e++] ^= v & 255;
    if (e < data.length) data[e++] ^= (v >>> 8) & 255;
    if (e < data.length) data[e++] ^= (v >>> 16) & 255;
    if (e < data.length) data[e++] ^= (v >>> 24) & 255;
  }
  if (data[0] !== 109 || data[1] !== 118 || data[2] !== 109 || data[3] !== 49) throw new Error('bad seed or payload');
  return utf8Decode(data, 4);
}

// ---------------------------------------------------------------------------------------------------------------------
// network
// ---------------------------------------------------------------------------------------------------------------------
function httpError(r, what) {
  var e = new Error(what + ' HTTP ' + r.status);
  e.status = r.status;
  return e;
}
function getJson(url, headers, what) {
  return fetch(url, { headers: headers }).then(function (r) {
    if (r.status !== 200) throw httpError(r, what);
    return r.json();
  });
}

var seedCache = {};
function getSeed(mediaId, fresh) {
  var c = seedCache[mediaId];
  if (!fresh && c && c.exp > Date.now()) return c.p;
  var p = getJson(API_BASE + '/seed?mediaId=' + encodeURIComponent(mediaId), API_HEADERS, 'seed').then(function (j) {
    if (!j || !j.seed) throw new Error('seed missing');
    return String(j.seed);
  });
  seedCache[mediaId] = { exp: Date.now() + SEED_MS, p: p };
  p.then(null, function () { if (seedCache[mediaId] && seedCache[mediaId].p === p) delete seedCache[mediaId]; });
  return p;
}

var metaCache = {};
function getMeta(type, id) {
  var key = type + ':' + id;
  if (metaCache[key]) return Promise.resolve(metaCache[key]);
  var url = META_BASE + '/' + type + '/' + id + '?append_to_response=external_ids&language=en';
  return getJson(url, { 'Accept': 'application/json' }, 'tmdb').then(function (j) {
    var title = j.title || j.name || '';
    if (!title) throw new Error('title missing');
    var date = j.release_date || j.first_air_date || '';
    var year = parseInt(String(date).slice(0, 4), 10) || '';
    var imdb = j.imdb_id || (j.external_ids && j.external_ids.imdb_id) || '';
    var m = { title: title, year: year, imdb: imdb, seasons: j.number_of_seasons || '' };
    metaCache[key] = m;
    return m;
  });
}

function fetchServer(server, meta, ctx, retried) {
  return getSeed(ctx.id, !!retried).then(function (seed) {
    var q = 'title=' + encodeURIComponent(encodeURIComponent(meta.title)) +
      '&mediaType=' + ctx.type +
      '&year=' + meta.year +
      (ctx.type === 'tv' && meta.seasons ? '&totalSeasons=' + meta.seasons : '') +
      '&episodeId=' + ctx.episode + '&seasonId=' + ctx.season +
      '&tmdbId=' + ctx.id + '&imdbId=' + encodeURIComponent(meta.imdb) +
      '&enc=2&seed=' + encodeURIComponent(seed);
    return fetch(API_BASE + '/' + server.id + '/sources?' + q, { headers: API_HEADERS }).then(function (r) {
      if (r.status === 401 && !retried) return fetchServer(server, meta, ctx, true); // seed expired between calls
      if (r.status !== 200) throw httpError(r, server.id);
      return r.text().then(function (body) { return JSON.parse(decryptPayload(body.trim(), seed, Number(ctx.id))); });
    });
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// stream building
// ---------------------------------------------------------------------------------------------------------------------
function qNum(label) {
  var m = /(\d{3,4})\s*p?/i.exec(String(label || ''));
  return m ? parseInt(m[1], 10) : 0;
}
function qLabel(n) { return n ? n + 'p' : 'Auto'; }

function pickSubtitles(subs) {
  var out = [], i, s, lang;
  for (i = 0; i < (subs || []).length; i++) {
    s = subs[i];
    lang = String(s.lang || s.language || s.label || '');
    if (!s.url || !/^en/i.test(lang) || /sdh|hearing|forced/i.test(lang)) continue;
    out.push({ url: s.url, lang: 'en', label: 'English' });
  }
  return out;
}

// A subtitle is only returned when it really is a text track: some hosts answer with a Cloudflare challenge page or an error.
function validSubtitle(sub) {
  return fetch(sub.url).then(function (r) {
    if (r.status !== 200) return null;
    return r.text().then(function (t) {
      return /^\s*(\uFEFF)?(WEBVTT|\d+\s*\r?\n\d\d:\d\d)/.test(t) ? sub : null;
    });
  }).then(null, function () { return null; });
}
function collectSubtitles(results) {
  var cands = [], seen = {};
  results.forEach(function (r) {
    pickSubtitles(r.data.subtitles).forEach(function (s) { if (!seen[s.url]) { seen[s.url] = 1; cands.push(s); } });
  });
  return Promise.all(cands.slice(0, 4).map(validSubtitle)).then(function (res) {
    return res.filter(function (s) { return s; }).slice(0, 2);
  });
}

function buildStreams(results, meta, ctx, subtitles) {
  var streams = [], seen = {};
  var epTag = ctx.type === 'tv' ? ' S' + ctx.season + 'E' + ctx.episode : '';
  var base = meta.title + (meta.year ? ' (' + meta.year + ')' : '') + epTag;

  function add(name, server, url, qualityLabel, note) {
    if (!url || seen[url]) return;
    seen[url] = 1;
    streams.push({
      name: name,
      title: base + '\n' + server.name + ' - ' + note,
      url: url,
      quality: qualityLabel,
      headers: STREAM_HEADERS,
      subtitles: subtitles
    });
  }

  // "Auto (Best)": the multi-quality master of the first primary server that answered, else the best single source.
  var auto = null, i, r;
  for (i = 0; i < PRIMARY.length && !auto; i++) {
    r = results.filter(function (x) { return x.server.id === PRIMARY[i] && x.data.playlist; })[0];
    if (r) auto = { server: r.server, url: r.data.playlist, q: qLabel(Math.max.apply(null, (r.data.sources || []).map(function (s) { return qNum(s.quality); }).concat([0]))) };
  }
  if (!auto) {
    var bestN = -1;
    results.forEach(function (x) {
      (x.data.sources || []).forEach(function (s) {
        var n = qNum(s.quality);
        if (s.url && n > bestN) { bestN = n; auto = { server: x.server, url: s.url, q: qLabel(n) }; }
      });
    });
    if (!auto) {
      results.forEach(function (x) { if (!auto && x.data.sources && x.data.sources[0] && x.data.sources[0].url) auto = { server: x.server, url: x.data.sources[0].url, q: 'Auto' }; });
    }
  }
  if (!auto) return [];
  // tail.js never lists the "Auto (Best)" row, so its URL is not marked as seen: the server it came from lists it under its own name.
  streams.push({
    name: 'Plyx Auto (Best)',
    title: base + '\n' + auto.server.name + ' - adaptive, best quality first',
    url: auto.url,
    quality: auto.q,
    headers: STREAM_HEADERS,
    subtitles: subtitles
  });

  // Individual servers; the first multi-quality server also lists its fixed resolutions so quality filters can pick one.
  var variantsDone = false;
  results.forEach(function (x) {
    var d = x.data, srcs = (d.sources || []).filter(function (s) { return s.url; });
    if (d.playlist) {
      // The first server with fixed resolutions lists those (its master would only repeat the highest one), the others their master.
      if (!variantsDone && srcs.length > 1) {
        variantsDone = true;
        srcs.slice().sort(function (a, b) { return qNum(b.quality) - qNum(a.quality); }).forEach(function (s) {
          add('Plyx ' + x.server.name + ' ' + qLabel(qNum(s.quality)), x.server, s.url, qLabel(qNum(s.quality)), qLabel(qNum(s.quality)) + ' only');
        });
      } else {
        add('Plyx ' + x.server.name, x.server, d.playlist, 'Auto', x.server.note + ', adaptive'); // quality of an adaptive master is read from its variants (tail.js)
      }
      return;
    }
    srcs.forEach(function (s) {
      var n = qNum(s.quality);
      var lang = /^(english|hindi)$/i.test(s.quality) ? ' ' + s.quality : ''; // Delhi labels its sources by audio language
      add('Plyx ' + x.server.name + lang, x.server, s.url, qLabel(n), x.server.note);
    });
  });
  return streams;
}

// ---------------------------------------------------------------------------------------------------------------------
// entry points
// ---------------------------------------------------------------------------------------------------------------------
function settings() {
  var s = (typeof SCRAPER_SETTINGS !== 'undefined' && SCRAPER_SETTINGS) || {};
  return {
    extra: s.include_extra === true || s.include_extra === 'true',
    dubs: s.include_dubs === true || s.include_dubs === 'true'
  };
}

var resultCache = {};

function getStreams(tmdbId, mediaType, season, episode) {
  try {
    var id = String(tmdbId == null ? '' : tmdbId).trim();
    var type = mediaType === 'movie' ? 'movie' : (mediaType === 'tv' ? 'tv' : '');
    if (!/^\d{1,9}$/.test(id) || !type) return Promise.resolve([]);
    var s = type === 'tv' ? (season == null || season === '' || isNaN(Number(season)) ? 1 : Number(season)) : 1;
    var e = type === 'tv' ? (episode == null || episode === '' || isNaN(Number(episode)) ? 1 : Number(episode)) : 1;
    var cfg = settings();
    var ctx = { id: id, type: type, season: s, episode: e };
    var key = [type, id, s, e, cfg.extra ? 1 : 0, cfg.dubs ? 1 : 0].join(':');
    var hit = resultCache[key];
    if (hit && hit.exp > Date.now()) return Promise.resolve(hit.streams);

    var servers = SERVERS.filter(function (sv) { return !(sv.movieOnly && type !== 'movie') && (sv.tier === 'core' || (sv.tier === 'extra' && cfg.extra) || (sv.tier === 'dub' && cfg.dubs)); });
    var t0 = Date.now();

    return Promise.all([getMeta(type, id), getSeed(id)]).then(function (arr) {
      var meta = arr[0];
      return Promise.all(servers.map(function (sv) {
        return fetchServer(sv, meta, ctx, false).then(function (data) {
          if (!data || !data.sources || !data.sources.length) return null;
          log(sv.id, 'ok', data.sources.length, 'source(s)', Date.now() - t0, 'ms');
          return { server: sv, data: data };
        }, function (err) {
          log(sv.id, 'failed:', String(err && err.message || err).slice(0, 100));
          return null;
        });
      })).then(function (all) {
        var results = all.filter(function (x) { return x; });
        if (!results.length) return [];
        return collectSubtitles(results).then(function (subs) {
          var streams = buildStreams(results, meta, ctx, subs);
          log(type, id, s + 'x' + e, '->', streams.length, 'stream(s) in', Date.now() - t0, 'ms');
          if (streams.length) resultCache[key] = { exp: Date.now() + CACHE_MS, streams: streams };
          return streams;
        });
      });
    }).then(null, function (err) {
      log('error:', String(err && err.message || err).slice(0, 120));
      return [];
    });
  } catch (err) {
    log('error:', String(err && err.message || err).slice(0, 120));
    return Promise.resolve([]);
  }
}

function onSettings() {
  return [
    { type: 'info', label: 'Plyx streams come from the Watchlane (vidy.st) servers. Miami and Boise carry up to 2160p; Phoenix, Reno and Nashville are backups.' },
    { type: 'toggle', key: 'include_extra', label: 'Include extra servers', description: 'Seattle (movies only), Chicago, Oakland, Vegas. Slower (up to 15 s) or less reliable; the stream list appears later.', defaultValue: false },
    { type: 'toggle', key: 'include_dubs', label: 'Include dubbed servers', description: 'Munich (German), Paris (French) and Delhi (Hindi) audio.', defaultValue: false }
  ];
}

if (typeof module !== 'undefined' && module.exports) module.exports = { getStreams: getStreams, onSettings: onSettings, _internals: { decryptPayload: decryptPayload, utf8Decode: utf8Decode } };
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
