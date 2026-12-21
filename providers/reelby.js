// Reelby (reelby.st) provider for Nuvio. Runs in QuickJS: only fetch, URL, atob/btoa, AbortController (setTimeout when present).
//
// reelby.st is addressed by TMDB id. Its playback API sits behind a Cloudflare Turnstile gate: once a browser passes the widget the
// site sets the HttpOnly cookie __Host-vesper-entry (about 6 h, bound to the User-Agent of that browser). A plugin cannot solve
// Turnstile, so the user pastes the cookie value and the User-Agent in the plugin settings, or points the plugin at a yosu-box
// /reelby/entry address that hands them out (see README).
//
//   GET /api/titles/{movie|tv}/{id}                       -> { isAnime, animeMetadata: { continuous } }   (no cookie needed)
//   GET /api/playback?type=&id=&season=&episode=&provider=<server>&audio=sub&manifest=1[&anime=1]   (cookie + UA)
//         200 -> HLS master whose variants / renditions point at prox.hls-m3u8.lol (open, no headers needed)
//         307 -> Location is a direct MKV / MP4 on prox.hls-m3u8.lol
//   GET https://sub.vdrk.site/v1/movie/{id} | /v1/tv/{id}/{s}/{e} -> [{ label, file }] WebVTT files (the site's own subtitle source)
//
// Some servers answer with a decoy: a valid-looking playlist whose segments are 72-byte WebP images. Every server is therefore
// checked down to the first media segment before it is offered.

var BASE = 'https://reelby.st';
var SUBS = 'https://sub.vdrk.site';
var COOKIE_NAME = '__Host-vesper-entry';
var TAG = '[Reelby]';
var CACHE_MS = 5 * 60 * 1000;
var SERVER_TIMEOUT = 10000;
var cache = {};

// Order = preference when two servers offer the same quality. Dropped after testing: mira (decoy segments), lumen / aeris
// (502 or 15-25 s), selene / selene-multi / selene-extra (17-40 s or the same files as the others), yuki / lyra / astra / nova /
// vidqueen (503 "temporarily unavailable").
var SERVERS = ['orion', 'relax', 'elara', 'light', 'cedar', 'cedar-s2', 'vanta', 'sable'];
var ANIME_SERVERS = ['hoshi', 'sora', 'cedar-s2', 'kumo', 'akari', 'orion'];
var LABELS = { orion: 'Orion', relax: 'Relax', elara: 'Elara', light: 'Light', cedar: 'Cedar', 'cedar-s2': 'Cedar 2', vanta: 'Vanta',
  sable: 'Sable', hoshi: 'Hoshi', sora: 'Sora', kumo: 'Kumo', akari: 'Akari' };

function log() {
  try { console.log.apply(console, [TAG].concat([].slice.call(arguments))); } catch (e) {}
}

function trim(s) { return String(s == null ? '' : s).replace(/^\s+|\s+$/g, ''); }

function settings() {
  var s = (typeof SCRAPER_SETTINGS !== 'undefined' && SCRAPER_SETTINGS) || {};
  var cookie = trim(s.cookie).replace(/^__Host-vesper-entry=/, '').replace(/;$/, '');
  return { cookie: cookie, ua: trim(s.user_agent), tokenUrl: String(s.token_url || '').replace(/\s+/g, '') };
}

// Races a promise against a timer (when the runtime has one) and aborts the request on timeout.
function timed(ctl, req, ms) {
  if (typeof setTimeout !== 'function') return req;
  var timer;
  var guard = new Promise(function (_, reject) {
    timer = setTimeout(function () { if (ctl) { try { ctl.abort(); } catch (e) {} } reject(new Error('timeout')); }, ms);
  });
  return Promise.race([req, guard]).then(function (v) { clearTimeout(timer); return v; }, function (e) { clearTimeout(timer); throw e; });
}

function http(url, opts, ms) {
  var ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  opts = opts || {};
  if (ctl) opts.signal = ctl.signal;
  return timed(ctl, fetch(url, opts), ms || 8000);
}

