/**
 * uhdmovies - Built from src/uhdmovies/
 * Generated: 2026-06-01T21:56:44.612Z
 */
var __create = Object.create;
var __defProp = Object.defineProperty;
var __defProps = Object.defineProperties;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropDescs = Object.getOwnPropertyDescriptors;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getOwnPropSymbols = Object.getOwnPropertySymbols;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __propIsEnum = Object.prototype.propertyIsEnumerable;
var __defNormalProp = (obj, key, value) => key in obj ? __defProp(obj, key, { enumerable: true, configurable: true, writable: true, value }) : obj[key] = value;
var __spreadValues = (a, b) => {
  for (var prop in b || (b = {}))
    if (__hasOwnProp.call(b, prop))
      __defNormalProp(a, prop, b[prop]);
  if (__getOwnPropSymbols)
    for (var prop of __getOwnPropSymbols(b)) {
      if (__propIsEnum.call(b, prop))
        __defNormalProp(a, prop, b[prop]);
    }
  return a;
};
var __spreadProps = (a, b) => __defProps(a, __getOwnPropDescs(b));
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var __async = (__this, __arguments, generator) => {
  return new Promise((resolve, reject) => {
    var fulfilled = (value) => {
      try {
        step(generator.next(value));
      } catch (e) {
        reject(e);
      }
    };
    var rejected = (value) => {
      try {
        step(generator.throw(value));
      } catch (e) {
        reject(e);
      }
    };
    var step = (x) => x.done ? resolve(x.value) : Promise.resolve(x.value).then(fulfilled, rejected);
    step((generator = generator.apply(__this, __arguments)).next());
  });
};

// src/uhdmovies/index.js
var import_cheerio_without_node_native2 = __toESM(require("cheerio-without-node-native"));

// src/uhdmovies/constants.js
var DOMAINS_URL = "https://raw.githubusercontent.com/phisher98/TVVVV/refs/heads/main/domains.json";
var FALLBACK_DOMAIN = "https://uhdmovies.forum";
var TMDB_API_KEY = "1865f43a0549ca50d341dd9ab8b29f49";
var TMDB_BASE_URL = "https://api.themoviedb.org/3";
var HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7",
  "Accept-Language": "en-US,en;q=0.9",
  "Cache-Control": "max-age=0",
  "Connection": "keep-alive",
  "Upgrade-Insecure-Requests": "1"
};

// The site and its download gate (en.thenaukriadda.in) both sit behind a Cloudflare challenge. Each needs the cf_clearance cookie of
// the browser that passed it, and both only work together with that browser's User-Agent and from the same network.
function log(...args) {
  try {
    console.log("[UHDMovies]", ...args);
  } catch (e) {
  }
}
function cleanCookie(v) {
  return typeof v === "string" ? v.replace(/^\s*(cf_clearance=)?/i, "").replace(/[\s;]+$/, "") : "";
}
function getConfig() {
  const s = typeof SCRAPER_SETTINGS !== "undefined" && SCRAPER_SETTINGS || {};
  return {
    cf: cleanCookie(s.cf_clearance),
    gate: cleanCookie(s.gate_cf_clearance),
    ua: typeof s.user_agent === "string" && s.user_agent.trim() ? s.user_agent.trim() : HEADERS["User-Agent"]
  };
}
function siteHeaders(cookie, extra) {
  const h = __spreadProps(__spreadValues({}, HEADERS), { "User-Agent": getConfig().ua });
  if (cookie)
    h["Cookie"] = cookie;
  return extra ? __spreadValues(__spreadValues({}, h), extra) : h;
}
function mainHeaders() {
  const cf = getConfig().cf;
  return siteHeaders(cf ? `cf_clearance=${cf}` : "");
}

