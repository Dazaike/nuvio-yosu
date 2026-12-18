/**
 * Vidlink (vidlink.pro /api/b) - MovieBox "mwVault" source.
 *
 * The API answers per X-Playback-Environment (the site's player sends one derived from the browser):
 *   default   -> progressive MP4 qualities, but for many movies the `url` is a fzmovies/ailok web PAGE;
 *   "webkit"  -> a DASH manifest (index_web.mpd) plus a Cookie header that signs the whole folder.
 * Only URLs that are really media are returned: page links are dropped and the "webkit" answer is used instead.
 * hakunaymatata MP4s reject browser User-Agents (428) and any Referer (429), so media headers carry a
 * non-browser User-Agent; the Cookie of the DASH answer goes into the stream headers (ExoPlayer sends them on segments too).
 */
"use strict";

var TMDB_API_KEY = "68e094699525b18a70bab2f86b1fa706";
var ENC_DEC_API = "https://enc-dec.app/api";
var VIDLINK_API = "https://vidlink.pro/api/b";
var BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36";
var API_HEADERS = {
  "User-Agent": BROWSER_UA,
  "Accept": "application/json,*/*",
  "Referer": "https://vidlink.pro/",
  "Origin": "https://vidlink.pro"
};
var MEDIA_UA = "okhttp/4.12.0";
var MEDIA_URL = /\.(mp4|m4v|mkv|webm|m3u8|mpd)$/i;