// Token server (a yosu-box /reelby/entry endpoint): { entry, ua, exp } with exp in unix seconds. Reused until 10 min before expiry.
// 503 { error: 'needs-human', hint } means the box is waiting for someone to tick the Turnstile checkbox: no token, no retry here
// (a 60 s pause keeps repeated list refreshes from hammering the box).
var tokCache = null, tokWait = { url: '', until: 0 };
function getServerToken(url, force) {
  if (force) tokCache = null;
  if (tokCache && tokCache.url === url && tokCache.exp * 1000 - Date.now() > 10 * 60 * 1000) return Promise.resolve(tokCache);
  if (tokWait.url === url && Date.now() < tokWait.until) return Promise.resolve(null);
  return http(url, { headers: { Accept: 'application/json' } }, 70000).then(function (r) {
    if (r.status === 503) {
      return r.json().then(function (j) {
        tokWait = { url: url, until: Date.now() + 60000 };
        log('token server: ' + ((j && j.error) || '503') + (j && j.hint ? ' - ' + j.hint : ''));
        return null;
      });
    }
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json().then(function (j) {
      if (!j || typeof j.entry !== 'string' || typeof j.ua !== 'string' || typeof j.exp !== 'number') throw new Error('bad reply');
      tokCache = { url: url, cookie: j.entry, ua: j.ua, exp: j.exp };
      return tokCache;
    });
  }).then(null, function (e) { log('token server failed:', String(e && e.message || e)); return null; });
}

// Pasted settings win; else the token server; else null.
function getAuth(st, force) {
  if (st.cookie && st.ua) return Promise.resolve({ cookie: st.cookie, ua: st.ua, fromServer: false });
  if (!st.tokenUrl) return Promise.resolve(null);
  return getServerToken(st.tokenUrl, force).then(function (t) { return t ? { cookie: t.cookie, ua: t.ua, fromServer: true } : null; });
}

function qLabelOf(w, h) {
  if (w >= 3000 || h >= 2000) return 2160;
  if (w >= 1800 || h >= 1000) return 1080;
  if (w >= 1200 || h >= 700) return 720;
  if (w >= 800 || h >= 450) return 480;
  return h || 360;
}

function resolve(base, rel) {
  try { return new URL(rel, base).href; } catch (e) { return rel; }
}

// Master playlist -> { variants: [{ url, q, hevc }], media: bool }. A plain media playlist yields no variants.
function parseMaster(text, base) {
  var lines = text.split(/\r?\n/), out = [], allHevc = true;
  for (var i = 0; i < lines.length; i++) {
    if (lines[i].indexOf('#EXT-X-STREAM-INF') !== 0) continue;
    var u = '';
    for (var j = i + 1; j < lines.length; j++) { if (lines[j] && lines[j].charAt(0) !== '#') { u = trim(lines[j]); break; } }
    if (!u) continue;
    var res = /RESOLUTION=(\d+)x(\d+)/.exec(lines[i]);
    var codecs = (/CODECS="([^"]*)"/.exec(lines[i]) || [0, ''])[1];
    var hevc = /hvc1|hev1|dvh1|dvhe/.test(codecs) && !/avc1/.test(codecs);
    if (!hevc) allHevc = false;
    var bw = parseInt((/[:,]BANDWIDTH=(\d+)/.exec(lines[i]) || [0, 0])[1], 10) || 0;
    out.push({ url: resolve(base, u), q: res ? qLabelOf(+res[1], +res[2]) : 0, h: res ? +res[2] : 0, bw: bw, hevc: hevc });
  }
  return { variants: out, allHevc: out.length > 0 && allHevc };
}

function bestVariant(vs) {
  var best = null;
  for (var i = 0; i < vs.length; i++) {
    var v = vs[i];
    if (!best || (!v.hevc && best.hevc) || (v.hevc === best.hevc && (v.q > best.q || (v.q === best.q && v.bw > best.bw)))) best = v;
  }
  return best;
}

function bytesOf(buf) { return new Uint8Array(buf); }

