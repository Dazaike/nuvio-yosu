// ThugTV (thugtv.cc) local scraper for Nuvio. Plain ES5 promise chains, no Node APIs.
// Chain: api.thugtv.cc (TMDB id in the path, needs an Origin/Referer of the site) -> own servers:
//   Citadel (HLS, 720p, list endpoint), Velvet (knight relay, HEVC fMP4 up to 1080p, multi-audio),
//   Knight (moviebox-edge, 1080p TS), Prime (2160p fMP4 when the title is available).
// Third-party iframe embeds in the site's list (vidlink, vixsrc ...) are skipped on purpose.
var API = 'https://api.thugtv.cc/api';
var KNIGHT = 'https://knight.thugtvrelay.icu';
var SITE = 'https://thugtv.cc';
var HDRS = { Origin: SITE, Referer: SITE + '/', Accept: 'application/json' };
var CACHE_MS = 5 * 60 * 1000;
var FETCH_MS = 12000;
var cache = {};
var clr = typeof clearTimeout !== 'undefined' ? clearTimeout : function () {};

function log() {
  try { console.log.apply(console, ['[ThugTV]'].concat([].slice.call(arguments))); } catch (e) {}
}

function f(url, opts, retried) {
  opts = opts || {};
  var ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  var timer = ctl && typeof setTimeout !== 'undefined' ? setTimeout(function () { try { ctl.abort(); } catch (e) {} }, FETCH_MS) : null;
  var o = { headers: opts.headers || HDRS };
  if (ctl) o.signal = ctl.signal;
  return fetch(url, o).then(function (r) {
    clr(timer);
    if (r.status === 429 && !retried && typeof setTimeout !== 'undefined') {
      // Cloudflare rate limit on the API: honour Retry-After once (capped), then try again.
      var ra = parseInt(r.headers && r.headers.get && r.headers.get('retry-after'), 10);
      var wait = Math.min(isNaN(ra) ? 3 : ra, 5) * 1000 + 300;
      log('429, retrying in ' + wait + ' ms');
      return new Promise(function (res) { setTimeout(res, wait); }).then(function () { return f(url, opts, true); });
    }
    return opts.text ? r.text() : r.json();
  }, function (e) {
    clr(timer);
    throw e;
  });
}

function safe(p, label) {
  return p.then(function (v) { return v; }, function (e) { log(label + ' failed: ' + (e && e.message || e)); return null; });
}

function heightOf(q) {
  var m = /(\d{3,4})\s*p?/i.exec(String(q || ''));
  return m ? parseInt(m[1], 10) : 0;
}

