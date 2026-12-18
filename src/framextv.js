// frameXTV provider for Nuvio. Promise-based on purpose (no async/await).
// Lists every source of every frameXTV provider (the site moved to framextv.fun; the API answers a bumper video unless Origin/Referer match it).
var API = 'https://edge1.framextv.fun/api/stream';
var HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36',
  'Origin': 'https://framextv.fun',
  'Referer': 'https://framextv.fun/',
  'Accept': 'application/json'
};
var PROVIDERS = ['vega', 'zenith', 'chorus', 'vexa', 'polaris', 'light', 'cobalt', 'drift']; // live Dec 2026 (nebula answers success:false)
// No network verification: a hung fetch inside Nuvio's plugin runtime left the stream list on "Finding streams...".
var DEBUG = true;
function log() { if (DEBUG) console.log.apply(console, ['[frameXTV]'].concat([].slice.call(arguments))); }



function call(base, provider) {
  var url = base + (provider ? '&provider=' + encodeURIComponent(provider) : '');
  log('GET', url);
  var req = fetch(url, { headers: HEADERS })
    .then(function (r) { log('HTTP', r.status, provider || 'default'); return r.json(); })
    .catch(function (e) { log('ERROR', provider || 'default', String(e && e.message || e)); return null; });
  if (typeof setTimeout !== 'function') return req;
  return Promise.race([req, new Promise(function (res) { setTimeout(function () { res(null); }, 12000); })]);
}

// Flatten API responses into candidate objects.
function toCandidates(data) {
  if (!data || !data.success || !data.sources) return [];
  var subs = (data.subtitles || []).map(function (s) {
    return { url: s.url, label: s.label || s.language, lang: s.lang };
  });
  return data.sources
    .filter(function (s) { return s && s.url; })
    .map(function (s) {
      return { url: s.url, quality: s.quality || 'Auto', server: s.server || data.provider || 'frameXTV',
               provider: data.provider || '?', type: s.type || 'hls', subs: subs };
    });
}

function height(c) {
  var m = /(\d{3,4})\s*p/i.exec(c.quality);
  return m ? parseInt(m[1], 10) : 720; // "Auto" = unknown, assume 720
}

function score(c) {
  var text = c.server + ' ' + c.quality;
  var s = height(c);
  if (/english/i.test(text)) s += 500;
  if (/hindi|dubbed|\bdub\b/i.test(decodeURIComponent(c.url.replace(/%(?![0-9a-f]{2})/gi, '%25')) + ' ' + text)) s -= 2000;
  if (c.type !== 'hls') s -= 100;
  if (c.subs.length) s += 50;
  if (/grand_warden/i.test(c.provider)) s -= 5000; // playlists load but segments redirect to an auth page (verified dead)
  if (/\bVPS\b|Server 2/i.test(c.server)) s -= 300; // consistently dead in testing
  return s;
}


function toStream(c, label) {
  return {
    name: label || ('frameXTV - ' + c.server),
    title: c.server + ' - ' + c.quality + (c.subs.length ? ' | ' + c.subs.length + ' subs' : ''),
    description: 'Provider: ' + c.provider + ' | Server: ' + c.server + ' | ' + c.quality + ' | ' + c.type,
    url: c.url,
    quality: c.quality,
    headers: { 'Referer': 'https://framextv.fun/', 'Origin': 'https://framextv.fun' },
    subtitles: c.subs
  };
}

function getStreams(tmdbId, mediaType, season, episode) {
  log('getStreams', tmdbId, mediaType, season, episode);
  var isTv = mediaType === 'tv';
  var base = API + '?type=' + (isTv ? 'tv' : 'movie') + '&id=' + encodeURIComponent(tmdbId);
  if (isTv) base += '&season=' + (season || 1) + '&episode=' + (episode || 1);

  return Promise.all(PROVIDERS.map(function (p) { return call(base, p); })).then(function (rest) {
      var seen = {}, all = [];
      rest.forEach(function (d) {
        toCandidates(d).forEach(function (c) {
          if (!seen[c.url]) { seen[c.url] = 1; all.push(c); }
        });
      });
      all.sort(function (a, b) { return score(b) - score(a); });
      log('candidates', all.length);
      if (!all.length) return [];

      return all.map(function (c) { return toStream(c); });
  }).catch(function (e) { log('FATAL', String(e && e.message || e)); return []; });
}

if (typeof module !== 'undefined' && module.exports) module.exports = { getStreams: getStreams };
else global.getStreams = getStreams;