// What a downloaded prefix looks like: 'mkv', 'mp4', 'ts', 'fmp4', 'decoy' (WebP / HTML / tiny) or 'unknown'.
function kindOf(b) {
  if (!b || b.length < 8) return 'decoy';
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46) return 'decoy';           // RIFF....WEBP
  if (b[0] === 0x3c) return 'decoy';                                                                 // "<" html
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'mkv';
  var t = String.fromCharCode(b[4], b[5], b[6], b[7]);
  if (t === 'ftyp') return 'mp4';
  if (t === 'styp' || t === 'moof') return 'fmp4';
  if (b[0] === 0x47 && (b.length < 189 || b[188] === 0x47)) return 'ts';
  return 'unknown';
}

function rangeGet(url, n) {
  return http(url, { headers: { Range: 'bytes=0-' + (n - 1) } }, 8000).then(function (r) {
    if (r.status !== 200 && r.status !== 206) throw new Error('HTTP ' + r.status);
    var cr = r.headers.get('content-range');
    return r.arrayBuffer().then(function (buf) {
      var b = bytesOf(buf);
      return { bytes: b.length > n ? b.subarray(0, n) : b, total: cr && /\/(\d+)/.exec(cr) ? parseInt(/\/(\d+)/.exec(cr)[1], 10) : 0 };
    });
  });
}

function fmtSize(n) {
  if (!n) return undefined;
  return n >= 1073741824 ? (n / 1073741824).toFixed(1) + ' GB' : Math.round(n / 1048576) + ' MB';
}

