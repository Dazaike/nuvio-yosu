'use strict';
const $ = id => document.getElementById(id);
async function render() {
  const c = await chrome.cookies.get({ url: 'https://reelby.st/', name: '__Host-vesper-entry' });
  if (!c) $('cookie').textContent = 'No entry cookie: open reelby.st and tick the checkbox when it shows.';
  else {
    const left = c.expirationDate ? Math.round((c.expirationDate * 1000 - Date.now()) / 60000) : null;
    $('cookie').textContent = 'Cookie present, ' + c.value.length + ' characters' + (left === null ? '' : ', expires in ' + (left >= 60 ? Math.floor(left / 60) + ' h ' + (left % 60) + ' min' : left + ' min'));
  }
  const { status } = await chrome.storage.local.get('status');
  const el = $('status');
  if (!status) { el.textContent = 'Nothing sent yet.'; el.className = ''; return; }
  el.textContent = 'Last push ' + new Date(status.at).toLocaleTimeString() + ': ' + status.msg;
  el.className = status.ok ? 'ok' : 'bad';
}
$('send').onclick = async () => { $('send').disabled = true; await chrome.runtime.sendMessage({ type: 'send-now' }); $('send').disabled = false; render(); };
$('opts').onclick = e => { e.preventDefault(); chrome.runtime.openOptionsPage(); };
render();
