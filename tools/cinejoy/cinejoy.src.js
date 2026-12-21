// Nuvio local scraper for cinejoy.pk.
// cinejoy.pk is a SvelteKit catalogue; its player talks to one sealed API (https://api2.wing.st/g). Every request is an
// encrypted blob made by the site's own crush.wasm (ECDH + AEAD, Rust); the response is AES-256-GCM. Nuvio's QuickJS has no
// WebAssembly, so crush.wasm is translated to plain JS (binaryen wasm2js) and embedded below; see tools/cinejoy/build.js.
// This file is the TEMPLATE. `node tools/cinejoy/build.js` writes src/cinejoy.js (this file with the converted wasm inlined).
var LOG = '[Cinejoy]';
var API = 'https://api2.wing.st';
var SITE_ORIGIN = 'https://cinejoy.pk';
var CACHE_MS = 5 * 60 * 1000;
var STREAM_HEADERS = { Origin: SITE_ORIGIN, Referer: SITE_ORIGIN + '/' };
// Servers the API lists (GET /servers): Light, Lisbon, Nebula, Sirius, Polaris. Tested Dec 2026:
//   Light   HLS fMP4 up to 2160p, needs Origin
//   Nebula  HLS fMP4 1080p (its subtitle host needs Origin and answers after ~15 s, so Nebula subtitles are not fetched)
//   Polaris HLS, segments are PNG-wrapped MPEG-TS (extra, opt-in)
//   Lisbon  mostly 404, sometimes a 60 s hang, its one playlist had dead variants (left out)
//   Sirius  500 for every title (left out)
var SERVERS = [
  { id: 'Light', tier: 'core', note: 'HLS fMP4, up to 2160p', hdr: true },
  { id: 'Nebula', tier: 'core', note: 'HLS fMP4, 1080p', hdr: true, noSubs: true },
  { id: 'Polaris', tier: 'extra', note: 'HLS, PNG-wrapped TS segments (may not play on every player)', hdr: false, probe: true }
];

function log() {
  try { console.log.apply(console, [LOG].concat(Array.prototype.slice.call(arguments))); } catch (e) { /* ignore */ }
}

/*__CRUSH__*/

var crush = null;
function getCrush() { if (!crush) crush = crushLoad(); return crush; }

// ---- byte helpers (no TextEncoder / Buffer in QuickJS) ----
function utf8Encode(str) {
  var out = [], i, c, d;
  for (i = 0; i < str.length; i++) {
    c = str.charCodeAt(i);
    if (c >= 0xd800 && c < 0xdc00 && i + 1 < str.length) {
      d = str.charCodeAt(i + 1);
      if (d >= 0xdc00 && d < 0xe000) { c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00); i++; }
    }
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  return new Uint8Array(out);
}

function utf8Decode(bytes) {
  var s = '', i = 0, n = bytes.length, c, c2, c3, c4, cp;
  while (i < n) {
    c = bytes[i++];
    if (c < 0x80) s += String.fromCharCode(c);
    else if (c >= 0xc0 && c < 0xe0) { c2 = bytes[i++] & 63; s += String.fromCharCode(((c & 31) << 6) | c2); }
    else if (c >= 0xe0 && c < 0xf0) { c2 = bytes[i++] & 63; c3 = bytes[i++] & 63; s += String.fromCharCode(((c & 15) << 12) | (c2 << 6) | c3); }
    else {
      c2 = bytes[i++] & 63; c3 = bytes[i++] & 63; c4 = bytes[i++] & 63;
      cp = (((c & 7) << 18) | (c2 << 12) | (c3 << 6) | c4) - 0x10000;
      s += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 1023));
    }
  }
  return s;
}

function randomBytes(n) {
  var b = new Uint8Array(n), i;
  for (i = 0; i < n; i++) b[i] = Math.floor(Math.random() * 256);
  return b;
}

// ---- AES-256 (encrypt direction only) for GCM's CTR keystream ----
var SBOX = null;
function aesInitSbox() {
  var sbox = new Uint8Array(256), p = 1, q = 1, x;
  do {
    p = p ^ ((p << 1) & 255) ^ (p & 0x80 ? 0x1b : 0);
    q ^= q << 1; q ^= q << 2; q ^= q << 4; q &= 255; if (q & 0x80) q ^= 0x09;
    x = q ^ ((q << 1) | (q >> 7)) ^ ((q << 2) | (q >> 6)) ^ ((q << 3) | (q >> 5)) ^ ((q << 4) | (q >> 4));
    sbox[p] = (x ^ 0x63) & 255;
  } while (p !== 1);
  sbox[0] = 0x63;
  SBOX = sbox;
}

