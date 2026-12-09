#!/usr/bin/env node
// Re-extracts the three build constants of the live vivarium.st front end and writes them into src/vivarium.js:
//   VIV_SIG_KEY  HMAC key           (hidden in the site's WebAssembly signer hkf9.bin)
//   VIV_CV       x-cv header value  (build id, the ?v= of hkf9.bin)
//   VIV_CVKEY    64-hex constant appended to every signed message (lives inside an AES-GCM encrypted app chunk)
//   VIV_POW_*    proof-of-work constants of /api/e (xor / rotl / mul of the counter scramble, piece order), from the same wasm
// Run when Vivarium returns no streams after a site deploy (log: "empty reply usually means a stale VIV_CV/VIV_CVKEY"):
//   node tools/refresh-vivarium.js && node build.js   (then bump vivarium version in manifest.json and push)
const crypto = require('crypto'), zlib = require('zlib');
const fs = require('fs'), path = require('path');
const PROVIDER = path.join(__dirname, '..', 'src', 'vivarium.js');
const readProvider = () => fs.readFileSync(PROVIDER, 'utf8');
const write = s => fs.writeFileSync(PROVIDER, s);
function setConst(src, name, value) {
  const re = new RegExp('(var ' + name + " = ')[^']*(';)");
  if (!re.test(src)) throw new Error('constant ' + name + ' not found in src/vivarium.js');
  return src.replace(re, (_, a, b) => a + value.replace(/\\/g, '\\\\').replace(/'/g, "\\'") + b);
}
function setNum(src, name, value) {
  const re = new RegExp('(var ' + name + ' = )-?\\d+(;)');
  if (!re.test(src)) throw new Error('constant ' + name + ' not found in src/vivarium.js');
  return src.replace(re, (_, a, b) => a + value + b);
}

const SITE = 'https://vivarium.st';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const H = { 'User-Agent': UA, Referer: SITE + '/' };
const get = async p => { const r = await fetch(p.startsWith('http') ? p : SITE + p, { headers: H }); if (!r.ok) throw new Error(p + ' -> ' + r.status); return r; };

// --- the site's string-table obfuscation: "$name(i)" calls resolved by a decoder defined at the top of every protected chunk.
// Two generations are handled:
//   old: function $x(i){if(i in $y)return ...}
//   new: globalThis._seed=N;(function(){var $b64="...",$alpha="...",$bytes=(base64 decode),...;var $dec=function($i){...};...
//        entries are PRNG-XOR-ed bytes (seeded with a per-chunk constant + the globalThis._seed value) and UTF-8 decoded.
const G = {}; // stands in for globalThis: the new decoders read a per-build seed that the boot chunk stores there and later chunks reuse
function braceEnd(code, open) {
  let d = 0, i = open;
  for (; i < code.length; i++) { if (code[i] === '{') d++; else if (code[i] === '}') { d--; if (d === 0) break; } }
  return i;
}
function decoderOf(code) {
  const start = code.indexOf('(function(){');
  let m = /function (\$[A-Za-z0-9_]+)\(i\)\{if\(i in (\$[A-Za-z0-9_]+)\)return/.exec(code);
  if (m) {
    const i = braceEnd(code, code.indexOf('{', m.index));
    const head = code.slice(start + '(function(){'.length, i + 1);
    return { name: m[1], fn: new Function(head + '; return ' + m[1] + ';')() };
  }
  m = /var (\$[A-Za-z0-9_]+)=function\((\$[A-Za-z0-9_]+)\)\{var (\$[A-Za-z0-9_]+)=(\$[A-Za-z0-9_]+)\[\2\];if\(\3!==void 0\)\{return \3\}/.exec(code);
  const tb = /var t=\$[A-Za-z0-9_]+\[\$[A-Za-z0-9_]+\],n=(\$[A-Za-z0-9_]+)\[2\+/.exec(code);
  if (!m || !tb || start < 0) return null;
  const i = braceEnd(code, code.indexOf('{', m.index));
  const prefix = code.slice(0, start);                          // globalThis._seed=N;
  const head = code.slice(start + '(function(){'.length, i + 2); // ... decoder function + ';'
  const [fn, bytes] = new Function('globalThis', prefix + ';' + head + '; return [' + m[1] + ',' + tb[1] + '];')(G);
  return { name: m[1], fn, count: bytes[0] | bytes[1] << 8 }; // the byte table starts with its u16 entry count
}
function deobf(code) {
  const dec = decoderOf(code);
  if (!dec) return code;
  return code.replace(new RegExp('\\' + dec.name + '\\((\\d+)\\)', 'g'), (_, n) => JSON.stringify(dec.fn(+n)));
}
function hmacHex(keyBuf, msg) { return crypto.createHmac('sha256', keyBuf).update(msg, 'latin1').digest('hex'); }
function aesGcm(b64, keyHex) {
  const raw = Buffer.from(b64.trim(), 'base64');
  const iv = raw.subarray(0, 12), ct = raw.subarray(12);
  const d = crypto.createDecipheriv('aes-128-gcm', Buffer.from(keyHex, 'hex'), iv);
  d.setAuthTag(ct.subarray(ct.length - 16));
  return zlib.gunzipSync(Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()])).toString('utf8');
}
// first active data segment of a wasm binary
function wasmData(buf) {
  let p = 8;
  const leb = () => { let r = 0, s = 0, x; do { x = buf[p++]; r |= (x & 0x7f) << s; s += 7; } while (x & 0x80); return r >>> 0; };
  while (p < buf.length) {
    const id = buf[p++], len = leb(), end = p + len;
    if (id === 11) { leb(); /* count */ leb(); /* flags */ while (buf[p] !== 0x0b) p++; p++; const n = leb(); return buf.subarray(p, p + n); }
    p = end;
  }
  throw new Error('no data section');
}

const WASM_RE = /hkf9\.bin|\/_next\/static\/media\/[0-9a-f]+\.bin/;
// HMAC key hidden in the signer wasm's data segment: d[0..64] ^ d[64..128] (older builds: d[0..64] ^ d[64 + (i & 7)])
function sigKeyOf(d) {
  for (const at of [i => 64 + i, i => 64 + (i & 7)]) {
    const k = Buffer.alloc(64);
    for (let i = 0; i < 64; i++) k[i] = d[i] ^ d[at(i)];
    if (/^[\x20-\x7e]{64}$/.test(k.toString('latin1'))) return k;
  }
  throw new Error('HMAC key not recoverable from the wasm data segment: the layout changed');
}
// Proof of work of /api/e (powSolve in src/vivarium.js): the wasm's `pow` export hashes the pieces tag / nonce / counter in the order of
// a 3-byte table in its data segment (offset 401: 0 = tag, 1 = nonce, 2 = counter) and scrambles the counter as
// imul(rotl(n ^ XOR, ROT), MUL); XOR, ROT and MUL are consecutive i32.const operands of the xor / rotl / mul instructions.
function powConstsOf(wasm, d) {
  const order = [...d.subarray(401, 404)].join('');
  if (!/^[012]{3}$/.test(order) || new Set(order).size !== 3) throw new Error('PoW piece order not found in the wasm data segment: the layout changed');
  let at = 0;
  const sleb = () => { let r = 0, s = 0, x; do { x = wasm[at++]; r |= (x & 0x7f) << s; s += 7; } while (x & 0x80); if (s < 32 && (x & 0x40)) r |= -1 << s; return r | 0; };
  for (let i = 0; i < wasm.length - 12; i++) {
    if (wasm[i] !== 0x41) continue;
    at = i + 1; const xor = sleb();
    if (wasm[at++] !== 0x73 || wasm[at++] !== 0x41) continue;
    const rot = sleb();
    if (wasm[at++] !== 0x77 || wasm[at++] !== 0x41) continue;
    const mul = sleb();
    if (wasm[at++] !== 0x6c) continue;
    return { xor, rot, mul, order };
  }
  throw new Error('PoW counter scramble (xor / rotl / mul constants) not found in the wasm: the code changed');
}
// AES key that decrypts the app chunks. Current builds: the boot chunk feeds "/api/k" + a salt to the wasm signer and keeps
// 16 bytes of the result, so that function is lifted out of the (deobfuscated) boot code and replayed. Older builds: HMAC("/api/k").
async function bootAesKey(bootCode, kText, wasm, keyBuf) {
  const m = /function\((\w+)\)\{return ([\w$]+)\["WebAssembly"\]\["instantiate"\]/.exec(bootCode);
  if (!m) return hmacHex(keyBuf, kText).slice(0, 32);
  const fn = new Function(m[2], 'return ' + bootCode.slice(m.index, braceEnd(bootCode, bootCode.indexOf('{', m.index)) + 1))({ WebAssembly, Uint8Array, TextEncoder, Math });
  return fn([kText, wasm]);
}
// x-cv (12 hex) and the 64-hex constant appended to every signed message, from the signer chunk
function signerConsts(text) {
  const cv = (/"x-cv"\s*,\s*"([0-9a-f]{12})"/.exec(text) || [])[1];
  for (const m of text.matchAll(/([A-Za-z_$][\w$]*)="([0-9a-f]{64})"/g)) {
    if (cv && new RegExp('\\^__/(?:\\.test|\\["test"\\])\\(' + m[1].replace(/\$/g, '\\$') + '\\)').test(text)) return { cv, cvKey: m[2] };
  }
  const old = /"([0-9a-f]{64})"\s*,\s*[A-Za-z_$][\w$]*\s*=\s*"([0-9a-f]{12})"/.exec(text);
  return old ? { cvKey: old[1], cv: old[2] } : null;
}

(async () => {
  const html = await (await get('/')).text();
  const scripts = [...html.matchAll(/src="(\/_next\/static\/chunks\/[^"]+\.js)"/g)].map(m => m[1]);
  // the entry script URL is hidden in an inline snippet: atob("...") with every char XOR-ed by a constant
  for (const m of html.matchAll(/atob\("([A-Za-z0-9+\/=]+)"\)\.replace\([\s\S]{0,160}?charCodeAt\(0\)\^(\d+)/g)) {
    const url = Buffer.from(m[1], 'base64').toString('latin1').split('').map(c => String.fromCharCode(c.charCodeAt(0) ^ +m[2])).join('');
    if (/^\/_next\/static\/chunks\/.+\.js/.test(url)) scripts.push(url);
  }
  let boot = null, strings = null, bootCode = null;
  for (const s of scripts) {
    const code = await (await get(s)).text();
    const dec = decoderOf(code);
    if (!dec) continue;
    const found = [];
    for (let i = 0; i < (dec.count || 400); i++) { try { found.push(dec.fn(i)); } catch (e) { break; } }
    if (found.some(x => WASM_RE.test(x))) { boot = s; strings = found; bootCode = code; break; }
  }
  if (!boot) throw new Error('boot chunk (the one that loads the wasm signer) not found in ' + scripts.join(','));
  const wasmPath = strings.find(x => WASM_RE.test(x));
  console.log('boot chunk', boot, '| wasm', wasmPath);

  const wasm = Buffer.from(await (await get(wasmPath)).arrayBuffer());
  const keyBuf = sigKeyOf(wasmData(wasm));
  const sigKey = keyBuf.toString('latin1');
  console.log('HMAC key recovered from', wasmPath, '(' + sigKey.length + ' bytes)');
  const pow = powConstsOf(wasm, wasmData(wasm));
  console.log('PoW constants recovered: xor', pow.xor, 'rotl', pow.rot, 'mul', pow.mul, 'order', pow.order);

  const kText = await (await get('/api/k')).text();
  const aesKey = await bootAesKey(deobf(bootCode), kText, wasm, keyBuf);

  // stage 2: first chunk named in the boot strings that decrypts with the key
  let stage2 = null, stage2Code = null;
  for (const s of strings.filter(x => /^\/_next\/static\/chunks\/[0-9a-f]+\.js$/.test(x))) {
    try { stage2Code = aesGcm(await (await get(s)).text(), aesKey); stage2 = s; break; } catch (e) { /* not it */ }
  }
  if (!stage2) throw new Error('no stage-2 chunk decrypted: the key derivation changed');
  console.log('stage-2 chunk', stage2);
  const urls = new Set();
  for (const m of (deobf(stage2Code) + strings.join('\n')).matchAll(/\/_next\/static\/[A-Za-z0-9_\-\/]+\.js/g)) urls.add(m[0]);
  const list = [...urls];
  let hit = null;
  for (let i = 0; i < list.length && !hit; i += 8) {
    await Promise.all(list.slice(i, i + 8).map(async u => {
      if (hit) return;
      try {
        const r = await fetch(SITE + u, { headers: H }); if (!r.ok) return;
        let code; try { code = aesGcm(await r.text(), aesKey); } catch (e) { return; }
        const text = deobf(code);
        if (!/x-sig/.test(text)) return;
        const consts = signerConsts(text);
        if (consts) hit = { u, cvKey: consts.cvKey, cv: consts.cv };
      } catch (e) { /* ignore */ }
    }));
  }
  if (!hit) throw new Error('signer chunk not found among ' + list.length + ' chunks');
  console.log('signer chunk', hit.u);
  let src = readProvider();
  src = setConst(src, 'VIV_SIG_KEY', sigKey);
  src = setConst(src, 'VIV_CV', hit.cv);
  src = setConst(src, 'VIV_CVKEY', hit.cvKey);
  src = setNum(src, 'VIV_POW_XOR', pow.xor);
  src = setNum(src, 'VIV_POW_ROT', pow.rot);
  src = setNum(src, 'VIV_POW_MUL', pow.mul);
  src = setConst(src, 'VIV_POW_ORDER', pow.order);
  write(src);
  console.log('src/vivarium.js updated: VIV_CV=' + hit.cv + ' VIV_CVKEY=' + hit.cvKey.slice(0, 8) + '… VIV_SIG_KEY=' + sigKey.slice(0, 8) + '…');
})().catch(e => { console.error('FAILED:', e.message); process.exit(1); });
