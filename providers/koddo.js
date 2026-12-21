// Koddo (koddo.to) provider for Nuvio. Runs in QuickJS: only fetch, URL, atob/btoa, AbortController, Uint8Array.
//
// Chain (all plain HTTPS, see README):
//   TMDB id --api.themoviedb.org--> title + year
//   GET  koddo.to/v1/search/<title>                         -> { results: [{ id, kind, name, year }] }   (koddo's own 8-char title id;
//                                                              Cloudflare 403s a Chrome User-Agent without client hints, so this call sends a bare one)
//   GET  koddo.to/api/player-gate/status?t=<id>[.<s>.<e>]   -> { ok, grant, exp }     needs the cookie `sid` (a browser session that
//                                                              passed koddo's invisible Turnstile check) + the same User-Agent / sec-ch-ua
//   GET  <host>/c/v2/<grant>/master.m3u8?cv=14              -> { sources: [{ id, label, type, url, quality|maxQuality, ... }] }
//                                                              (needs Referer/Origin https://koddo.to)
//   every source URL (HLS master or MKV file) is played with Referer + Origin = https://koddo.to
//   GET  arachnidly.click/subtitles/catalog?title=<id>[&season=&episode=] + /subtitles/proxy?t=...  -> WebVTT (inlined as data: URI)
// A plugin cannot pass Turnstile, so the `sid` cookie comes from the plugin settings (pasted) or from a yosu-box /koddo/session
// token server that mints and renews it with a real Chrome.

var SITE = 'https://koddo.to';
var DEFAULT_HOST = 'https://meetelongate.cyou';
// The player hosts are a pool of interchangeable domains (any of them answers any grant; the source URLs name the host koddo picked for
// the title), so a dead one is skipped.
var FALLBACK_HOSTS = ['https://openarachnid.click', 'https://useshwifty.cyou'];
var SUB_HOST = 'https://arachnidly.click';
var TMDB_API_KEY = '439c478a771f35c05022f9feabcca01c';   // the public key the other providers of this ecosystem use
var TAG = '[Koddo]';
var CACHE_MS = 5 * 60 * 1000;
var STEP_TIMEOUT = 9000;       // one request
var PROBE_TIMEOUT = 12000;     // one source (master + variant + key + first segment)
var DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
var cache = {};
var infoCache = {};

function log() {
  try { console.log.apply(console, [TAG].concat([].slice.call(arguments))); } catch (e) {}
}

function settings() {
  var s = (typeof SCRAPER_SETTINGS !== 'undefined' && SCRAPER_SETTINGS) || {};
  return {
    sid: String(s.sid || '').replace(/^\s+|\s+$/g, '').replace(/^sid=/, ''),
    ua: String(s.user_agent || '').replace(/^\s+|\s+$/g, ''),
    sua: String(s.sec_ch_ua || '').replace(/^\s+|\s+$/g, ''),
    tokenUrl: String(s.token_url || '').replace(/\s+/g, '')
  };
}

// Races a fetch promise against a timer (when the runtime has one) and aborts it on timeout.
function timed(ctl, req, ms, what) {
  if (typeof setTimeout !== 'function') return req;   // no timers in this runtime: rely on the host's 45 s limit
  var timer;
  var guard = new Promise(function (_, reject) {
    timer = setTimeout(function () { if (ctl) { try { ctl.abort(); } catch (e) {} } reject(new Error('timeout ' + (what || ''))); }, ms);
  });
  return Promise.race([req, guard]).then(function (v) { clearTimeout(timer); return v; }, function (e) { clearTimeout(timer); throw e; });
}

function http(url, opts, ms, what) {
  var ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  var o = opts || {};
  if (ctl) o.signal = ctl.signal;
  return timed(ctl, fetch(url, o), ms || STEP_TIMEOUT, what || url);
}

function httpText(url, opts, ms, what) {
  var ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  var o = opts || {};
  if (ctl) o.signal = ctl.signal;
  return timed(ctl, fetch(url, o).then(function (r) {
    return r.text().then(function (t) { return { status: r.status, text: t }; });
  }), ms || STEP_TIMEOUT, what || url);
}

function playHeaders() { return { 'Referer': SITE + '/', 'Origin': SITE }; }