// src/uhdmovies/utils.js
var import_cheerio_without_node_native = __toESM(require("cheerio-without-node-native"));
var cachedDomain = "";
function getMainUrl() {
  return __async(this, null, function* () {
    if (cachedDomain)
      return cachedDomain;
    try {
      const response = yield fetch(DOMAINS_URL, { headers: { "User-Agent": "Mozilla/5.0" } });
      const data = yield response.json();
      cachedDomain = data["UHDMovies"] || FALLBACK_DOMAIN;
      return cachedDomain;
    } catch (e) {
      return FALLBACK_DOMAIN;
    }
  });
}
function getBaseUrl(url) {
  try {
    const urlObj = new URL(url);
    return `${urlObj.protocol}//${urlObj.host}`;
  } catch (e) {
    return "";
  }
}
function fixUrl(url, domain) {
  if (!url)
    return "";
  if (url.startsWith("http"))
    return url;
  if (url.startsWith("//"))
    return `https:${url}`;
  if (url.startsWith("/"))
    return domain + url;
  return `${domain}/${url}`;
}
function setCookiesOf(res) {
  let list = [];
  const h = res.headers;
  if (h && typeof h.getSetCookie === "function")
    list = h.getSetCookie();
  else if (h && typeof h.get === "function") {
    const v = h.get("set-cookie");
    if (v)
      list = v.split(/,(?=\s*[^;,\s]+=)/);
  }
  return list.map((c) => c.split(";")[0].trim()).filter(Boolean);
}
function formOf($, preferredId) {
  let form = $(`form#${preferredId}`);
  if (!form.length)
    form = $("form").first();
  const data = new URLSearchParams();
  form.find("input").each((_, el) => {
    const name = $(el).attr("name");
    if (name)
      data.append(name, $(el).attr("value") || "");
  });
  return { action: form.attr("action") || "", data: data.toString() };
}
function bypassGate(url) {
  return __async(this, null, function* () {
    const cfg = getConfig();
    const jar = {};
    if (cfg.gate)
      jar["cf_clearance"] = cfg.gate;
    const cookieHeader = () => Object.keys(jar).map((k) => `${k}=${jar[k]}`).join("; ");
    const remember = (res) => setCookiesOf(res).forEach((c) => {
      const i = c.indexOf("=");
      if (i > 0)
        jar[c.slice(0, i)] = c.slice(i + 1);
    });
    const get = (u, referer) => __async(this, null, function* () {
      const res = yield fetch(u, { headers: siteHeaders(cookieHeader(), referer ? { "Referer": referer } : void 0) });
      remember(res);
      return { status: res.status, html: yield res.text() };
    });
    const post = (u, body, referer) => __async(this, null, function* () {
      const res = yield fetch(u, { method: "POST", headers: siteHeaders(cookieHeader(), { "Content-Type": "application/x-www-form-urlencoded", "Referer": referer }), body });
      remember(res);
      return { status: res.status, html: yield res.text() };
    });
    const redirectOf = (html) => {
      const m = html.match(/location\.replace\(["']([^"']+)["']\)/);
      return m ? m[1].replace(/\\/g, "") : null;
    };
    try {
      const r1 = yield get(url, void 0);
      if (r1.status === 403) {
        log("403 from the download gate: Cloudflare challenge (gate_cf_clearance missing, expired, other IP or other User-Agent)");
        return null;
      }
      const $1 = import_cheerio_without_node_native.default.load(r1.html);
      const f1 = formOf($1, "lp-land");
      if (!f1.data) {
        const direct = redirectOf(r1.html);
        if (!direct)
          log("gate step 1: no form and no redirect, HTTP", r1.status);
        return direct;
      }
      const action1 = fixUrl(f1.action || url, getBaseUrl(url));
      const r2 = yield post(action1, f1.data, url);
      const $2 = import_cheerio_without_node_native.default.load(r2.html);
      const f2 = formOf($2, "lp-s1-form");
      const action2 = fixUrl(f2.action || action1, getBaseUrl(action1));
      const r3 = yield post(action2, f2.data, action1);
      const sc = r3.html.match(/sc\(["']([^"']+)["'],\s*(encodeURIComponent\()?["']([^"']+)["']/);
      if (!sc) {
        const direct = redirectOf(r3.html);
        if (!direct)
          log("gate step 3: no token and no redirect, HTTP", r3.status);
        return direct;
      }
      jar[sc[1]] = sc[2] ? encodeURIComponent(sc[3].replace(/\\(.)/g, "$1")) : sc[3];
      const r4 = yield get(`${getBaseUrl(action2)}/?lp_go=${sc[1]}`, action2);
      const finalUrl = redirectOf(r4.html);
      if (!finalUrl)
        log("gate step 4: no redirect, HTTP", r4.status);
      return finalUrl;
    } catch (e) {
      log("gate error:", e.message);
      return null;
    }
  });
}
function bypassHrefli(url) {
  return __async(this, null, function* () {
    const host = getBaseUrl(url);
    try {
      const res1 = yield fetch(url, { headers: HEADERS });
      const html1 = yield res1.text();
      const $1 = import_cheerio_without_node_native.default.load(html1);
      const formUrl1 = $1("form#landing").attr("action");
      const formData1 = {};
      $1("form#landing input").each((_, el) => {
        formData1[$1(el).attr("name")] = $1(el).attr("value") || "";
      });
      const res2 = yield fetch(formUrl1, {
        method: "POST",
        headers: __spreadProps(__spreadValues({}, HEADERS), { "Content-Type": "application/x-www-form-urlencoded" }),
        body: new URLSearchParams(formData1).toString()
      });
      const html2 = yield res2.text();
      const $2 = import_cheerio_without_node_native.default.load(html2);
      const formUrl2 = $2("form#landing").attr("action");
      const formData2 = {};
      $2("form#landing input").each((_, el) => {
        formData2[$2(el).attr("name")] = $2(el).attr("value") || "";
      });
      const res3 = yield fetch(formUrl2, {
        method: "POST",
        headers: __spreadProps(__spreadValues({}, HEADERS), { "Content-Type": "application/x-www-form-urlencoded" }),
        body: new URLSearchParams(formData2).toString()
      });
      const html3 = yield res3.text();
      const $3 = import_cheerio_without_node_native.default.load(html3);
      const script = $3("script:contains(?go=)").html() || "";
      const skTokenMatch = script.match(/\?go=([^"]+)/);
      if (!skTokenMatch)
        return null;
      const skToken = skTokenMatch[1];
      const wpHttp2 = formData2["_wp_http2"] || "";
      const res4 = yield fetch(`${host}?go=${skToken}`, {
        headers: __spreadProps(__spreadValues({}, HEADERS), { "Cookie": `${skToken}=${wpHttp2}` })
      });
      const html4 = yield res4.text();
      const $4 = import_cheerio_without_node_native.default.load(html4);
      const metaRefresh = $4('meta[http-equiv="refresh"]').attr("content") || "";
      const driveUrlMatch = metaRefresh.match(/url=(.+)/);
      if (!driveUrlMatch)
        return null;
      const driveUrl = driveUrlMatch[1];
      const res5 = yield fetch(driveUrl, { headers: HEADERS });
      const html5 = yield res5.text();
      const pathMatch = html5.match(/replace\("([^"]+)"\)/);
      if (!pathMatch || pathMatch[1] === "/404")
        return null;
      return fixUrl(pathMatch[1], getBaseUrl(driveUrl));
    } catch (e) {
      return null;
    }
  });
}
function fetchTmdbDetails(tmdbId, mediaType) {
  return __async(this, null, function* () {
    var _a;
    try {
      const url = `${TMDB_BASE_URL}/${mediaType}/${tmdbId}?api_key=${TMDB_API_KEY}&append_to_response=external_ids`;
      const res = yield fetch(url, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          "Accept": "application/json"
        }
      });
      const data = yield res.json();
      return {
        title: mediaType === "movie" ? data.title || data.original_title : data.name || data.original_name,
        year: (data.release_date || data.first_air_date || "").substring(0, 4),
        imdbId: (_a = data.external_ids) == null ? void 0 : _a.imdb_id
      };
    } catch (e) {
      return null;
    }
  });
}
function getIndexQuality(str) {
  if (!str)
    return "Unknown";
  const match = str.match(/(\d{3,4})[pP]/);
  if (match)
    return match[1] + "p";
  if (str.toUpperCase().includes("4K") || str.toUpperCase().includes("UHD"))
    return "2160p";
  return "Unknown";
}
function extractVideoSeed(finallink) {
  return __async(this, null, function* () {
    try {
      const urlObj = new URL(finallink);
      const host = urlObj.host || "video-seed.xyz";
      const token = finallink.split("?url=")[1];
      if (!token)
        return null;
      const res = yield fetch(`https://${host}/api`, {
        method: "POST",
        headers: __spreadProps(__spreadValues({}, HEADERS), {
          "Content-Type": "application/x-www-form-urlencoded",
          "x-token": host,
          "Referer": finallink
        }),
        body: `keys=${encodeURIComponent(token)}`
      });
      const text = yield res.text();
      const urlMatch = text.match(/url":"([^"]+)"/);
      return urlMatch ? urlMatch[1].replace(/\\\//g, "/") : null;
    } catch (e) {
      return null;
    }
  });
}
function resolveInstant(href, pageUrl) {
  return __async(this, null, function* () {
    try {
      const headers = __spreadProps(__spreadValues({}, HEADERS), { "Referer": pageUrl });
      const res = yield fetch(href, { headers, redirect: "follow" });
      if (res.status !== 200) {
        log("Instant Download: HTTP", res.status);
        return null;
      }
      const html = yield res.text();
      const jump = html.match(/window\.location\.href\s*=\s*["']([^"']+)["']/);
      if (!jump)
        return res.url && res.url.includes("url=") ? decodeURIComponent(res.url.split("url=")[1]) : null;
      const uploadUrl = fixUrl(jump[1], getBaseUrl(res.url || href));
      const res2 = yield fetch(uploadUrl, { headers: __spreadProps(__spreadValues({}, HEADERS), { "Referer": res.url || href }), redirect: "follow" });
      if (res2.url && res2.url !== uploadUrl)
        return res2.url;
      const html2 = yield res2.text();
      const btn = import_cheerio_without_node_native.default.load(html2)("#downloadBtn, a.btn-danger, a.btn-success").first().attr("href");
      if (btn && btn.startsWith("http"))
        return btn;
      const msg = html2.match(/File Not Found[^<]*/);
      log("Instant Download: no link on the upload page", res2.status, msg ? msg[0] : "");
      return null;
    } catch (e) {
      log("Instant Download error:", e.message);
      return null;
    }
  });
}
function extractDriveseedPage(url) {
  return __async(this, null, function* () {
    const streams = [];
    try {
      let pageUrl = url;
      if (url.includes("r?key=")) {
        const res2 = yield fetch(url, { headers: HEADERS });
        const html2 = yield res2.text();
        const redirectMatch = html2.match(/replace\("([^"]+)"\)/);
        if (redirectMatch) {
          pageUrl = getBaseUrl(url) + redirectMatch[1];
        }
      }
      const res = yield fetch(pageUrl, { headers: HEADERS });
      const html = yield res.text();
      const $ = import_cheerio_without_node_native.default.load(html);
      const items = $("li.list-group-item").map((_, el) => $(el).text().replace(/\s+/g, " ").trim()).get();
      const qualityText = items.find((t) => /^Name\s*:/i.test(t)) || items[0] || "";
      const size = (items.find((t) => /^Size\s*:/i.test(t)) || "").replace(/^Size\s*:\s*/i, "").trim();
      const quality = getIndexQuality(qualityText);
      const buttons = $("a.btn").get();
      for (const el of buttons) {
        const text = $(el).text().toLowerCase();
        const href = $(el).attr("href");
        if (!href)
          continue;
        if (text.includes("instant download")) {
          const direct = yield resolveInstant(href, pageUrl);
          if (direct)
            streams.push({ name: "Driveseed Instant", url: direct, quality, size });
          else
            log("Instant Download gave no link for", quality, size);
        } else if (text.includes("cloud download")) {
          streams.push({ name: "Driveseed Cloud", url: href, quality, size });
        } else if (text.includes("resume cloud")) {
          const zUrl = href.startsWith("http") ? href : getBaseUrl(pageUrl) + href;
          const rz = yield fetch(zUrl, { headers: HEADERS });
          const $z = import_cheerio_without_node_native.default.load(yield rz.text());
          let direct = "";
          $z("a[href]").each((_, a) => {
            if (!direct && $z(a).text().toLowerCase().includes("cloud resume download"))
              direct = $z(a).attr("href") || "";
          });
          if (direct)
            streams.push({ name: "Driveseed Cloud", url: direct, quality, size });
          else
            log("Resume Cloud gave no link for", quality, size);
        }
      }
    } catch (e) {
    }
    return streams;
  });
}

// src/uhdmovies/index.js
function getStreams(tmdbId, mediaType, seasonNum = 1, episodeNum = 1) {
  return __async(this, null, function* () {
    console.log(`[UHDMovies] Querying streams for TMDB: ${tmdbId}, Type: ${mediaType}`);
    const details = yield fetchTmdbDetails(tmdbId, mediaType);
    if (!details)
      return [];
    const mainUrl = yield getMainUrl();
    const query = details.title;
    const searchUrl = `${mainUrl}/?s=${encodeURIComponent(query)}`;
    try {
      const searchRes = yield fetch(searchUrl, { headers: mainHeaders() });
      if (searchRes.status === 403) {
        log("403 from the site: Cloudflare challenge (cf_clearance missing, expired, other IP or other User-Agent)");
        return [];
      }
      const searchHtml = yield searchRes.text();
      const $search = import_cheerio_without_node_native2.default.load(searchHtml);
      let targetUrl = "";
      const wantTitle = details.title.toLowerCase();
      $search("article.gridlove-post, article.latestPost").each((i, el) => {
        const title = $search(el).find("h1.sanket, h2.title a").text() || $search(el).find("a").attr("title") || "";
        const href = $search(el).find("div.entry-image > a, h2.title a, a").first().attr("href");
        if (href && (title.toLowerCase().includes(wantTitle) || details.imdbId && title.includes(details.imdbId))) {
          if (!targetUrl)
            targetUrl = href;
          if (!details.year || title.includes(`(${details.year})`) || mediaType !== "movie") {
            targetUrl = href;
            return false;
          }
        }
      });
      if (!targetUrl) {
        log("No search result found");
        return [];
      }
      log("Page:", targetUrl);
      const pageRes = yield fetch(targetUrl, { headers: mainHeaders() });
      const pageHtml = yield pageRes.text();
      const $ = import_cheerio_without_node_native2.default.load(pageHtml);
      const allStreams = [];
      if (mediaType === "movie") {
        const iframeRegex = /\[.*\]/;
        $("div.entry-content > p, div.entry-content > div").each((i, el) => {
          const text = $(el).text();
          if (iframeRegex.test(text)) {
            const quality = getIndexQuality(text);
            const nextHref = $(el).next().find("a.maxbutton-1, a.maxbutton").attr("href") || $(el).find("a.maxbutton-1, a.maxbutton").attr("href");
            if (nextHref) {
              allStreams.push({ url: nextHref, quality });
            }
          }
        });
      } else {
        const episodesMap = {};
        let currentSeason = seasonNum;
        $("pre, p, a, h3").each((i, el) => {
          const text = $(el).text().trim();
          const seasonMatch = text.match(/(?:season\s*|S)(\d+)/i);
          if (seasonMatch && text.length < 20) {
            currentSeason = parseInt(seasonMatch[1]);
          }
          if (($(el).is("a") || $(el).find("a").length > 0) && text.toLowerCase().includes("episode")) {
            if (text.toLowerCase().includes("zip"))
              return;
            const epMatch = text.match(/Episode\s*(\d+)/i);
            if (epMatch) {
              const realEp = parseInt(epMatch[1]);
              const epUrl = $(el).is("a") ? $(el).attr("href") : $(el).find("a").attr("href");
              if (epUrl) {
                const key = `${currentSeason}-${realEp}`;
                if (!episodesMap[key])
                  episodesMap[key] = [];
                episodesMap[key].push(epUrl);
              }
            }
          }
        });
        const targetKey = `${seasonNum}-${episodeNum}`;
        const urls = episodesMap[targetKey] || [];
        urls.forEach((url) => {
          allStreams.push({ url, quality: "Unknown" });
        });
      }
      const resolveItem = (item) => __async(this, null, function* () {
        const out = [];
        let finalLink = item.url;
        if (finalLink.includes("thenaukriadda") || /[?&]sid=/.test(finalLink)) {
          finalLink = yield bypassGate(finalLink);
        } else if (finalLink.includes("unblockedgames")) {
          finalLink = yield bypassHrefli(finalLink);
        }
        log("Resolved:", item.quality, finalLink || "(gate failed)");
        if (!finalLink)
          return out;
        if (finalLink.includes("driveseed") || finalLink.includes("driveleech")) {
          const streams = yield extractDriveseedPage(finalLink);
          out.push(...streams.map((s) => __spreadProps(__spreadValues({}, s), {
            name: "UHDMovies [Driveseed]",
            title: `UHDMovies - ${s.quality} ${s.size ? `[${s.size}]` : ""}`,
            quality: s.quality || item.quality,
            provider: "uhdmovies"
          })));
        } else if (finalLink.includes("video-seed")) {
          const streamUrl = yield extractVideoSeed(finalLink);
          if (streamUrl) {
            out.push({
              name: "UHDMovies [VideoSeed]",
              title: `UHDMovies - ${item.quality}`,
              url: streamUrl,
              quality: item.quality,
              provider: "uhdmovies"
            });
          }
        } else {
          out.push({
            name: "UHDMovies",
            title: `UHDMovies - ${item.quality}`,
            url: finalLink,
            quality: item.quality,
            provider: "uhdmovies"
          });
        }
        return out;
      });
      const finalResults = (yield Promise.all(allStreams.map(resolveItem))).flat();
      log("Streams:", finalResults.length);
      return finalResults;
    } catch (e) {
      console.error("[UHDMovies] Error:", e.message);
      return [];
    }
  });
}
function onSettings() {
  return [
    { type: "header", label: "UHDMovies" },
    { type: "info", label: "The site and its download gate (en.thenaukriadda.in) both sit behind a Cloudflare check. Use the CF Clearance Copier tool from GitHub: github.com/Dazaike/nuvio-yosu (folder tools/cf-cookie-copier). In a browser on the same network as this device, open the site (the copier shows the cookie), then open any Download button on a movie page and pass the check there too. Paste both cookies and the User-Agent below. They only work from the connection and User-Agent that earned them." },
    { type: "text", key: "cf_clearance", label: "Site cf_clearance cookie", placeholder: "cf_clearance of uhdmovies.forum", description: "Copied while on the UHDMovies site." },
    { type: "text", key: "gate_cf_clearance", label: "Download gate cf_clearance cookie", placeholder: "cf_clearance of en.thenaukriadda.in", description: "Copied while on the page behind a Download button (en.thenaukriadda.in)." },
    { type: "text", key: "user_agent", label: "User-Agent", placeholder: "Mozilla/5.0 ...", description: "The User-Agent the copier shows, unchanged." }
  ];
}
module.exports = { getStreams, onSettings };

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
