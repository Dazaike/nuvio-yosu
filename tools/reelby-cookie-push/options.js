'use strict';
chrome.storage.sync.get('box').then(v => { document.getElementById('box').value = v.box || ''; });
document.getElementById('save').onclick = async () => {
  await chrome.storage.sync.set({ box: document.getElementById('box').value.trim() });
  document.getElementById('msg').textContent = 'Saved. Use "Send now" in the popup to push the cookie.';
};
