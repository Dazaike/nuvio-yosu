// 7Movies (7movies.ac) provider for Nuvio. Promise-based on purpose (no async/await), plain ES5, no WebAssembly / Buffer / TextEncoder.
//
// How 7movies.ac plays something (re-verified 2026-12-09):
//   title page  https://7movies.ac/movie/<tmdb>  ->  /watch page puts an <iframe> on https://embed.vidrift.net/embed2/play#type=movie&id=<tmdb>...
//   the embed's JS calls  GET https://embed.vidrift.net/api/boot/movie/<tmdb>   (tv: /api/boot/tv/<tmdb>/<season>/<episode>)
//   and gets JSON  { meta: { bigbangUrl, bigbangFallback, bigbangSubtitles, evionUrl, vexonUrl, orionStreams[], warmManifests, ... } }.
// The lanes, as they behave today:
//   BigBang  meta.bigbangUrl     header-free HLS master (fMP4 segments, many audio languages). Only a few titles, and ONLY when the
//                                x-embed-parent header is https://vidrift.net (the embed's own site); parent 7movies.ac gets bigbangUrl:"".
//   Evion    meta.evionUrl       header-free HLS (MPEG-TS, 1080p/720p), TV episodes.
//   Vexon    meta.vexonUrl       same shape, movies (rare).
//   Orion    meta.orionStreams[] relative /api/orion/<id>/master.m3u8 (HEVC HLS, ~360-480p) or .../video.mp4 (HEVC, up to 1080p, Range works).
//                                Needs a Referer on the embed origin, otherwise 403.
// What blocks non-browser clients: a Cloudflare custom rule on /api/boot answers 403 "Sorry, you have been blocked" to a Chrome-for-Windows
// User-Agent that does not come from a real Chrome (it was the plugin's old UA, which is why 7Movies went dead). Every non-Chrome UA and
// the Android Chrome UA pass. embed.vidrift.net additionally blocks Node/OkHttp-like TLS stacks for any UA, so embed.vidrift.in (same
// API) is tried first. The API also rate-limits to roughly 20 boots a minute per IP (429, retry-after 60).

var EMBEDS = ['https://embed.vidrift.in', 'https://embed.vidrift.net'];   // identical API; .in is the one that answers non-browser stacks
var PARENT = 'https://vidrift.net';                      // x-embed-parent: the only parent that is also given BigBang; Evion/Orion are identical for 7movies.ac
var USER_AGENT = 'Mozilla/5.0 (Linux; Android 13; SM-G991B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36';
var REQUEST_TIMEOUT_MS = 12000;
var MAX_ORION = 4;             // Orion lists one entry per dub (up to ~5); keep the first few
var WANT_SUBTITLES = true;     // inline ONE English subtitle as a data: URI (the .vtt URLs end in .png, which players do not guess)
var MAX_SUBTITLE_BYTES = 400000;
var CACHE_MS = 5 * 60 * 1000;
var DEBUG = true;
var T0 = Date.now();
function log() { if (DEBUG) console.log.apply(console, ['[7Movies +' + (Date.now() - T0) + 'ms]'].concat([].slice.call(arguments))); }

function utf8Bytes(str) {
  var out = [];
  for (var i = 0; i < str.length; i++) {
    var c = str.charCodeAt(i);
    if (c >= 0xd800 && c < 0xdc00 && i + 1 < str.length) {
      var d = str.charCodeAt(i + 1);
      if (d >= 0xdc00 && d < 0xe000) { c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00); i++; }
    }
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  return out;
}

var B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function base64(bytes) {
  var s = '';
  for (var i = 0; i < bytes.length; i += 3) {
    var a = bytes[i], b = i + 1 < bytes.length ? bytes[i + 1] : 0, c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    s += B64.charAt(a >> 2) + B64.charAt(((a & 3) << 4) | (b >> 4));
    s += i + 1 < bytes.length ? B64.charAt(((b & 15) << 2) | (c >> 6)) : '=';
    s += i + 2 < bytes.length ? B64.charAt(c & 63) : '=';
  }
  return s;
}

function withTimeout(p, ms, what) {
  if (typeof setTimeout !== 'function') return p;
  return new Promise(function (resolve, reject) {
    var t = setTimeout(function () { reject(new Error('timeout ' + what)); }, ms);
    p.then(function (v) { clearTimeout(t); resolve(v); }, function (e) { clearTimeout(t); reject(e); });
  });
}

// Headers the embed's own JS sends from inside the iframe (same-origin fetch).
function embedHeaders(embed) {
  return {
    'User-Agent': USER_AGENT,
    'Accept': '*/*',
    'Accept-Language': 'en-US,en;q=0.9',
    'Referer': embed + '/embed2/play',
    'x-embed-parent': PARENT,
    'sec-fetch-mode': 'cors',
    'sec-fetch-site': 'same-origin',
    'sec-fetch-dest': 'empty'
  };
}

