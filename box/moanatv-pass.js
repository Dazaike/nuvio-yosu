// Mints a moanatv. bot-check pass (Cloudflare Turnstile -> POST /api/v/pass) with a throwaway headless Chrome, no npm dependency.
// moanatv.live itself sits behind a Cloudflare challenge, so the page is a stub served for that origin through CDP request
// interception: Turnstile only checks the hostname, and the real site never loads.
'use strict';
const { spawn } = require('child_process'), fs = require('fs'), os = require('os'), path = require('path');
// ../tools in the repo, ../yosu-plugin/tools when the box folder is deployed on its own
const SCRIPT = ['../tools', '../yosu-plugin/tools'].map(d => path.join(__dirname, d, 'moanatv-pass.js')).find(f => fs.existsSync(f));
const ORIGIN = 'https://moanatv.live/', STUB = '<!doctype html><title>moanatv</title>';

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

// -> { pass, exp } (exp in unix seconds)
async function mintPass(timeoutMs = 45000) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moanatv-'));
  const headful = !process.env.MOANATV_HEADLESS;   // headless Chrome fails the Turnstile check (error 600010), an off-screen window passes
  const proc = spawn(chromePath(), [...(headful ? ['--window-position=-32000,-32000'] : ['--headless=new']), '--remote-debugging-port=0', '--user-data-dir=' + dir, '--no-first-run',
    '--no-default-browser-check', '--disable-blink-features=AutomationControlled', ...(process.env.GPUOFF ? ['--disable-gpu'] : []), '--mute-audio', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  let ws, timer;
  const done = () => { clearTimeout(timer); try { ws && ws.close(); } catch (e) {} try { proc.kill(); } catch (e) {}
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
    let id = 0; const waiting = new Map(), listeners = [];
    ws.onmessage = e => { const m = JSON.parse(e.data);
      if (m.id && waiting.has(m.id)) { const w = waiting.get(m.id); waiting.delete(m.id); m.error ? w.no(new Error(m.error.message)) : w.ok(m.result); }
      else listeners.forEach(f => f(m)); };
    const send = (method, params = {}, sessionId) => new Promise((ok, no) => { const i = ++id; waiting.set(i, { ok, no }); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    listeners.push(m => { if (m.method === 'Fetch.requestPaused' && m.sessionId === sessionId)
      send('Fetch.fulfillRequest', { requestId: m.params.requestId, responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'text/html' }], body: Buffer.from(STUB).toString('base64') }, sessionId).catch(() => {}); });
    // only headless needs the override: in a real browser it wipes navigator.userAgentData (client hints) and Turnstile answers 600010
    if (!headful) {
      const { userAgent } = await send('Browser.getVersion');
      await send('Emulation.setUserAgentOverride', { userAgent: userAgent.replace('HeadlessChrome', 'Chrome') }, sessionId);
    }
    await send('Page.addScriptToEvaluateOnNewDocument', { source: "Object.defineProperty(navigator,'webdriver',{get:()=>false})" }, sessionId);
    await send('Fetch.enable', { patterns: [{ urlPattern: ORIGIN + '*' }] }, sessionId);
    await send('Page.enable', {}, sessionId);
    await send('Page.navigate', { url: ORIGIN }, sessionId);
    await new Promise(r => setTimeout(r, 800));
    const r = await Promise.race([
      send('Runtime.evaluate', { expression: fs.readFileSync(SCRIPT, 'utf8'), awaitPromise: true, returnByValue: true }, sessionId),
      new Promise((_, no) => { timer = setTimeout(() => no(new Error('timeout')), timeoutMs); })
    ]);
    if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text);
    const v = r.result.value;
    if (!v || typeof v.pass !== 'string' || typeof v.exp !== 'number') throw new Error('unexpected pass reply');
    return v;
  } finally { done(); }
}

module.exports = { mintPass };
if (require.main === module) mintPass().then(v => console.log(JSON.stringify(v)), e => { console.error(String(e.message || e)); process.exit(1); });