function aesExpandKey(key) {
  if (!SBOX) aesInitSbox();
  var nk = key.length / 4, rounds = nk + 6, total = 16 * (rounds + 1), w = new Uint8Array(total), i, t0, t1, t2, t3, tmp, rcon = 1;
  for (i = 0; i < key.length; i++) w[i] = key[i];
  for (i = key.length; i < total; i += 4) {
    t0 = w[i - 4]; t1 = w[i - 3]; t2 = w[i - 2]; t3 = w[i - 1];
    if ((i / 4) % nk === 0) {
      tmp = t0; t0 = SBOX[t1] ^ rcon; t1 = SBOX[t2]; t2 = SBOX[t3]; t3 = SBOX[tmp];
      rcon = ((rcon << 1) ^ (rcon & 0x80 ? 0x11b : 0)) & 255;
    } else if (nk > 6 && (i / 4) % nk === 4) {
      t0 = SBOX[t0]; t1 = SBOX[t1]; t2 = SBOX[t2]; t3 = SBOX[t3];
    }
    w[i] = w[i - key.length] ^ t0; w[i + 1] = w[i - key.length + 1] ^ t1;
    w[i + 2] = w[i - key.length + 2] ^ t2; w[i + 3] = w[i - key.length + 3] ^ t3;
  }
  return { w: w, rounds: rounds };
}

function xtime(a) { return ((a << 1) ^ (a & 0x80 ? 0x1b : 0)) & 255; }

function aesEncryptBlock(ks, input) {
  var s = new Uint8Array(16), w = ks.w, r, i, c, a0, a1, a2, a3, t, o;
  for (i = 0; i < 16; i++) s[i] = input[i] ^ w[i];
  for (r = 1; r <= ks.rounds; r++) {
    for (i = 0; i < 16; i++) s[i] = SBOX[s[i]];
    // ShiftRows (state is column-major: s[4*c + row])
    t = s[1]; s[1] = s[5]; s[5] = s[9]; s[9] = s[13]; s[13] = t;
    t = s[2]; s[2] = s[10]; s[10] = t; t = s[6]; s[6] = s[14]; s[14] = t;
    t = s[15]; s[15] = s[11]; s[11] = s[7]; s[7] = s[3]; s[3] = t;
    if (r < ks.rounds) {
      for (c = 0; c < 4; c++) {
        o = 4 * c; a0 = s[o]; a1 = s[o + 1]; a2 = s[o + 2]; a3 = s[o + 3];
        s[o] = xtime(a0) ^ (xtime(a1) ^ a1) ^ a2 ^ a3;
        s[o + 1] = a0 ^ xtime(a1) ^ (xtime(a2) ^ a2) ^ a3;
        s[o + 2] = a0 ^ a1 ^ xtime(a2) ^ (xtime(a3) ^ a3);
        s[o + 3] = (xtime(a0) ^ a0) ^ a1 ^ a2 ^ xtime(a3);
      }
    }
    for (i = 0; i < 16; i++) s[i] ^= w[16 * r + i];
  }
  return s;
}

// AES-256-GCM decrypt without tag check: counter block = IV(12) || 32-bit big-endian counter, data starts at counter 2.
// The tag is not verified; a damaged or foreign body simply fails JSON.parse below and the call yields [].
function gcmDecryptNoTag(key, iv, data) {
  var ks = aesExpandKey(key), out = new Uint8Array(data.length), ctr = new Uint8Array(16), n = 2, off, i, blk, m;
  for (i = 0; i < 12; i++) ctr[i] = iv[i];
  for (off = 0; off < data.length; off += 16, n++) {
    ctr[12] = (n >>> 24) & 255; ctr[13] = (n >>> 16) & 255; ctr[14] = (n >>> 8) & 255; ctr[15] = n & 255;
    blk = aesEncryptBlock(ks, ctr);
    m = Math.min(16, data.length - off);
    for (i = 0; i < m; i++) out[off + i] = data[off + i] ^ blk[i];
  }
  return out;
}