// ---------------------------------------------------------------------------------------------------------------------------
// session (sid cookie + the browser identity it is bound to)
// ---------------------------------------------------------------------------------------------------------------------------
var tokCache = null;
function getServerSession(url, force) {
  if (force) tokCache = null;
  if (tokCache && tokCache.url === url && tokCache.exp * 1000 - Date.now() > 10 * 60 * 1000) return Promise.resolve(tokCache);
  return http(url, { headers: { Accept: 'application/json' } }, 35000, 'token server').then(function (r) {
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }).then(function (j) {
    if (!j || typeof j.sid !== 'string' || typeof j.ua !== 'string' || typeof j.exp !== 'number') throw new Error('bad reply');
    tokCache = { url: url, sid: j.sid, ua: j.ua, sua: typeof j.sua === 'string' ? j.sua : '', exp: j.exp };
    return tokCache;
  }).then(null, function (e) { log('token server failed:', String(e && e.message || e)); return null; });
}

// Pasted settings win; else the token server; else null.
function getAuth(st, force) {
  if (st.sid) return Promise.resolve({ sid: st.sid, ua: st.ua || DEFAULT_UA, sua: st.sua, fromServer: false });
  if (!st.tokenUrl) return Promise.resolve(null);
  return getServerSession(st.tokenUrl, force).then(function (t) { return t ? { sid: t.sid, ua: t.ua, sua: t.sua, fromServer: true } : null; });
}

function gateHeaders(auth) {
  var h = { 'User-Agent': auth.ua, 'Cookie': 'sid=' + auth.sid, 'Accept': 'application/json' };
  if (auth.sua) h['sec-ch-ua'] = auth.sua;
  return h;
}

// ---------------------------------------------------------------------------------------------------------------------------
// TMDB id -> koddo title id
// ---------------------------------------------------------------------------------------------------------------------------
function norm(s) {
  s = String(s || '').toLowerCase();
  if (s.normalize) s = s.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  return s.replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '');
}

function tmdbInfo(tmdbId, mediaType) {
  var key = 'tmdb|' + mediaType + '|' + tmdbId;
  if (infoCache[key]) return Promise.resolve(infoCache[key]);
  var isTv = mediaType === 'tv';
  var url = 'https://api.themoviedb.org/3/' + (isTv ? 'tv' : 'movie') + '/' + encodeURIComponent(tmdbId) + '?api_key=' + TMDB_API_KEY;
  return http(url, { headers: { Accept: 'application/json' } }, STEP_TIMEOUT, 'tmdb').then(function (r) {
    return r.ok ? r.json() : null;
  }).then(function (d) {
    if (!d) return null;
    var titles = [];
    [isTv ? d.name : d.title, isTv ? d.original_name : d.original_title].forEach(function (t) { if (t && titles.indexOf(t) < 0) titles.push(t); });
    var date = (isTv ? d.first_air_date : d.release_date) || '';
    var info = { titles: titles, year: date ? parseInt(date.slice(0, 4), 10) : null };
    if (titles.length) infoCache[key] = info;
    return info;
  });
}

function searchSite(title, kind, year, wanted) {
  var url = SITE + '/v1/search/' + encodeURIComponent(title) + '?lang=en';
  return http(url, { headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0' } }, STEP_TIMEOUT, 'search').then(function (r) {
    return r.ok ? r.json() : null;
  }).then(function (j) {
    var list = (j && j.results) || [], best = null, bestScore = -1;
    for (var i = 0; i < list.length; i++) {
      var x = list[i];
      if (x.kind !== kind || wanted.indexOf(norm(x.name)) < 0) continue;
      var dy = year && x.year ? Math.abs(x.year - year) : (year ? 99 : 0);
      if (dy > 1) continue;
      var score = (dy === 0 ? 2 : 1);
      if (score > bestScore) { best = x; bestScore = score; }
    }
    return best;
  });
}

function findTitle(tmdbId, mediaType) {
  var key = 'id|' + mediaType + '|' + tmdbId;
  if (infoCache[key]) return Promise.resolve(infoCache[key]);
  return tmdbInfo(tmdbId, mediaType).then(function (info) {
    if (!info || !info.titles.length) { log('tmdb', tmdbId, 'unknown'); return null; }
    var kind = mediaType === 'tv' ? 'series' : 'movie';
    var wanted = info.titles.map(norm);
    var i = 0;
    var next = function () {
      if (i >= info.titles.length) return null;
      return searchSite(info.titles[i++], kind, info.year, wanted).then(function (hit) { return hit || next(); });
    };
    return next().then(function (hit) {
      if (hit) { infoCache[key] = hit.id; log(info.titles[0], info.year, '->', hit.id); return hit.id; }
      log('not on koddo:', info.titles[0], info.year);
      return null;
    });
  });
}

