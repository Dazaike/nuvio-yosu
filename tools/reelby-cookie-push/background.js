// Pushes the HttpOnly cookie __Host-vesper-entry of reelby.st (and this browser's User-Agent, which the cookie is bound to) to the
// yosu-box. The cookie value is never logged, stored or shown here; the status keeps only its length and expiry.
'use strict';
const NAME = '__Host-vesper-entry';
const URL_ = 'https://reelby.st/';

async function boxUrl() {
  const { box } = await chrome.storage.sync.get('box');
  let u = String(box || '').trim();
  if (!u) return '';
  if (!/^https?:\/\//i.test(u)) u = 'http://' + u;
  if (!/\/reelby\/entry\/?$/.test(u)) u = u.replace(/\/+$/, '') + '/reelby/entry';
  return u;
}

async function setStatus(s) { await chrome.storage.local.set({ status: Object.assign({ at: Date.now() }, s) }); }

async function push(cookie) {
  const url = await boxUrl();
  const info = { len: cookie.value.length, exp: cookie.expirationDate ? Math.floor(cookie.expirationDate) : 0 };
  if (!url) { await setStatus(Object.assign(info, { ok: false, msg: 'no box URL set (options)' })); return; }
  try {
    const r = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ entry: cookie.value, ua: navigator.userAgent, exp: info.exp || undefined })
    });
    await setStatus(Object.assign(info, { ok: r.ok, msg: r.ok ? 'sent to the box' : 'box answered HTTP ' + r.status }));
  } catch (e) {
    await setStatus(Object.assign(info, { ok: false, msg: 'box not reachable: ' + String(e && e.message || e) }));
  }
}

async function sendNow() {
  const c = await chrome.cookies.get({ url: URL_, name: NAME });
  if (!c) { await setStatus({ ok: false, msg: 'no cookie yet: open reelby.st and tick the checkbox' }); return; }
  await push(c);
}

chrome.cookies.onChanged.addListener(ch => {
  const c = ch.cookie;
  if (!ch.removed && c.name === NAME && /(^|\.)reelby\.st$/.test(c.domain)) push(c);
});
chrome.runtime.onInstalled.addListener(() => { sendNow(); });
chrome.runtime.onStartup.addListener(() => { sendNow(); });
chrome.runtime.onMessage.addListener((m, _s, reply) => {
  if (m && m.type === 'send-now') { sendNow().then(() => reply({ ok: true })); return true; }
});