// ---- the sealed API ----
var HDR_PREFIX = utf8Encode('lumen-gate-v2');
var KEY_LEN = 32, PUB_LEN = 65, OUT_HEAD = KEY_LEN + 1 + PUB_LEN; // responseKey | keyId | ephemeral P-256 point | request body

function sealRequest(path, params) {
  var ex = getCrush();
  var k = utf8Encode(JSON.stringify({ path: path, payload: params }));
  var f = randomBytes(44);
  var m = k.length + 512;
  var a = ex.alloc(k.length), r = ex.alloc(f.length), b = ex.alloc(m), res;
  try {
    var mem = new Uint8Array(ex.memory.buffer);
    mem.set(k, a); mem.set(f, r);
    var t = ex.seal_request(a, k.length, r, f.length, b, m);
    if (t < OUT_HEAD || t > m) throw new Error('seal failed (' + t + ')');
    res = new Uint8Array(ex.memory.buffer).slice(b, b + t);
  } finally {
    ex.dealloc(a, k.length); ex.dealloc(r, f.length); ex.dealloc(b, m);
  }
  return res;
}

function callApi(path, params) {
  var sealed;
  try { sealed = sealRequest(path, params); } catch (e) { return Promise.reject(e); }
  var key = sealed.slice(0, KEY_LEN);
  return fetch(API + '/g', { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=UTF-8' }, body: sealed.slice(OUT_HEAD) }).then(function (res) {
    if (!res.ok) throw new Error('api ' + res.status);
    return res.arrayBuffer();
  }).then(function (buf) {
    var d = new Uint8Array(buf);
    if (d.length < 12 + 16) throw new Error('short api response');
    var pt = gcmDecryptNoTag(key, d.subarray(0, 12), d.subarray(12, d.length - 16));
    return JSON.parse(utf8Decode(pt));
  });
}

// ---- per-server work ----
function mediaPath(server, type) { return '/' + server.id + '/' + (type === 'tv' ? 'series' : 'movie'); }