function bootPath(mediaType, tmdbId, season, episode) {
  if (mediaType === 'tv') return '/api/boot/tv/' + encodeURIComponent(tmdbId) + '/' + (parseInt(season, 10) || 1) + '/' + (parseInt(episode, 10) || 1);
  return '/api/boot/movie/' + encodeURIComponent(tmdbId);
}

// Tries each embed host in order. A 403 (Cloudflare block page) or network error moves on to the next host; a 429 stops (same backend, would only
// burn the limit). Resolves { host, meta } or null. Never rejects.
function boot(mediaType, tmdbId, season, episode) {
  var path = bootPath(mediaType, tmdbId, season, episode);
  function attempt(i) {
    if (i >= EMBEDS.length) return Promise.resolve(null);
    var host = EMBEDS[i], status = 0;
    return withTimeout(fetch(host + path, { headers: embedHeaders(host) }), REQUEST_TIMEOUT_MS, host + path).then(function (r) {
      status = r.status;
      log('HTTP', r.status, host + path);
      if (status === 429) { log('rate limited by the embed (429); try again in a minute'); return { stop: true }; }
      if (!r.ok) throw new Error(status === 403 ? 'blocked by Cloudflare (403)' : 'boot HTTP ' + status);
      return r.json().then(function (j) { return { host: host, meta: (j && j.meta) || {} }; });
    }).catch(function (e) {
      log('boot failed on', host, String(e && e.message || e));
      return attempt(i + 1);
    }).then(function (res) { return res && res.stop ? null : res; });
  }
  return attempt(0);
}

// Language names of the master's audio renditions, only for the stream description.
function audioNames(master) {
  var out = [], re = /#EXT-X-MEDIA:TYPE=AUDIO[^\n]*?NAME="([^"]+)"/g, m;
  while ((m = re.exec(master))) if (out.indexOf(m[1]) < 0) out.push(m[1]);
  return out;
}

function topHeight(master) {
  var h = 0, re = /#EXT-X-STREAM-INF:[^\n]*RESOLUTION=\d+x(\d+)/g, m;
  while ((m = re.exec(master))) h = Math.max(h, +m[1]);
  return h;
}

function heightText(h) {
  if (h >= 2000) return '4K';
  if (h >= 1000) return '1080p';
  if (h >= 700) return '720p';
  if (h > 0) return h + 'p';
  return 'Auto';
}

function fetchEnglishSubtitle(meta) {
  if (!WANT_SUBTITLES) return Promise.resolve([]);
  var list = meta.bigbangSubtitles || [], en = null;
  for (var i = 0; i < list.length; i++) if (list[i] && list[i].lang === 'en' && list[i].url) { en = list[i]; break; }
  if (!en) return Promise.resolve([]);
  return withTimeout(fetch(en.url, { headers: { 'User-Agent': USER_AGENT } }), REQUEST_TIMEOUT_MS, 'subtitle').then(function (r) {
    return r.ok ? r.text() : '';
  }).then(function (txt) {
    if (!txt || txt.indexOf('WEBVTT') !== 0 || txt.length > MAX_SUBTITLE_BYTES) return [];
    return [{ url: 'data:text/vtt;base64,' + base64(utf8Bytes(txt)), label: 'English', lang: 'en' }];
  }).catch(function (e) { log('subtitle ERROR', String(e && e.message || e)); return []; });
}

// Fetches an HLS master (headers optional) and resolves its text, or '' when it is not a live playlist. Never rejects.
function probeMaster(url, headers, what) {
  return withTimeout(fetch(url, { headers: headers }), REQUEST_TIMEOUT_MS, what).then(function (r) {
    log('HTTP', r.status, what);
    return r.ok ? r.text() : '';
  }).then(function (t) { return t && t.indexOf('#EXTM3U') === 0 ? t : ''; }).catch(function (e) {
    log(what, 'ERROR', String(e && e.message || e));
    return '';
  });
}

// BigBang: header-free, adaptive, many audio languages. Resolves [stream] or [].
function bigbang(meta) {
  if (!meta.bigbangUrl) return Promise.resolve([]);
  return probeMaster(meta.bigbangUrl, { 'User-Agent': USER_AGENT }, 'BigBang master').then(function (master) {
    if (!master) return [];
    var audio = audioNames(master), q = heightText(topHeight(master));
    return fetchEnglishSubtitle(meta).then(function (subs) {
      return [{
        name: '7Movies - BigBang (Auto)',
        title: 'BigBang - ' + q + (audio.length ? ' | ' + audio.length + ' audio' : '') + (subs.length ? ' | subs' : ''),
        description: 'Source: BigBang CDN via embed.vidrift | adaptive HLS (fMP4, H.264)' + (audio.length ? ' | audio: ' + audio.join(', ') : ''),
        url: meta.bigbangUrl,
        quality: q,
        type: 'hls',
        headers: { 'User-Agent': USER_AGENT },
        subtitles: subs
      }];
    });
  });
}