function isMediaUrl(url) {
  if (typeof url !== "string" || !/^https?:\/\//i.test(url)) return false;
  return MEDIA_URL.test(url.split("#")[0].split("?")[0]);
}

// non-browser UA + whatever the source asks for (Cookie / Referer / Origin of the CDN)
function mediaHeaders(extra) {
  var headers = { "User-Agent": MEDIA_UA };
  for (var h in (extra || {})) if (typeof extra[h] === "string" && extra[h]) headers[h] = extra[h];
  return headers;
}

function getJson(url, headers) {
  return fetch(url, { headers: headers }).then(function (res) {
    if (!res.ok) throw new Error("HTTP " + res.status);
    return res.text();
  }).then(function (text) {
    return JSON.parse(text);
  });
}

function qualityOf(value) {
  var h = parseInt(String(value).replace(/\D+/g, ""), 10);
  if (!h) return "Auto";
  if (h >= 2160) return "4K";
  if (h >= 1440) return "1440p";
  if (h >= 1080) return "1080p";
  if (h >= 720) return "720p";
  if (h >= 480) return "480p";
  if (h >= 360) return "360p";
  return "240p";
}
var QUALITY_ORDER = { "4K": 5, "1440p": 4, "1080p": 3, "720p": 2, "480p": 1, "360p": 0, "240p": -1, "Auto": -2 };

function sizeText(bytes) {
  var n = parseFloat(bytes);
  if (!isFinite(n) || n <= 0) return "Unknown";
  return n >= 1073741824 ? (n / 1073741824).toFixed(2) + " GB" : Math.round(n / 1048576) + " MB";
}

function mediaTitle(info) {
  if (info.mediaType === "tv" && info.season && info.episode) {
    return info.title + " S" + (info.season < 10 ? "0" : "") + info.season + "E" + (info.episode < 10 ? "0" : "") + info.episode;
  }
  return info.year ? info.title + " (" + info.year + ")" : info.title;
}

function getTitle(tmdbId, mediaType) {
  var url = "https://api.themoviedb.org/3/" + (mediaType === "tv" ? "tv" : "movie") + "/" + tmdbId + "?api_key=" + TMDB_API_KEY;
  return getJson(url, { "User-Agent": BROWSER_UA }).then(function (d) {
    var date = mediaType === "tv" ? d.first_air_date : d.release_date;
    return { title: (mediaType === "tv" ? d.name : d.title) || "Vidlink", year: date ? date.substring(0, 4) : null };
  }).catch(function () {
    return { title: "Vidlink", year: null };
  });
}

function encryptId(tmdbId) {
  return getJson(ENC_DEC_API + "/enc-vidlink?text=" + tmdbId, { "User-Agent": BROWSER_UA }).then(function (d) {
    if (!d || !d.result) throw new Error("bad enc-dec response");
    return d.result;
  });
}

function fetchVidlink(path, env) {
  var headers = {};
  for (var k in API_HEADERS) headers[k] = API_HEADERS[k];
  if (env) headers["X-Playback-Environment"] = env;
  return getJson(VIDLINK_API + path, headers);
}

function subtitlesOf(stream) {
  var out = [];
  (Array.isArray(stream.captions) ? stream.captions : []).forEach(function (c) {
    if (c && c.url) out.push({ url: c.url, language: c.language || "Unknown", name: c.language || "Unknown" });
  });
  return out;
}

// HLS master -> one stream per variant (sources that still answer with m3u8)
function expandHls(url, headers, base, size, fallback) {
  return fetch(url, { headers: headers }).then(function (res) {
    if (!res.ok) throw new Error("HTTP " + res.status);
    return res.text();
  }).then(function (text) {
    var lines = text.split("\n").map(function (l) { return l.trim(); }).filter(Boolean);
    var out = [], pending = null;
    lines.forEach(function (line) {
      if (line.indexOf("#EXT-X-STREAM-INF:") === 0) {
        var m = /RESOLUTION=\d+x(\d+)/.exec(line);
        pending = m ? m[1] : "";
      } else if (pending !== null && line.charAt(0) !== "#") {
        var variant = /^https?:/i.test(line) ? line : new URL(line, url).toString();
        var q = pending ? qualityOf(pending) : fallback;
        out.push(makeStream(base, variant, q, headers, size));
        pending = null;
      }
    });
    return out.length ? out : [makeStream(base, url, fallback, headers, size)];
  }).catch(function () {
    return [makeStream(base, url, fallback, headers, size)];
  });
}

function makeStream(base, url, quality, headers, size) {
  return {
    name: "Vidlink - " + quality,
    title: base.title,
    url: url,
    quality: quality,
    size: size,
    headers: headers,
    provider: "vidlink",
    subtitles: base.subtitles
  };
}

// -> Promise<stream[]>; only media URLs survive
function streamsFromResponse(data, info) {
  var stream = data && data.stream;
  if (!stream) return Promise.resolve([]);
  var base = { title: mediaTitle(info), subtitles: subtitlesOf(stream) };
  var out = [];
  var qualities = stream.qualities || {};
  Object.keys(qualities).forEach(function (key) {
    var q = qualities[key];
    if (!q || !isMediaUrl(q.url)) return;
    out.push(makeStream(base, q.url, qualityOf(key), mediaHeaders(q.headers), sizeText(q.size)));
  });
  if (isMediaUrl(stream.playlist)) {
    var meta = stream.playbackMetadata || {};
    var headers = mediaHeaders(stream.playlistHeaders);
    // the delivered height is in the URL (.../480p/..., ..._480_h265, ...-1080-998); else the lowest advertised one
    var hint = /\/(\d{3,4})p\/|_(\d{3,4})_h26\d|-(\d{3,4})-\d+\//i.exec(stream.playlist);
    var res = hint ? (hint[1] || hint[2] || hint[3]) : Math.min.apply(null, (meta.resolutions || []).map(function (r) { return parseInt(r, 10) || 99999; }));
    var quality = res && res < 99999 ? qualityOf(res) : "Auto";
    if (stream.type === "hls" || /\.m3u8$/i.test(stream.playlist.split("?")[0])) {
      return expandHls(stream.playlist, headers, base, sizeText(meta.size), quality).then(function (hls) { return out.concat(hls); });
    }
    var s = makeStream(base, stream.playlist, quality, headers, sizeText(meta.size));
    s.name = "Vidlink DASH - " + quality;
    out.push(s);
  }
  return Promise.resolve(out);
}

function getStreams(tmdbId, mediaType, seasonNum, episodeNum) {
  mediaType = mediaType || "movie";
  var isTv = mediaType === "tv" && seasonNum && episodeNum;
  return Promise.all([getTitle(tmdbId, mediaType), encryptId(tmdbId)]).then(function (r) {
    var info = { title: r[0].title, year: r[0].year, mediaType: mediaType, season: seasonNum, episode: episodeNum };
    var path = isTv ? "/tv/" + r[1] + "/" + seasonNum + "/" + episodeNum : "/movie/" + r[1];
    // default answer first (progressive MP4); when it only has page links, the "webkit" answer carries DASH
    return fetchVidlink(path, null).then(function (d) {
      return streamsFromResponse(d, info);
    }).catch(function () {
      return [];
    }).then(function (streams) {
      if (streams.length) return streams;
      return fetchVidlink(path, "webkit").then(function (d) {
        return streamsFromResponse(d, info);
      });
    });
  }).then(function (streams) {
    streams.sort(function (a, b) { return QUALITY_ORDER[b.quality] - QUALITY_ORDER[a.quality]; });
    return streams;
  }).catch(function (error) {
    console.error("[Vidlink] " + (error && error.message));
    return [];
  });
}

module.exports = { getStreams };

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
