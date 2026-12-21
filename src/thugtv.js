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