// Evion / Vexon: header-free HLS (MPEG-TS). Probed once so a dead link is not listed. Resolves [stream] or [].
function plainHls(label, url) {
  if (!url) return Promise.resolve([]);
  return probeMaster(url, { 'User-Agent': USER_AGENT }, label + ' master').then(function (master) {
    if (!master) return [];
    var q = heightText(topHeight(master));
    return [{
      name: '7Movies - ' + label + ' (' + q + ')',
      title: label + ' - ' + q + ' | HLS (H.264)',
      description: 'Source: ' + label + ' via embed.vidrift | HLS',
      url: url,
      quality: q,
      type: 'hls',
      headers: { 'User-Agent': USER_AGENT },
      subtitles: []
    }];
  });
}

// Orion: HEVC. HLS entries use the master inlined in meta.warmManifests when present (no extra fetch), otherwise it is probed; mp4 entries get a
// 1-byte Range probe. Both need Referer = the embed origin. Resolves [stream] or [].
function orion(host, meta, o) {
  if (!o || !o.url) return Promise.resolve([]);
  var url = o.url.charAt(0) === '/' ? host + o.url : o.url;
  var headers = { 'User-Agent': USER_AGENT, 'Referer': host + '/' };
  var h = 0, rg = o.rungs || [], i, label = String(o.name || 'Orion').replace(/\s*\u00b7\s*/g, ' ');
  for (i = 0; i < rg.length; i++) h = Math.max(h, rg[i].height || 0);
  var isMp4 = o.type === 'mp4' || /\.mp4(\?|$)/.test(url);
  var warm = !isMp4 && meta.warmManifests && typeof meta.warmManifests[o.url] === 'string' ? meta.warmManifests[o.url] : '';
  var alive;
  if (isMp4) {
    alive = withTimeout(fetch(url, { headers: { 'User-Agent': USER_AGENT, 'Referer': host + '/', 'Range': 'bytes=0-0' } }), REQUEST_TIMEOUT_MS, 'Orion mp4').then(function (r) {
      log('HTTP', r.status, 'Orion mp4');
      return r.status === 206 || r.status === 200;
    }).catch(function (e) { log('Orion mp4 ERROR', String(e && e.message || e)); return false; });
  } else if (warm.indexOf('#EXTM3U') === 0) {
    h = h || topHeight(warm);
    alive = Promise.resolve(true);
  } else {
    alive = probeMaster(url, headers, 'Orion master').then(function (m) { if (m) h = h || topHeight(m); return !!m; });
  }
  return alive.then(function (ok) {
    if (!ok) return [];
    var q = h ? heightText(h) : 'Auto';
    var s = {
      name: '7Movies - ' + label + (h ? ' ' + q : '') + ' HEVC',
      title: label + (h ? ' - ' + q : '') + ' | ' + (isMp4 ? 'MP4' : 'HLS') + ' (HEVC)',
      description: 'Source: Orion via embed.vidrift | HEVC ' + (isMp4 ? 'MP4' : 'HLS') + ' (needs a Referer header; the player must decode H.265)',
      url: url,
      quality: q,
      headers: headers,
      subtitles: []
    };
    if (!isMp4) s.type = 'hls';
    return [s];
  });
}

var cache = {};

function getStreams(tmdbId, mediaType, season, episode) {
  var isTv = mediaType === 'tv' || mediaType === 'series';
  var type = isTv ? 'tv' : 'movie';
  var key = [tmdbId, type, isTv ? season || 1 : '', isTv ? episode || 1 : ''].join(':');
  var hit = cache[key];
  if (hit && Date.now() - hit.t < CACHE_MS) { log('cache hit', key); return Promise.resolve(hit.v); }
  T0 = Date.now();
  log('getStreams', tmdbId, type, season, episode);
  return boot(type, tmdbId, season, episode).then(function (b) {
    if (!b) { log('no usable embed host (blocked, rate limited, or unreachable)'); return []; }
    var meta = b.meta, os = (meta.orionStreams || []).slice(0, MAX_ORION), jobs = [bigbang(meta), plainHls('Evion', meta.evionUrl), plainHls('Vexon', meta.vexonUrl)], i;
    for (i = 0; i < os.length; i++) jobs.push(orion(b.host, meta, os[i]));
    return Promise.all(jobs).then(function (lists) {
      var v = [];
      for (var k = 0; k < lists.length; k++) v = v.concat(lists[k]);
      log('streams:', v.length);
      if (v.length) cache[key] = { t: Date.now(), v: v };
      return v;
    });
  }).catch(function (e) { log('FATAL', String(e && e.message || e)); return []; });
}

if (typeof module !== 'undefined' && module.exports) module.exports = { getStreams: getStreams, _internals: { bootPath: bootPath, audioNames: audioNames, topHeight: topHeight, embedHeaders: embedHeaders } };
else { global.getStreams = getStreams; }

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