// Highest RESOLUTION in a master playlist (0 when it is a plain variant playlist), -1 when the URL is not a playable m3u8.
function masterHeight(url) {
  return safe(f(url, { headers: { Origin: SITE, Referer: SITE + '/', 'User-Agent': 'Mozilla/5.0' }, text: true }), 'master').then(function (t) {
    if (!t || !/^\s*#EXTM3U/.test(t)) return -1;
    var best = 0, re = /RESOLUTION=\d+x(\d+)/g, m;
    while ((m = re.exec(t))) best = Math.max(best, parseInt(m[1], 10));
    return best;
  });
}

function srtToVtt(s) {
  return 'WEBVTT\n\n' + String(s).replace(/\r/g, '').replace(/(\d\d:\d\d:\d\d),(\d{3})/g, '$1.$2');
}

function en(list) {
  var out = [];
  for (var i = 0; i < (list || []).length && out.length < 2; i++) {
    var s = list[i];
    if (s && s.url && /^en/i.test(s.lang || '') && /\.vtt(\?|$)/i.test(s.url)) out.push({ url: s.url, lang: 'en', label: 'English' });
  }
  return out;
}

// Citadel and any other direct-HLS entry the list endpoint gives us with a real URL.
function listSources(id, type, season, episode) {
  var path = type === 'tv' ? 'tv/' + id + '/' + season + '/' + episode : 'movie/' + id;
  return safe(f(API + '/stream/' + path), 'list').then(function (j) {
    var out = [];
    var src = (j && j.sources) || [];
    for (var i = 0; i < src.length; i++) {
      var s = src[i];
      if (!s || s.type !== 'hls' || !s.url || /workers\.dev/.test(s.url)) continue;
      var best = heightOf(s.quality), qv = s.qualityVariants || [], url = s.url;
      for (var k = 0; k < qv.length; k++) {
        var h = heightOf(qv[k].label);
        if (h > best && qv[k].url) { best = h; url = qv[k].url; }
      }
      out.push({ name: s.name || 'Citadel', url: url, height: best, codec: 'h264', subs: en(s.subtitles), prio: 2 });
    }
    return out;
  });
}

function velvet(id, type, season, episode) {
  var path = type === 'tv' ? 'tv/' + id + '/' + season + '/' + episode : 'movie/' + id;
  return safe(f(KNIGHT + '/vc/src/' + path), 'velvet').then(function (j) {
    var s = j && j.source;
    if (!s || !s.url) return [];
    return masterHeight(s.url).then(function (h) {
      if (h < 0) { log('velvet: playlist not playable'); return []; }
      return [{ name: 'Velvet', url: s.url, height: h || s.startHeight || 720, codec: s.codec || 'hevc', subs: [], prio: 3, note: 'HEVC, multi-audio' }];
    });
  });
}

function direct(provider, id, type, season, episode) {
  var path = type === 'tv' ? 'tv/' + id + '/' + season + '/' + episode : 'movie/' + id;
  return safe(f(API + '/stream/direct/' + provider + '/' + path), provider).then(function (j) {
    var s = j && j.status === 'ready' && j.source;
    if (!s || !s.url) { if (j && j.error) log(provider + ': ' + j.error); return []; }
    var subs = en(s.subtitles);
    var need = subs.length === 0 && s.subtitles;
    var enSrt = null;
    if (need) {
      for (var i = 0; i < s.subtitles.length; i++) if (/^en/i.test(s.subtitles[i].lang || '') && s.subtitles[i].url) { enSrt = s.subtitles[i].url; break; }
    }
    var subP = enSrt ? safe(f(enSrt, { headers: { 'User-Agent': 'Mozilla/5.0' }, text: true }), provider + ' subtitle') : Promise.resolve(null);
    var hP = masterHeight(s.url);
    return Promise.all([subP, hP]).then(function (r) {
      if (r[1] < 0) { log(provider + ': playlist not playable'); return []; }
      if (r[0] && r[0].length < 600000) {
        subs.push({ url: 'data:text/vtt;charset=utf-8,' + encodeURIComponent(/^WEBVTT/.test(r[0]) ? r[0] : srtToVtt(r[0])), lang: 'en', label: 'English' });
      }
      var name = provider === 'prime' ? 'Prime' : 'Knight';
      return [{ name: name, url: s.url, height: r[1] || 1080, codec: 'h264', subs: subs, prio: provider === 'prime' ? 1 : 0 }];
    });
  });
}

function build(items) {
  items.sort(function (a, b) { return (b.height - a.height) || (a.prio - b.prio); });
  var seen = {}, uniq = [];
  items.forEach(function (it) { if (!seen[it.url]) { seen[it.url] = 1; uniq.push(it); } });
  var streams = uniq.map(function (it) {
    var q = it.height ? it.height + 'p' : 'Auto';
    return {
      name: 'ThugTV ' + it.name,
      title: it.name + ' ' + q + (it.note ? ' (' + it.note + ')' : ''),
      url: it.url,
      quality: q,
      headers: {},
      subtitles: it.subs || []
    };
  });
  if (streams.length) {
    var top = streams[0];
    streams.unshift({ name: 'ThugTV Auto (Best)', title: top.title, url: top.url, quality: top.quality, headers: {}, subtitles: top.subtitles });
  }
  return streams;
}

function getStreams(tmdbId, mediaType, season, episode) {
  try {
    var id = String(tmdbId || '');
    var type = mediaType === 'tv' ? 'tv' : 'movie';
    if (!/^\d{1,9}$/.test(id)) return Promise.resolve([]);
    var s = type === 'tv' ? (isNaN(parseInt(season, 10)) ? 1 : parseInt(season, 10)) : 0;
    var e = type === 'tv' ? (isNaN(parseInt(episode, 10)) ? 1 : parseInt(episode, 10)) : 0;
    var key = type + ':' + id + ':' + s + ':' + e;
    var hit = cache[key];
    if (hit && Date.now() - hit.t < CACHE_MS) return Promise.resolve(hit.v);
    var t0 = Date.now();
    return Promise.all([
      listSources(id, type, s, e),
      velvet(id, type, s, e),
      direct('moviebox-edge', id, type, s, e),
      direct('prime', id, type, s, e)
    ]).then(function (r) {
      var out = build([].concat(r[0], r[1], r[2], r[3]));
      log(type + ' ' + id + (type === 'tv' ? ' S' + s + 'E' + e : '') + ': ' + out.length + ' streams in ' + (Date.now() - t0) + ' ms');
      if (out.length) cache[key] = { t: Date.now(), v: out };
      return out;
    }).then(null, function (err) {
      log('error ' + (err && err.message || err));
      return [];
    });
  } catch (err) {
    log('error ' + (err && err.message || err));
    return Promise.resolve([]);
  }
}

function onSettings() {
  return [
    { type: 'header', label: 'ThugTV' },
    { type: 'info', label: 'No cookie or account needed. Servers: Citadel, Velvet, Knight, Prime (each appears only when it has the title).' }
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
