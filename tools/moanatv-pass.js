// Prints a moanatv. bot-check pass for the MoanaTV provider settings ("Bot-check pass"). Valid about 2 hours.
// 1. Open https://moanatv.live in a normal browser tab.  2. Open the dev tools console, paste this whole file, press Enter.
// 3. Copy the printed value into Nuvio: plugin settings gear -> MoanaTV -> Bot-check pass.
// It does what the site's own player does: solves the invisible Cloudflare Turnstile check, then POSTs the token to /api/v/pass.
(async () => {
  if (!window.turnstile) await new Promise((ok, no) => {
    const s = document.createElement('script');
    s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    s.onload = ok; s.onerror = no; document.head.appendChild(s);
  });
  const token = await new Promise((ok, no) => {
    const d = document.createElement('div');
    d.style.cssText = 'position:fixed;left:-9999px;top:0';
    document.body.appendChild(d);
    const t = setTimeout(() => no(new Error('timeout')), 20000);
    window.turnstile.render(d, {
      sitekey: '0x4AAAAAAGYs5t2xrYj_6X-1', appearance: 'interaction-only', retry: 'never',
      callback: v => { clearTimeout(t); ok(v); },
      'error-callback': c => { no(new Error('turnstile error ' + c)); return true; },
      'before-interactive-callback': () => no(new Error('needs a click: reload the page and retry'))
    });
  });
  const r = await fetch('https://stream.lfmx.app/api/v/pass', { method: 'POST', body: JSON.stringify({ t: token }) });
  if (!r.ok) throw new Error('pass request answered HTTP ' + r.status);
  const j = await r.json();
  console.log('MoanaTV pass (expires ' + new Date(j.exp * 1000).toLocaleString() + '):\n' + j.pass);
  return j;
})();
