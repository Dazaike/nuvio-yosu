// Mints a cinelite.st API clearance with a throwaway real Chrome, no npm dependency. embed.cinelite.st runs its own (invisible)
// Cloudflare Turnstile check on load, POSTs the token to the API and keeps the clearance in localStorage.cinelite_cf_clearance;
// this loads the real page and reads that value. The token is bound to the User-Agent of the browser that earned it, so the UA is
// returned with it. A visible checkbox is never clicked: if Turnstile asks for one, the mint fails with a clear error.
'use strict';
const { spawn } = require('child_process'), fs = require('fs'), os = require('os'), path = require('path');
const PAGE = 'https://embed.cinelite.st/550';

function chromePath() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const c = [
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe'),
    'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  ];
  const p = c.find(x => x && fs.existsSync(x));
  if (!p) throw new Error('no Chrome/Edge found: set CHROME_PATH');
  return p;
}

// The token starts with base64(expiry_ms:nonce:host:uaHash).signature
function expOf(tok) {
  try { const ms = parseInt(Buffer.from(tok.split('.')[0], 'base64').toString('utf8').split(':')[0], 10); if (ms > 1e12) return Math.floor(ms / 1000); } catch (e) { /* fall through */ }
  return Math.floor(Date.now() / 1000) + 23 * 3600;
}

// -> { clearance, ua, exp } (exp in unix seconds)
async function mintClearance(timeoutMs = 60000) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cinelite-'));
  const headful = !process.env.CINELITE_HEADLESS;   // like moanatv: an off-screen window passes Turnstile, headless often does not
  const proc = spawn(chromePath(), [...(headful ? ['--window-position=-32000,-32000'] : ['--headless=new']), '--remote-debugging-port=0', '--user-data-dir=' + dir, '--no-first-run',
    '--no-default-browser-check', '--disable-blink-features=AutomationControlled', ...(process.env.GPUOFF ? ['--disable-gpu'] : []), '--mute-audio', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  let ws;
  const done = () => { try { ws && ws.close(); } catch (e) {} try { proc.kill(); } catch (e) {}
    setTimeout(() => fs.rm(dir, { recursive: true, force: true }, () => {}), 1500); };
  try {
    const url = await new Promise((ok, no) => {
      let buf = '';
      const t = setTimeout(() => no(new Error('Chrome did not start')), 15000);
      proc.stderr.on('data', d => { buf += d; const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf); if (m) { clearTimeout(t); ok(m[1]); } });
      proc.on('exit', c => no(new Error('Chrome exited early (' + c + ')')));
    });
    ws = new WebSocket(url);
    await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = () => no(new Error('DevTools socket failed')); });
    let id = 0; const waiting = new Map();
    ws.onmessage = e => { const m = JSON.parse(e.data);
      if (m.id && waiting.has(m.id)) { const w = waiting.get(m.id); waiting.delete(m.id); m.error ? w.no(new Error(m.error.message)) : w.ok(m.result); } };
    const send = (method, params = {}, sessionId) => new Promise((ok, no) => { const i = ++id; waiting.set(i, { ok, no }); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const { userAgent } = await send('Browser.getVersion');
    // only headless needs the override: in a real browser it wipes navigator.userAgentData (client hints) and Turnstile answers 600010
    const ua = headful ? userAgent : userAgent.replace('HeadlessChrome', 'Chrome');   // the token is bound to this exact string, so it is also what the page sends
    if (!headful) await send('Emulation.setUserAgentOverride', { userAgent: ua }, sessionId);
    await send('Page.addScriptToEvaluateOnNewDocument', { source: "Object.defineProperty(navigator,'webdriver',{get:()=>false})" }, sessionId);
    await send('Page.enable', {}, sessionId);
    await send('Page.navigate', { url: PAGE }, sessionId);
    const probe = "(()=>({t:localStorage.getItem('cinelite_cf_clearance')||'',ua:navigator.userAgent,box:!![...document.querySelectorAll('iframe')].find(f=>/challenges\\.cloudflare\\.com/.test(f.src)&&f.getBoundingClientRect().width>100&&f.getBoundingClientRect().height>40&&getComputedStyle(f).visibility!=='hidden')}))()";
    const end = Date.now() + timeoutMs;
    let boxSeen = 0;
    while (Date.now() < end) {
      await new Promise(r => setTimeout(r, 1500));
      const r = await Promise.race([send('Runtime.evaluate', { expression: probe, returnByValue: true }, sessionId), new Promise((_, no) => setTimeout(() => no(new Error('busy')), 5000))]).catch(() => null);   // a busy page must not hang the mint
      const v = r && r.result && r.result.value;
      if (!v) continue;
      if (/^[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}$/.test(v.t)) return { clearance: v.t, ua: v.ua, exp: expOf(v.t) };
      boxSeen = v.box ? boxSeen + 1 : 0;
    }
    throw new Error(boxSeen >= 2 ? 'Turnstile is showing a checkbox (needs a human click, not clicked); no clearance minted'
                                : 'timeout: the page earned no clearance within ' + Math.round(timeoutMs / 1000) + ' s');
  } finally { done(); }
}

module.exports = { mintClearance };
if (require.main === module) mintClearance().then(v => console.log(JSON.stringify(v)), e => { console.error(String(e.message || e)); process.exit(1); });
