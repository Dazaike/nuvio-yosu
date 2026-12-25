// Mints a koddo.to player session with a throwaway real Chrome, no npm dependency. koddo.to runs an (interaction-only, so normally
// invisible) Cloudflare Turnstile check when a watch page opens, POSTs it to /api/player-gate/verify and from then on answers
// /api/player-gate/status?t=<title> with a stream grant for the browser session cookie `sid` (httpOnly, 24 h). The session is
// bound to the exact `sec-ch-ua` header of the browser that earned it, so that header is returned with the cookie, together with
// the User-Agent. A visible checkbox is never clicked: if Turnstile asks for one, the mint fails with a clear error.
'use strict';
const { spawn } = require('child_process'), fs = require('fs'), os = require('os'), path = require('path');
const PAGE = 'https://koddo.to/en/watch-movie/1gedd616';   // any title works; Interstellar is on the site for good
const PROBE_TITLE = '1gedd616';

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

// -> { sid, ua, sua, exp } (exp in unix seconds; sua is the sec-ch-ua header value)
async function mintSession(timeoutMs = 60000) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'koddo-'));
  const headful = !process.env.KODDO_HEADLESS;   // like cinelite: an off-screen window passes Turnstile, headless often does not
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
    if (!headful) {   // only headless needs the override (the real browser keeps its own User-Agent and client hints)
      const { userAgent } = await send('Browser.getVersion');
      await send('Emulation.setUserAgentOverride', { userAgent: userAgent.replace('HeadlessChrome', 'Chrome') }, sessionId);
    }
    await send('Page.addScriptToEvaluateOnNewDocument', { source: "Object.defineProperty(navigator,'webdriver',{get:()=>false})" }, sessionId);
    await send('Page.enable', {}, sessionId);
    await send('Network.enable', {}, sessionId);
    await send('Page.navigate', { url: PAGE }, sessionId);
    // ok only once the gate really answers with a grant for this browser session; box = a visible Turnstile checkbox
    const probe = "(async()=>{let ok=false;try{const j=await (await fetch('/api/player-gate/status?t=" + PROBE_TITLE + "',{credentials:'same-origin',cache:'no-store'})).json();ok=j&&j.ok===true&&!!j.grant}catch(e){}" +
      "const b=(navigator.userAgentData&&navigator.userAgentData.brands)||[];" +
      "return {ok,ua:navigator.userAgent,sua:b.map(x=>'\"'+x.brand+'\";v=\"'+x.version+'\"').join(', '),box:!![...document.querySelectorAll('iframe')].find(f=>/challenges\\.cloudflare\\.com/.test(f.src)&&f.getBoundingClientRect().width>100&&f.getBoundingClientRect().height>40&&getComputedStyle(f).visibility!=='hidden')}})()";
    const end = Date.now() + timeoutMs;
    let boxSeen = 0;
    while (Date.now() < end) {
      await new Promise(r => setTimeout(r, 2000));
      const r = await Promise.race([send('Runtime.evaluate', { expression: probe, returnByValue: true, awaitPromise: true }, sessionId), new Promise((_, no) => setTimeout(() => no(new Error('busy')), 8000))]).catch(() => null);   // a busy page must not hang the mint
      const v = r && r.result && r.result.value;
      if (!v) continue;
      if (v.ok) {
        const { cookies } = await send('Network.getCookies', { urls: ['https://koddo.to/'] }, sessionId);
        const sid = (cookies || []).find(c => c.name === 'sid');
        if (sid && sid.value) return { sid: sid.value, ua: v.ua, sua: v.sua, exp: sid.expires > 0 ? Math.floor(sid.expires) : Math.floor(Date.now() / 1000) + 23 * 3600 };
      }
      boxSeen = v.box ? boxSeen + 1 : 0;
    }
    throw new Error(boxSeen >= 2 ? 'Turnstile is showing a checkbox (needs a human click, not clicked); no session minted'
                                : 'timeout: the page earned no player session within ' + Math.round(timeoutMs / 1000) + ' s');
  } finally { done(); }
}

module.exports = { mintSession };
if (require.main === module) mintSession().then(v => console.log(JSON.stringify(v)), e => { console.error(String(e.message || e)); process.exit(1); });