// ---------------------------------------------------------------------------------------------------------------------------
// gate + source list
// ---------------------------------------------------------------------------------------------------------------------------
function GateError(msg) { var e = new Error(msg); e.gate = true; return e; }

function getGrant(token, auth) {
  return httpText(SITE + '/api/player-gate/status?t=' + encodeURIComponent(token), { headers: gateHeaders(auth) }, STEP_TIMEOUT, 'gate').then(function (r) {
    var j = null;
    try { j = JSON.parse(r.text); } catch (e) { /* html (bot page) */ }
    if (!j || r.status !== 200) throw GateError('gate HTTP ' + r.status);
    if (!j.ok || !j.grant) throw GateError('session not accepted' + (j.error ? ' (' + j.error + ')' : ''));
    return { grant: j.grant, host: typeof j.host === 'string' && /^https:\/\//.test(j.host) ? j.host.replace(/\/+$/, '') : DEFAULT_HOST };
  });
}

function sleep(ms) {
  return new Promise(function (ok) { if (typeof setTimeout === 'function') setTimeout(ok, ms); else ok(); });
}

// The first call for a cold title only answers with what the backends resolved so far ("partial"); asking again (with a cache-buster,
// the answer is edge-cached for 60 s) returns the rest. Stop at "full", or when the list stopped growing.
function getSources(g) {
  var t0 = Date.now(), last = -1, polls = 0;
  var once = function () {
    polls++;
    var u = g.host + '/c/v2/' + encodeURIComponent(g.grant) + '/master.m3u8?cv=14' + (polls > 1 ? '&n=' + polls + Date.now() : '');
    return http(u, { headers: playHeaders() }, STEP_TIMEOUT + 4000, 'sources').then(function (r) {
      if (!r.ok) throw new Error('sources HTTP ' + r.status);
      return r.json();
    }).then(function (j) {
      var list = (j && j.sources) || [];
      var settled = j && j.state === 'full';
      var stable = list.length > 0 && list.length === last;
      last = list.length;
      if (settled || stable || polls >= 6 || Date.now() - t0 > 9000 || (!list.length && polls >= 2)) return list;   // nothing twice: the title / episode is not there
      return sleep(1200).then(once);
    });
  };
  return once();
}

function getSourcesAny(g) {
  var hosts = [g.host].concat(FALLBACK_HOSTS.filter(function (h) { return h !== g.host; }));
  var i = 0;
  var next = function () {
    return getSources({ grant: g.grant, host: hosts[i] }).then(null, function (e) {
      if (++i >= hosts.length) throw e;
      log('host', hosts[i - 1], 'failed (' + String(e && e.message || e) + '), trying', hosts[i]);
      return next();
    });
  };
  return next();
}

// ---------------------------------------------------------------------------------------------------------------------------
// judging a source: master -> variant -> (key) -> first segment, the way the player will walk it
// ---------------------------------------------------------------------------------------------------------------------------
function abs(base, rel) { try { return new URL(rel, base).href; } catch (e) { return rel; } }

function magic(u8) {
  if (!u8 || u8.length < 8) return 'too small';
  var head = '';
  for (var i = 0; i < Math.min(u8.length, 16); i++) head += String.fromCharCode(u8[i]);
  if (/^\s*<(!doctype|html)/i.test(head)) return 'html';
  if (u8[0] === 0x47 && (u8.length < 189 || u8[188] === 0x47)) return 'ts';
  var t = String.fromCharCode(u8[4], u8[5], u8[6], u8[7]);
  if (t === 'ftyp' || t === 'moof' || t === 'styp') return 'fmp4';
  if (u8[0] === 0x1a && u8[1] === 0x45 && u8[2] === 0xdf && u8[3] === 0xa3) return 'mkv';
  if (u8[0] === 0xff && (u8[1] & 0xf0) === 0xf0) return 'aac';
  if (u8[0] === 0x89 && u8[1] === 0x50 && u8[2] === 0x4e && u8[3] === 0x47) return 'png';   // TS wrapped in a PNG header: ExoPlayer cannot read it
  return 'unknown';
}

function head(url, h, bytes) {
  var hh = {};
  for (var k in h) hh[k] = h[k];
  hh.Range = 'bytes=0-' + (bytes - 1);
  var ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  return timed(ctl, fetch(url, { headers: hh, signal: ctl ? ctl.signal : undefined }).then(function (r) {
    if (r.status !== 200 && r.status !== 206) return { status: r.status, kind: 'http ' + r.status, len: 0 };
    return r.arrayBuffer().then(function (ab) {
      var u8 = new Uint8Array(ab);
      return { status: r.status, kind: magic(u8), len: u8.length };
    });
  }), PROBE_TIMEOUT, 'segment');
}

// -> { ok, w, h, hevc, why }
function probeHls(url) {
  var H = playHeaders();
  var out = { ok: false, w: 0, h: 0, hevc: false, why: '' };
  return httpText(url, { headers: H }, STEP_TIMEOUT, 'master').then(function (m) {
    if (m.status !== 200 || !/^#EXTM3U/.test(m.text.replace(/^\s+/, ''))) { out.why = 'master ' + m.status; return null; }
    var lines = m.text.split(/\r?\n/);
    if (!/#EXT-X-STREAM-INF/.test(m.text)) return { url: url, text: m.text };
    var best = null, bestBw = -1;
    for (var i = 0; i < lines.length; i++) {
      if (lines[i].indexOf('#EXT-X-STREAM-INF') !== 0) continue;
      var nxt = (lines[i + 1] || '').replace(/^\s+|\s+$/g, '');
      if (!nxt || nxt.charAt(0) === '#') continue;
      var bw = /BANDWIDTH=(\d+)/.exec(lines[i]); bw = bw ? parseInt(bw[1], 10) : 0;
      if (bw > bestBw) { bestBw = bw; best = { u: nxt, inf: lines[i] }; }
    }
    if (!best) { out.why = 'no variant'; return null; }
    var res = /RESOLUTION=(\d+)x(\d+)/.exec(best.inf);
    if (res) { out.w = parseInt(res[1], 10); out.h = parseInt(res[2], 10); }
    out.hevc = /CODECS="[^"]*(hev1|hvc1|dvh1|dvhe)/i.test(best.inf);
    var vu = abs(url, best.u);
    return httpText(vu, { headers: H }, STEP_TIMEOUT, 'variant').then(function (v) {
      if (v.status !== 200 || !/^#EXTM3U/.test(v.text.replace(/^\s+/, ''))) { out.why = 'variant ' + v.status; return null; }
      return { url: vu, text: v.text };
    });
  }).then(function (pl) {
    if (!pl) return out;
    var lines = pl.text.split(/\r?\n/), seg = null, key = null;
    for (var i = 0; i < lines.length; i++) {
      var l = lines[i].replace(/^\s+|\s+$/g, '');
      if (!l) continue;
      if (l.indexOf('#EXT-X-KEY') === 0 && /METHOD=AES-128/.test(l)) { var ku = /URI="([^"]+)"/.exec(l); if (ku) key = abs(pl.url, ku[1]); }
      else if (l.charAt(0) !== '#') { seg = abs(pl.url, l); break; }
    }
    if (!seg) { out.why = 'no segments'; return out; }
    var keyP = key ? http(key, { headers: H }, STEP_TIMEOUT, 'key').then(function (r) { return r.status === 200 ? r.arrayBuffer().then(function (ab) { return ab.byteLength === 16; }) : false; }, function () { return false; }) : Promise.resolve(true);
    return Promise.all([keyP, head(seg, H, 2048)]).then(function (a) {
      if (!a[0]) { out.why = 'key rejected'; return out; }
      var s = a[1];
      if (s.status !== 200 && s.status !== 206) { out.why = 'segment ' + s.status; return out; }
      if (key) { out.ok = s.len > 0 && s.kind !== 'html'; if (!out.ok) out.why = 'segment ' + s.kind; return out; }   // encrypted: bytes cannot be judged
      out.ok = /^(ts|fmp4|aac)$/.test(s.kind);
      if (!out.ok) out.why = 'segment is ' + s.kind;
      return out;
    });
  }).then(null, function (e) { out.why = String(e && e.message || e); return out; });
}

function probeFile(url) {
  return head(url, playHeaders(), 4096).then(function (r) {
    return { ok: (r.status === 206 || r.status === 200) && (r.kind === 'mkv' || r.kind === 'fmp4'), w: 0, h: 0, hevc: false, why: r.kind, fmt: r.kind === 'mkv' ? 'MKV' : 'MP4' };
  }, function (e) { return { ok: false, w: 0, h: 0, hevc: false, why: String(e && e.message || e) }; });
}

// ---------------------------------------------------------------------------------------------------------------------------
// building the list
// ---------------------------------------------------------------------------------------------------------------------------
function tier(w, h) {   // by width, because scope films have a low height (1920x802 is 1080p)
  if (w >= 3000 || h >= 1800) return 2160;
  if (w >= 1800 || h >= 1000) return 1080;
  if (w >= 1200 || h >= 650) return 720;
  if (w || h) return 480;
  return 0;
}

function cleanLabel(l) {
  return String(l || '').replace(/^(?:\uD83C[\uDDE6-\uDDFF]){1,2}\s*/, '').replace(/^\s+|\s+$/g, '');
}

function buildList(cands, subs) {
  var items = [];
  for (var i = 0; i < cands.length; i++) {
    var c = cands[i];
    if (!c.res || !c.res.ok) continue;
    var q = c.res.w || c.res.h ? tier(c.res.w, c.res.h) : (c.src.maxQuality || 0);
    if (!q && c.src.quality) q = c.src.quality.vertical_equivalent || c.src.quality.height || 0;
    var hevc = c.res.hevc || c.src.videoCodec === 'hevc';
    var main = c.src.id === 'magnum';
    var langs = (c.src.languages || ['en']).join('/').toUpperCase();
    var label = main ? 'Main' : cleanLabel(c.src.label) || c.src.id;
    if (c.suffix) label += c.suffix;
    var qs = q ? q + 'p' : 'Auto';
    var isFile = c.src.type === 'file';
    items.push({
      score: (main && !c.suffix ? 100000 : 0) + (isFile ? -20000 : 0) + (hevc ? -5000 : 0) + q + (main ? 0 : 0) - i * 0.01,
      stream: {
        name: 'Koddo ' + label,
        title: label + ' | ' + qs + (hevc ? ' HEVC' : '') + (isFile ? ' ' + (c.res.fmt || 'file') + ' (slow to seek)' : ' HLS') + ' | ' + langs,
        url: c.url,
        quality: qs,
        headers: playHeaders(),
        subtitles: subs || []
      }
    });
  }
  items.sort(function (a, b) { return b.score - a.score; });
  var streams = items.map(function (x) { return x.stream; });
  if (streams.length) {
    var best = {};
    for (var p in streams[0]) best[p] = streams[0][p];
    best.name = 'Koddo Auto (Best)';
    best.title = 'Auto (Best): ' + streams[0].title;
    streams.unshift(best);
  }
  return streams;
}

// ---------------------------------------------------------------------------------------------------------------------------
// subtitles: the proxy wants Referer/Origin, which a player cannot add to a subtitle track, so inline them
// ---------------------------------------------------------------------------------------------------------------------------
function fetchSubs(koddoId, mediaType, season, episode) {
  var q = 'title=' + encodeURIComponent(koddoId) + '&sv=3';
  if (mediaType === 'tv') q += '&season=' + season + '&episode=' + episode;
  return http(SUB_HOST + '/subtitles/catalog?' + q, { headers: playHeaders() }, STEP_TIMEOUT, 'subtitle catalog').then(function (r) {
    return r.ok ? r.json() : null;
  }).then(function (j) {
    var list = (j && j.subtitles) || [], en = [];
    for (var i = 0; i < list.length && en.length < 2; i++) {
      if (String(list[i].lang || '').toLowerCase() === 'en' && list[i].t) en.push(list[i]);
    }
    return Promise.all(en.map(function (s, n) {
      return httpText(SUB_HOST + '/subtitles/proxy?t=' + s.t + (s.v ? '&v=' + s.v : ''), { headers: playHeaders() }, STEP_TIMEOUT, 'subtitle').then(function (r) {
        if (r.status !== 200 || r.text.indexOf('WEBVTT') !== 0) return null;
        return { url: 'data:text/vtt;charset=utf-8,' + encodeURIComponent(r.text), lang: 'en', label: n ? 'English ' + (n + 1) : 'English' };
      }, function () { return null; });
    }));
  }).then(function (arr) { return arr.filter(function (x) { return !!x; }); }, function (e) { log('subtitles failed:', String(e && e.message || e)); return []; });
}

// ---------------------------------------------------------------------------------------------------------------------------
function run(tmdbId, mediaType, season, episode, auth) {
  var tvKey = mediaType === 'tv' ? season + 'x' + episode : '';
  var key = tmdbId + '|' + mediaType + '|' + tvKey + '|' + auth.sid.slice(-12);
  var hit = cache[key];
  if (hit && Date.now() - hit.at < CACHE_MS) return Promise.resolve(hit.streams);
  var T0 = Date.now();
  return findTitle(tmdbId, mediaType).then(function (kid) {
    if (!kid) return [];
    log('title lookup', Date.now() - T0, 'ms');
    var token = mediaType === 'tv' ? kid + '.' + season + '.' + episode : kid;
    var subsP = fetchSubs(kid, mediaType, season, episode);
    return getGrant(token, auth).then(function (g) {
      log('gate', Date.now() - T0, 'ms');
      return getSourcesAny(g);
    }).then(function (sources) {
      log('sources', sources.length, 'at', Date.now() - T0, 'ms');
      if (!sources.length) { log('no sources for', token); return []; }
      var cands = [];
      sources.forEach(function (s) {
        if (!s || !s.url) return;
        cands.push({ src: s, url: s.url, suffix: '' });
        if (s.uhd && s.uhd.path) cands.push({ src: { id: s.id, label: s.label, type: 'hls', languages: s.languages, maxQuality: 2160 }, url: abs(s.url, s.uhd.path), suffix: ' 4K' });
      });
      return Promise.all(cands.map(function (c) {
        return (c.src.type === 'file' ? probeFile(c.url) : probeHls(c.url)).then(function (r) { c.res = r; if (!r.ok) log('skip', c.src.id + (c.suffix || ''), r.why); return c; });
      })).then(function (done) {
        return subsP.then(function (subs) {
          var streams = buildList(done, subs);
          if (streams.length) cache[key] = { at: Date.now(), streams: streams };
          log(token, '->', Math.max(0, streams.length - 1), 'server(s) of', cands.length, 'in', Date.now() - T0, 'ms');
          return streams;
        });
      });
    });
  });
}

function getStreams(tmdbId, mediaType, season, episode) {
  try {
    tmdbId = String(tmdbId == null ? '' : tmdbId);
    if (!/^\d+$/.test(tmdbId) || (mediaType !== 'movie' && mediaType !== 'tv')) return Promise.resolve([]);
    season = parseInt(season, 10) || 1;
    episode = parseInt(episode, 10) || 1;
    var st = settings();
    if (!st.sid && !st.tokenUrl) {
      log('no sid cookie and no token server in the plugin settings; open the gear (see README)');
      return Promise.resolve([]);
    }
    var attempt = function (force) {
      return getAuth(st, force).then(function (auth) {
        if (!auth) { log('no usable session'); return []; }
        return run(tmdbId, mediaType, season, episode, auth).then(null, function (e) {
          if (e && e.gate && auth.fromServer && !force) { log('session rejected; asking the token server for a new one'); return attempt(true); }
          throw e;
        });
      });
    };
    return attempt(false).then(null, function (e) {
      log('error:', e && e.message ? e.message : e, e && e.gate ? '(sid expired, or User-Agent / sec-ch-ua differ from the browser that earned it)' : '');
      return [];
    });
  } catch (e) {
    log('error:', e && e.message ? e.message : e);
    return Promise.resolve([]);
  }
}

function onSettings() {
  return [
    { type: 'info', label: 'Koddo runs an invisible Cloudflare Turnstile check that only a real browser can pass. Easiest: run a yosu-box on a computer with Chrome and put its /koddo/session address in the first field; it mints and renews the session by itself. Manual: open any title on https://koddo.to in a browser, let it start playing, then copy the cookie named sid (DevTools > Application > Cookies, it is httpOnly so document.cookie will not show it) into the sid field, plus the exact User-Agent (copy(navigator.userAgent)) and, if your browser sends one, the sec-ch-ua request header value. The session lasts 24 hours.' },
    { type: 'text', key: 'token_url', label: 'Token server (yosu-box)', placeholder: 'http://192.168.1.10:7861/koddo/session', description: 'Address of the yosu-box /koddo/session endpoint. The sid cookie, User-Agent and sec-ch-ua are fetched automatically and renewed before they expire. Leave the fields below empty when you use it; a pasted sid wins.' },
    { type: 'text', key: 'sid', label: 'sid cookie', placeholder: 'paste the value of the sid cookie', description: 'Cookie sid of koddo.to. Expires after 24 hours.' },
    { type: 'text', key: 'user_agent', label: 'User-Agent', placeholder: 'Mozilla/5.0 ...', description: 'Exact User-Agent of the browser that earned the sid, unchanged.' },
    { type: 'text', key: 'sec_ch_ua', label: 'sec-ch-ua (optional)', placeholder: '"Chromium";v="155", "Not(A:Brand";v="24"', description: 'Exact value of the sec-ch-ua request header of that browser. Leave empty when the browser sent none (the yosu-box minter sends none).' }
  ];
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