// One server -> { id, url, headers, kind: 'hls'|'file', q, fp, hevc, size } or null.
function fetchServer(id, q, auth) {
  var url = BASE + '/api/playback?' + q + '&provider=' + id + '&audio=sub&manifest=1';
  var hdr = { Cookie: COOKIE_NAME + '=' + auth.cookie, 'User-Agent': auth.ua };
  var job = http(url, { headers: { Cookie: hdr.Cookie, 'User-Agent': hdr['User-Agent'] }, redirect: 'manual' }, 8000).then(function (r) {
    if (r.status === 403) { var e = new Error('403 entry cookie rejected'); e.gate = true; throw e; }
    if (r.status >= 300 && r.status < 400) {
      var loc = r.headers.get('location');
      if (!loc) return null;
      loc = resolve(url, loc);
      return rangeGet(loc, 1024).then(function (p) {
        var k = kindOf(p.bytes);
        if (k !== 'mkv' && k !== 'mp4') { log(id, 'redirect target is', k); return null; }
        return { id: id, url: loc, headers: {}, kind: 'file', ext: k, q: 0, fp: 'f' + p.total, hevc: false, size: p.total };
      });
    }
    if (r.status !== 200) { log(id, 'HTTP', r.status); return null; }
    return r.text().then(function (text) {
      if (!/^\s*#EXTM3U/.test(text)) { log(id, 'not a playlist'); return null; }
      var m = parseMaster(text, url);
      var v = bestVariant(m.variants);
      var vurl = v ? v.url : url, pre = v ? Promise.resolve(null) : Promise.resolve(text);
      var vt = v ? http(v.url, {}, 8000).then(function (x) { if (x.status !== 200) throw new Error('variant HTTP ' + x.status); return x.text(); }) : pre;
      return vt.then(function (vtext) {
        if (!/^\s*#EXTM3U/.test(vtext)) throw new Error('variant is not a playlist');
        var lines = vtext.split(/\r?\n/), segs = 0, first = '';
        for (var i = 0; i < lines.length; i++) {
          if (lines[i] && lines[i].charAt(0) !== '#') { segs++; if (!first) first = trim(lines[i]); }
        }
        if (!first) throw new Error('no segments');
        var encrypted = /#EXT-X-KEY:[^\n]*METHOD=AES-128/.test(vtext);
        return rangeGet(resolve(vurl, first), 1024).then(function (p) {
          var k = kindOf(p.bytes);
          if (k === 'decoy' || (k === 'unknown' && !encrypted)) { log(id, 'segments are a decoy (' + k + ')'); return null; }
          return { id: id, url: url, headers: hdr, kind: 'hls', q: v ? v.q : 0, fp: 'h' + vtext.length + ':' + segs, hevc: !!(m.allHevc), size: 0 };
        });
      });
    });
  });
  return timed(null, job, SERVER_TIMEOUT).then(function (it) {
    log(id, it ? (it.kind === 'hls' ? it.q + 'p hls' : it.ext + ' file') : 'unusable');
    return it;
  }, function (e) {
    if (e && e.gate) throw e;
    log(id, 'failed:', e && e.message ? e.message : e);
    return null;
  });
}

function fetchSubs(tmdbId, mediaType, season, episode) {
  var path = mediaType === 'tv' ? '/v1/tv/' + tmdbId + '/' + season + '/' + episode : '/v1/movie/' + tmdbId;
  return http(SUBS + path, { headers: { Accept: 'application/json' } }, 8000).then(function (r) {
    if (!r.ok) return [];
    return r.json();
  }).then(function (list) {
    var out = [], want = ['english', 'english2', 'english3'];
    list = list || [];
    for (var w = 0; w < want.length && out.length < 2; w++) {
      for (var i = 0; i < list.length; i++) {
        if (String(list[i].label || '').toLowerCase() === want[w] && list[i].file) {
          out.push({ url: list[i].file, lang: 'en', label: out.length ? 'English 2' : 'English' });
          break;
        }
      }
    }
    return out;
  }).then(null, function (e) { log('subtitles failed:', e && e.message ? e.message : e); return []; });
}

// -> { anime, continuous } or null when the site does not know the title.
function titleInfo(tmdbId, mediaType) {
  return http(BASE + '/api/titles/' + mediaType + '/' + tmdbId, { headers: { Accept: 'application/json' } }, 10000).then(function (r) {
    if (r.status === 404 || r.status === 400) return null;
    if (!r.ok) return { anime: false, continuous: false };
    return r.json().then(function (j) {
      if (!j || !j.id) return null;
      return { anime: !!j.isAnime, continuous: !!(j.animeMetadata && j.animeMetadata.continuous) };
    });
  }, function (e) { log('title lookup failed:', e && e.message ? e.message : e); return { anime: false, continuous: false }; });
}

function build(items, subs, anime) {
  var order = anime ? ANIME_SERVERS : SERVERS;
  items.sort(function (a, b) {
    if (a.kind !== b.kind) return a.kind === 'hls' ? -1 : 1;
    if (a.hevc !== b.hevc) return a.hevc ? 1 : -1;
    if (b.q !== a.q) return b.q - a.q;
    return order.indexOf(a.id) - order.indexOf(b.id);
  });
  var streams = [], seen = {};
  for (var i = 0; i < items.length; i++) {
    var it = items[i];
    if (seen[it.fp]) continue;   // several servers hand out the same upstream file
    seen[it.fp] = 1;
    var ql = it.kind === 'hls' ? (it.q ? it.q + 'p' : 'Auto') : 'Auto';
    var label = (LABELS[it.id] || it.id) + (it.kind === 'file' ? ' (' + it.ext.toUpperCase() + ')' : '');
    streams.push({
      name: 'Reelby ' + (LABELS[it.id] || it.id),
      title: label + ' ' + ql + (it.hevc ? ' HEVC' : ''),
      url: it.url,
      quality: ql,
      size: fmtSize(it.size),
      headers: it.headers,
      subtitles: subs
    });
  }
  if (streams.length) {
    var best = {};
    for (var p in streams[0]) best[p] = streams[0][p];
    best.name = 'Reelby Auto (Best)';
    best.title = 'Auto (Best): ' + streams[0].title;
    streams.unshift(best);
  }
  return streams;
}

function getStreams(tmdbId, mediaType, season, episode) {
  try {
    tmdbId = String(tmdbId == null ? '' : tmdbId);
    if (!/^\d+$/.test(tmdbId) || (mediaType !== 'movie' && mediaType !== 'tv')) return Promise.resolve([]);
    var st = settings();
    if (!(st.cookie && st.ua) && !st.tokenUrl) {
      log('no entry cookie / User-Agent and no token server in the plugin settings; open the gear (see README)');
      return Promise.resolve([]);
    }
    var s = parseInt(season, 10), e = parseInt(episode, 10);
    if (!(s >= 0)) s = 1;
    if (!(e >= 1)) e = 1;
    var tvKey = mediaType === 'tv' ? s + 'x' + e : '';

    var attempt = function (force) {
      return getAuth(st, force).then(function (auth) {
        if (!auth) { log('no usable entry cookie'); return []; }
        var key = tmdbId + '|' + mediaType + '|' + tvKey + '|' + auth.cookie.slice(-12);
        var hit = cache[key];
        if (hit && Date.now() - hit.at < CACHE_MS) return hit.streams;
        return titleInfo(tmdbId, mediaType).then(function (info) {
          if (!info) { log(tmdbId, mediaType, 'unknown to the site'); return []; }
          var ss = mediaType === 'tv' ? (info.continuous ? 1 : s) : 1;   // continuous anime (One Piece, Naruto...) is one season with absolute episode numbers
          var q = 'type=' + mediaType + '&id=' + tmdbId + '&season=' + ss + '&episode=' + (mediaType === 'tv' ? e : 1) + (info.anime ? '&anime=1' : '');
          var subsP = fetchSubs(tmdbId, mediaType, ss, mediaType === 'tv' ? e : 1);
          var ids = info.anime ? ANIME_SERVERS : SERVERS;
          return Promise.all(ids.map(function (id) { return fetchServer(id, q, auth); })).then(function (list) {
            var items = [];
            for (var i = 0; i < list.length; i++) if (list[i]) items.push(list[i]);
            return subsP.then(function (subs) {
              var streams = build(items, subs, info.anime);
              if (streams.length) cache[key] = { at: Date.now(), streams: streams };
              log(tmdbId, mediaType, tvKey, '->', streams.length, 'stream(s)');
              return streams;
            });
          });
        }).then(null, function (err) {
          if (err && err.gate && auth.fromServer && !force) { log('entry cookie rejected; asking the token server for a new one'); return attempt(true); }
          throw err;
        });
      });
    };
    return attempt(false).then(null, function (err) {
      log('error:', err && err.message ? err.message : err, err && err.gate ? '(entry cookie expired or User-Agent mismatch: paste a fresh one)' : '');
      return [];
    });
  } catch (err) {
    log('error:', err && err.message ? err.message : err);
    return Promise.resolve([]);
  }
}

function onSettings() {
  return [
    { type: 'info', label: 'Reelby sits behind a Cloudflare Turnstile checkbox that only a person can tick. Easiest: run a yosu-box, install the reelby-cookie-push browser extension (README) in the browser you normally use, put the box address (http://192.168.1.10:7861/reelby/entry) in the third field, and every ~6 hours open reelby.st and tick the box yourself; the extension sends the cookie to the box. Manual: tick the box on https://reelby.st, copy the cookie __Host-vesper-entry (HttpOnly: DevTools > Application > Cookies) into the first field and the browser User-Agent (copy(navigator.userAgent)) into the second. The cookie only works with that User-Agent.' },
    { type: 'text', key: 'cookie', label: 'Entry cookie', placeholder: 'value of __Host-vesper-entry', description: 'Value only, without the name. Expires after about 6 hours.' },
    { type: 'text', key: 'user_agent', label: 'User-Agent', placeholder: 'Mozilla/5.0 ...', description: 'Exact User-Agent of the browser that passed the check, unchanged.' },
    { type: 'text', key: 'token_url', label: 'Token server (yosu-box)', placeholder: 'http://192.168.1.10:7861/reelby/entry', description: 'Optional. Gives the cookie and User-Agent that the extension pushed. If the two fields above are filled they win.' }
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