function masterInfo(url, server) {
  // fetch the playlist the server returned: proves it is alive and gives the real top resolution
  return fetch(url, { headers: server.hdr ? STREAM_HEADERS : {} }).then(function (res) {
    if (res.status !== 200) throw new Error('playlist ' + res.status);
    return res.text();
  }).then(function (text) {
    if (!/^\s*#EXTM3U/.test(text)) throw new Error('playlist is not m3u8');
    var best = 0, re = /RESOLUTION=\d+x(\d+)/g, m;
    while ((m = re.exec(text))) best = Math.max(best, Number(m[1]));
    if (!best) { m = /(\d{3,4})p\.m3u8/.exec(url); if (m) best = Number(m[1]); }
    if (!server.probe) return best;
    // Polaris: many titles point at 72-byte WebP placeholders instead of segments. A real segment is a PNG header followed by TS.
    var seg = text.split(/\r?\n/).filter(function (l) { return l && l.charAt(0) !== '#'; })[0];
    if (!seg) throw new Error('playlist has no segments');
    seg = seg.trim();
    if (!/^https?:\/\//i.test(seg)) seg = url.replace(/[?#].*$/, '').replace(/[^\/]*$/, '') + seg;
    return fetch(seg, { headers: { Range: 'bytes=0-15' } }).then(function (r) {
      if (r.status !== 200 && r.status !== 206) throw new Error('segment ' + r.status);
      return r.arrayBuffer();
    }).then(function (buf) {
      var b = new Uint8Array(buf);
      if (!(b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47)) throw new Error('segments are placeholders');
      return best;
    });
  });
}

function b64(bytes) {
  var s = '', i, chunk = 0x2000;
  for (i = 0; i < bytes.length; i += chunk) s += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  return btoa(s);
}

function pickSubtitles(stream, server) {
  if (server.noSubs) return Promise.resolve([]);
  var caps = (stream.captions || []).filter(function (c) { return c && c.url && /^en/i.test(String(c.language || '')); }).slice(0, 2);
  return Promise.all(caps.map(function (c) {
    if (!server.hdr) return Promise.resolve({ url: c.url, lang: 'en', label: 'English' });
    return fetch(c.url, { headers: server.hdr ? STREAM_HEADERS : {} }).then(function (res) {
      if (res.status !== 200) return null;
      return res.arrayBuffer();
    }).then(function (buf) {
      if (!buf || buf.byteLength < 20 || buf.byteLength > 900000) return null;
      var bytes = new Uint8Array(buf);
      if (utf8Decode(bytes.subarray(0, 16)).replace(/^\uFEFF/, '').indexOf('WEBVTT') !== 0) return null;
      // the subtitle host needs the Origin header, which a player's subtitle loader may not send: inline it
      return { url: 'data:text/vtt;base64,' + b64(bytes), lang: 'en', label: 'English' };
    }, function () { return null; });
  })).then(function (subs) { return subs.filter(function (x) { return x; }); });
}

function fetchServer(server, type, params, t0) {
  return callApi(mediaPath(server, type), params).then(function (r) {
    var list = r && r.status === 200 && r.data && r.data.stream;
    var st = list && list[0];
    if (!st || !st.playlist) { log(server.id, 'no stream (status ' + (r && r.status) + ')'); return null; }
    return masterInfo(st.playlist, server).then(function (q) {
      return pickSubtitles(st, server).then(function (subs) {
        log(server.id, 'ok', q ? q + 'p' : 'quality unknown', subs.length + ' sub(s)', Date.now() - t0, 'ms');
        return { server: server, url: st.playlist, quality: q ? q + 'p' : 'Auto', subs: subs };
      });
    });
  }).then(null, function (err) {
    log(server.id, 'failed:', String(err && err.message || err).slice(0, 100));
    return null;
  });
}

function buildStreams(results, ctx) {
  var streams = [];
  var epTag = ctx.type === 'tv' ? ' S' + ctx.season + 'E' + ctx.episode : '';
  var best = results[0];
  var subs = best.subs.length ? best.subs : (results.filter(function (x) { return x.subs.length; })[0] || { subs: [] }).subs;

  function push(name, r, note) {
    streams.push({
      name: name,
      title: 'TMDB ' + ctx.id + epTag + '\n' + r.server.id + ' - ' + note,
      url: r.url,
      quality: r.quality,
      headers: r.server.hdr ? STREAM_HEADERS : {},
      subtitles: r.subs.length ? r.subs : subs
    });
  }
  push('Cinejoy Auto (Best)', best, 'adaptive, best quality first');
  results.forEach(function (r) {
    push('Cinejoy ' + r.server.id, r, r.server.note);
  });
  return streams;
}

// ---- entry points ----
function settings() {
  var s = (typeof SCRAPER_SETTINGS !== 'undefined' && SCRAPER_SETTINGS) || {};
  return { extra: s.include_extra === true || s.include_extra === 'true' };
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
    var key = [type, id, s, e, cfg.extra ? 1 : 0].join(':');
    var hit = resultCache[key];
    if (hit && hit.exp > Date.now()) return Promise.resolve(hit.streams);

    var params = { tmdb: id };
    if (type === 'tv') { params.season = String(s); params.episode = String(e); }
    var servers = SERVERS.filter(function (sv) { return sv.tier === 'core' || cfg.extra; });
    var t0 = Date.now();
    var ctx = { id: id, type: type, season: s, episode: e };

    return Promise.all(servers.map(function (sv) { return fetchServer(sv, type, params, t0); })).then(function (all) {
      var results = all.filter(function (x) { return x; });
      if (!results.length) { log(type, id, '-> no streams', Date.now() - t0, 'ms'); return []; }
      var streams = buildStreams(results, ctx);
      log(type, id, type === 'tv' ? s + 'x' + e : '', '->', streams.length, 'stream(s) in', Date.now() - t0, 'ms');
      resultCache[key] = { exp: Date.now() + CACHE_MS, streams: streams };
      return streams;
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
    { type: 'info', label: 'Streams come from cinejoy.pk\'s Light (up to 2160p) and Nebula (1080p) servers. No cookie or setup needed.' },
    { type: 'toggle', key: 'include_extra', label: 'Include extra servers', description: 'Polaris: HLS whose segments are PNG-wrapped MPEG-TS and that is missing some titles. May not play on every player.', defaultValue: false }
  ];
}

if (typeof module !== 'undefined' && module.exports) module.exports = { getStreams: getStreams, onSettings: onSettings, _internals: { callApi: callApi, gcmDecryptNoTag: gcmDecryptNoTag, utf8Encode: utf8Encode, utf8Decode: utf8Decode, sealRequest: sealRequest } };
else { global.getStreams = getStreams; global.onSettings = onSettings; }
