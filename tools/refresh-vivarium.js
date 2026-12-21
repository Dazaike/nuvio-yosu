#!/usr/bin/env node
// Re-extracts the build constants of the live vivarium.st front end and writes them into src/vivarium.js:
//   VIV_SIG_KEY  64 ASCII bytes, the HMAC-SHA256 key (PRNG over the signer wasm's data segment)
//   VIV_CV       12-hex x-cv header value   (XOR of a literal in the signer chunk with the chunk's mask)
//   VIV_CVKEY    64-hex value appended to every signed message (same XOR)
//   VIV_POW_*    proof-of-work constants of the signer wasm's `pow` export (counter scramble + piece order)
//   VIV_PF_*     the site's computeProof bytecode-VM constants (second half of the x-pow header)
// Run when Vivarium returns no streams after a site deploy (log: "empty reply usually means a stale VIV_CV/VIV_CVKEY"):
//   node tools/refresh-vivarium.js && node build.js   (then bump the versions in manifest.json and push)
//
// How the site hides its front end (as of the 2026-12 build):
//   - / is behind Anubis (SHA-256 proof of work); its HTML hides the boot chunk URL in atob(...) ^ N.
//   - the boot chunk loads /api/w/<hash> (the signer wasm), /api/k (32 hex) and every app chunk URL. App chunks are
//     AES-128-GCM + gzip, keyed by the first 16 bytes of HMAC-SHA256(VIV_SIG_KEY, kText + boot salt).
//   - each chunk has its own string-table obfuscation seeded by a globalThis._name set in the boot chunk.
//   - the signing module XORs two literals with a per-build 64-hex mask to get VIV_CVKEY / VIV_CV.
const crypto = require('crypto'), zlib = require('zlib');
const fs = require('fs'), path = require('path'), vm = require('vm');
const PROVIDER = path.join(__dirname, '..', 'src', 'vivarium.js');
const SITE = 'https://vivarium.st';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const H = { 'User-Agent': UA, Referer: SITE + '/', Accept: '*/*' };
const get = async p => {
  const r = await fetch(p.startsWith('http') ? p : SITE + p, { headers: H });
  if (!r.ok) throw new Error(p + ' -> ' + r.status);
  return r;
};

// ---------- Anubis (the HTML gate): solve its SHA-256 challenge, keep the cookies ----------
async function anubisCookies() {
  let jar = [];
  let r = await fetch(SITE + '/', { headers: { 'User-Agent': UA }, redirect: 'manual' });
  const add = res => { (res.headers.getSetCookie ? res.headers.getSetCookie() : []).forEach(c => jar.push(c.split(';')[0])); };
  add(r);
  let html = await r.text();
  const m = /id="anubis_challenge" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
  if (!m) return { jar, html };
  const c = JSON.parse(m[1]), ch = c.challenge, diff = c.rules.difficulty, pre = '0'.repeat(diff);
  const t0 = Date.now(); let n = 0, h;
  for (;; n++) { h = crypto.createHash('sha256').update(ch.randomData + n).digest('hex'); if (h.startsWith(pre)) break; }
  const url = SITE + '/.within.website/x/cmd/anubis/api/pass-challenge?id=' + ch.id + '&response=' + h + '&nonce=' + n + '&redir=%2F&elapsedTime=' + (Date.now() - t0 + 500);
  r = await fetch(url, { headers: { 'User-Agent': UA, Cookie: jar.join('; ') }, redirect: 'manual' });
  add(r);
  const home = await fetch(SITE + '/', { headers: { 'User-Agent': UA, Cookie: jar.join('; ') } });
  return { jar, html: await home.text() };
}

// ---------- chunk string-table decoder (handles the current PRNG-XOR tables) ----------
function braceEnd(code, open) {
  let d = 0, i = open;
  for (; i < code.length; i++) {
    const c = code[i];
    if (c === '{') d++;
    else if (c === '}') { d--; if (d === 0) return i; }
    else if (c === '"' || c === "'" || c === '`') { const q = c; i++; for (; i < code.length; i++) { if (code[i] === '\\') { i++; continue; } if (code[i] === q) break; } }
    else if (c === '/' && code[i + 1] === '/') { for (; i < code.length && code[i] !== '\n'; i++); }
    else if (c === '/' && code[i + 1] === '*') { i = code.indexOf('*/', i + 2); if (i < 0) return code.length - 1; i++; }
  }
  return i;
}
function deobf(code, seedName, seedVal) {
  if (!seedVal) {
    const sm = /globalThis\.(_[A-Za-z0-9_]+)\s*=\s*(-?\d+)/.exec(code);
    if (sm) { seedName = sm[1]; seedVal = +sm[2]; }
  }
  const re = /var (\$[A-Za-z0-9_]+)=function\((\$[A-Za-z0-9_]+)\)\{/g;
  const firstDollar = code.search(/var \$[A-Za-z0-9_]+=/);
  let m;
  while ((m = re.exec(code))) {
    const bodyStart = m.index + m[0].length - 1;
    const body = code.slice(bodyStart, bodyStart + 600);
    if (!/void 0|!=null|!==null/.test(body) || !/fromCharCode|charCodeAt/.test(body)) continue;
    const end = braceEnd(code, bodyStart);
    const start = firstDollar >= 0 && firstDollar < m.index ? firstDollar : m.index;
    let name = seedName, val = seedVal;
    if (!name) {
      const gm = /globalThis\["(_[A-Za-z0-9_]+)"\]/.exec(code.slice(m.index, end));
      if (gm) { name = gm[1]; val = 0; }
    }
    const sb = {};
    if (name) sb[name] = val;
    vm.createContext(sb);
    try { vm.runInContext(code.slice(start, end + 1), sb, { timeout: 5000 }); } catch (e) { continue; }
    const fn = sb[m[1]];
    if (typeof fn !== 'function') continue;
    const r = new RegExp('\\' + m[1] + '\\((\\d+)\\)', 'g');
    code = code.replace(r, (s, i) => { try { return JSON.stringify(fn(+i)); } catch (e) { return s; } });
  }
  return code;
}
function decoderSeed(code) {
  const sm = /globalThis\.(_[A-Za-z0-9_]+)\s*=\s*(-?\d+)/.exec(code);
  return sm ? { name: sm[1], val: +sm[2] } : null;
}

// ---------- wasm parsing (signer wasm: data + function bodies) ----------
function wasmSections(buf) {
  let p = 8; const out = {};
  const uleb = () => { let r = 0, s = 0, x; do { x = buf[p++]; r |= (x & 0x7f) << s; s += 7; } while (x & 0x80); return r >>> 0; };
  while (p < buf.length) { const id = buf[p++], len = uleb(), end = p + len; out[id] = buf.subarray(p, end); p = end; }
  return out;
}
function ulebAt(buf, p) { let r = 0, s = 0, x; do { x = buf[p++]; r |= (x & 0x7f) << s; s += 7; } while (x & 0x80); return [r >>> 0, p]; }
function slebAt(buf, p) { let r = 0, s = 0, x; do { x = buf[p++]; r |= (x & 0x7f) << s; s += 7; } while (x & 0x80); if (s < 32 && (x & 0x40)) r |= -1 << s; return [r | 0, p]; }
function sleb64At(buf, p) { let r = 0n, s = 0n, x; do { x = buf[p++]; r |= BigInt(x & 0x7f) << s; s += 7n; } while (x & 0x80); if (x & 0x40) r |= -1n << s; return [r, p]; }
function wasmFuncBody(buf, idx, secs) {
  secs = secs || wasmSections(buf);
  const code = secs[10]; let p = 0, [cnt, q] = ulebAt(code, 0); p = q;
  for (let i = 0; i < cnt; i++) {
    let sz; [sz, p] = ulebAt(code, p);
    const body = code.subarray(p, p + sz); p += sz;
    if (i === idx) return body;
  }
  return null;
}
function wasmExports(buf, secs) {
  secs = secs || wasmSections(buf);
  const sec = secs[7]; let p = 0, out = {}; if (!sec) return out;
  let [cnt, q] = ulebAt(sec, 0); p = q;
  for (let i = 0; i < cnt; i++) {
    let nl; [nl, p] = ulebAt(sec, p);
    const name = sec.subarray(p, p + nl).toString('utf8'); p += nl;
    const kind = sec[p++];
    let idx; [idx, p] = ulebAt(sec, p);
    out[name] = { kind, idx };
  }
  return out;
}
function wasmData(buf, secs) {
  secs = secs || wasmSections(buf);
  const sec = secs[11]; if (!sec) throw new Error('no data section');
  let p = 0, [cnt, q] = ulebAt(sec, 0); p = q;
  const flags = sec[p++];
  let addr = 1048576;
  if (flags === 0) {
    if (sec[p] === 0x41) { const [off, np] = slebAt(sec, p + 1); addr = off >>> 0; p = np; if (sec[p] === 0x0b) p++; }
  }
  let n; [n, p] = ulebAt(sec, p);
  return { addr, bytes: sec.subarray(p, p + n) };
}
function bodyConsts(body) {
  let p = 0, [decl, q] = ulebAt(body, 0); p = q;
  for (let i = 0; i < decl; i++) { let n; [n, p] = ulebAt(body, p); p++; }
  const ins = body.subarray(p), i32 = [], i64 = [];
  for (let k = 0; k < ins.length; k++) {
    if (ins[k] === 0x41) { const [v] = slebAt(ins, k + 1); i32.push(v); }
    else if (ins[k] === 0x42) { const [v] = sleb64At(ins, k + 1); i64.push(v); }
  }
  return { i32, i64 };
}

// ---------- signer wasm: SIG_KEY, pow constants, piece order ----------
function sigKeyFromWasm(buf, data) {
  const secs = wasmSections(buf);
  const c = bodyConsts(wasmFuncBody(buf, 0, secs));
  if (c.i64.length < 6 || c.i32.length < 8) throw new Error('key-generator function shape changed');
  const seed0 = c.i64[0], mul = c.i64[4], inc = c.i64[5];
  const shift = Number(c.i64[6] || 33n);
  const dataAddr = c.i32.find(v => v >= data.addr && v < data.addr + data.bytes.length);
  if (dataAddr === undefined) throw new Error('key data offset not found in the wasm');
  const off = dataAddr - data.addr;
  // loop counter recipe: old shape counts 39..-25 (index = (39 - i) & 63); new counts 0..64 with (i + 24) & 63
  const recipes = [];
  const idx63 = c.i32.indexOf(63);
  const before = idx63 >= 2 ? c.i32[idx63 - 1] : null;
  const has39 = c.i32.includes(39) && c.i32.includes(-25);
  if (has39) recipes.push((i) => (39 - i) & 63);
  if (before !== null && before >= 0 && before < 64) recipes.push((i) => (i + before) & 63);
  recipes.push((i) => i & 63);
  const raw = Buffer.alloc(8); raw.writeBigInt64LE(seed0);
  const keys = [];
  for (const idx of recipes) {
    let s = 0n; for (let i = 0; i < 8; i++) s = (s << 8n) | BigInt(raw[i]); s |= 1n;
    const key = Buffer.alloc(64);
    for (let i = 0; i < 64; i++) {
      s = (s * mul + inc) & 0xffffffffffffffffn;
      key[i] = ((i * 31 + 90) ^ Number((s >> BigInt(shift)) & 0xffn)) ^ data.bytes[off + idx(i)];
    }
    keys.push(key);
  }
  return keys;
}
function powConstsFromWasm(buf, abi, mem, data) {
  const secs = wasmSections(buf);
  const exps = wasmExports(buf, secs);
  const powIdx = exps[abi.pow] && exps[abi.pow].idx;
  if (powIdx === undefined) throw new Error('pow export not found');
  const c = bodyConsts(wasmFuncBody(buf, powIdx, secs));
  const d0 = data.addr, d1 = data.addr + data.bytes.length;
  const cands = [...new Set(c.i32.filter(v => v >= d0 && v < d1))];
  // drop the input/output buffer addresses (the inPtr/outPtr functions just return them)
  const inPtrVal = abi._inPtr, outPtrVal = abi._outPtr;
  const tables = cands.filter(v => v !== inPtrVal && v !== outPtrVal && v !== inPtrVal + 8 && v !== inPtrVal + 16 && v !== d0);
  const results = [];
  const db = Buffer.from(data.bytes);
  for (const addr of tables) {
    const o = addr - d0; if (o < 0 || o + 16 > db.length) continue;
    const u = [0, 1, 2, 3].map(k => db.readUInt32LE(o + k * 4));
    const MUL = (u[2] ^ u[3]) >>> 0, ROT = (u[1] ^ u[3]) >>> 0, XOR = (u[0] ^ u[3]) >>> 0;
    if (ROT > 0 && ROT < 32) results.push({ XOR, ROT, MUL });
  }
  const orderBytes = [mem[inPtrVal - 3], mem[inPtrVal - 2], mem[inPtrVal - 1]].join('');
  return { tables: results, order: /^[012]{3}$/.test(orderBytes) && new Set(orderBytes).size === 3 ? orderBytes : null };
}

// ---------- ABI (same function as the site's signer module) ----------
function abiOf(hex) {
  const n = Buffer.from(hex, 'hex');
  let r = ['memory', 'in_ptr', 'out_ptr', 'sign', 'open', 'pow'];
  if (/^[0-9a-f]{64}$/.test(hex)) {
    const f = 'abcdefghijklmnopqrstuvwxyz'.split('');
    for (let o = 0; o < 6; o++) { const u = o + n[o] % (26 - o); const c = f[o]; f[o] = f[u]; f[u] = c; }
    r = f.slice(0, 6);
  }
  const A = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
  const d = {};
  ['memory', 'inPtr', 'outPtr', 'sign', 'open', 'pow'].forEach((e, t) => { d[e] = r[t]; });
  d.so = (1 & n[6]) === 1;
  d.oo = (2 & n[6]) === 2;
  d.po = A[n[7] % 6];
  const u32 = t => ((n[t] << 24) | (n[t + 1] << 16) | (n[t + 2] << 8) | n[t + 3]) >>> 0;
  d.lm = u32(8); d.rm = u32(12);
  d.im = [...n.subarray(16, 24)]; d.om = [...n.subarray(24, 32)];
  return d;
}

function aesGcm(b64, keyHex) {
  const raw = Buffer.from(b64.trim(), 'base64');
  const iv = raw.subarray(0, 12), ct = raw.subarray(12);
  const d = crypto.createDecipheriv('aes-128-gcm', Buffer.from(keyHex, 'hex'), iv);
  d.setAuthTag(ct.subarray(ct.length - 16));
  return zlib.gunzipSync(Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()])).toString('utf8');
}
function xorHex(e, t) { return e.replace(/./g, (c, a) => (parseInt(c, 16) ^ parseInt(t.charAt(a % t.length), 16)).toString(16)); }
function evalNum(expr) {
  if (!/^[0-9+\-*^() ]+$/.test(expr)) throw new Error('bad expression ' + expr);
  return new Function('return (' + expr + ')')();
}

async function fetchChunk(url, keyHex) {
  try {
    const r = await fetch(SITE + url, { headers: H });
    if (!r.ok) return null;
    const text = await r.text();
    return aesGcm(text, keyHex);
  } catch (e) { return null; }
}

(async () => {
  // 1. real home HTML (Anubis) -> boot chunk URL (base64 XOR-ed in an inline script)
  const { html } = await anubisCookies();
  const bootUrls = [...html.matchAll(/atob\("([A-Za-z0-9+\/=]+)"\)\.replace\([\s\S]{0,160}?charCodeAt\(0\)\^(\d+)/g)]
    .map(m => Buffer.from(m[1], 'base64').toString('latin1').split('').map(c => String.fromCharCode(c.charCodeAt(0) ^ +m[2])).join(''))
    .filter(u => /\/_next\/static\/chunks\/.+\.js$/.test(u));
  for (const m of html.matchAll(/s\.src=\[([\d,\s]+)\]\.reverse\(\)\.map\(function\(c\)\{return String\.fromCharCode\(\(c\+(\d+)\)&255\)\}\)/g)) {
    const u = m[1].split(',').map(Number).reverse().map(c => String.fromCharCode((c + +m[2]) & 255)).join('');
    if (/\/_next\/static\/chunks\/.+\.js$/.test(u)) bootUrls.push(u);
  }
  if (!bootUrls.length) throw new Error('boot chunk URL not found in home page');
  const bootCode = await (await get(bootUrls[0])).text();
  const seed = decoderSeed(bootCode);
  const boot = deobf(bootCode, seed && seed.name, seed && seed.val);
  console.log('boot chunk', bootUrls[0], 'seed', seed && seed.name, seed && seed.val);

  // 2. wasm endpoint, salt, key-derivation masks, chunk list
  const wasmPath = (/"(\/api\/w\/[0-9a-f]+)"/.exec(boot) || [])[1] || (/"(\/_next\/static\/media\/[0-9a-z]+\.bin)"/.exec(boot) || [])[1];
  if (!wasmPath) throw new Error('signer wasm URL not found in boot chunk');
  const salt = (/encode"\]\(a\[[^\]]+\]\+"([0-9a-f]{16})"\)/.exec(boot) || [])[1];
  if (!salt) throw new Error('boot salt not found');
  const wasm = Buffer.from(await (await get(wasmPath)).arrayBuffer());
  const kText = (await (await get('/api/k')).text()).trim();
  console.log('wasm', wasmPath, '(' + wasm.length + ' bytes)', '| /api/k', kText);
  const list = [...new Set([...boot.matchAll(/"(\/_next\/static\/chunks\/[0-9a-f]{16}\.js)"/g)].map(m => m[1]))];
  if (!list.length) throw new Error('chunk list not found in boot chunk');

  // 3. SIG_KEY from the wasm, AES key = HMAC(SIG_KEY, kText + salt)[0..16], validated by decrypting a chunk
  const mod = new WebAssembly.Module(wasm);
  const ex = new WebAssembly.Instance(mod, {}).exports;
  const memName = Object.keys(ex).find(k => ex[k] instanceof WebAssembly.Memory);
  const mem = new Uint8Array(ex[memName].buffer);
  const data = wasmData(wasm);
  const keyCands = sigKeyFromWasm(wasm, data);
  let sigKey = null, aesKey = null, decrypted = new Map();
  for (const k of keyCands) {
    const s = k.toString('latin1');
    const aes = crypto.createHmac('sha256', Buffer.from(s, 'latin1')).update(Buffer.from(kText + salt)).digest('hex').slice(0, 32);
    for (const u of list.slice(0, 4)) {
      const code = await fetchChunk(u, aes);
      if (code) { sigKey = s; aesKey = aes; decrypted.set(u, code); break; }
    }
    if (sigKey) break;
  }
  if (!sigKey) throw new Error('SIG_KEY candidates did not decrypt any chunk');
  console.log('SIG_KEY recovered:', sigKey);
  console.log('AES key:', aesKey);

  // 4. decrypt + deobfuscate every boot chunk, then every chunk URL referenced from them (lazy chunks hold some pfa constants)
  const texts = new Map();
  for (let i = 0; i < list.length; i += 8) {
    await Promise.all(list.slice(i, i + 8).map(async u => {
      const code = decrypted.get(u) || await fetchChunk(u, aesKey);
      if (code) texts.set(u, deobf(code, seed && seed.name, seed && seed.val));
    }));
  }
  console.log('decrypted', texts.size, '/', list.length, 'boot chunks');
  const seen = new Set(list);
  let round = 0, extra = 0;
  while (round++ < 2) {
    const urls = new Set();
    for (const t of texts.values()) for (const m of t.matchAll(/(?:static\/chunks\/|\/_next\/static\/chunks\/)([0-9a-f]{16})\.js/g)) urls.add('/_next/static/chunks/' + m[1] + '.js');
    const todo = [...urls].filter(u => !seen.has(u)); if (!todo.length) break;
    todo.forEach(u => seen.add(u));
    for (let i = 0; i < todo.length; i += 8) {
      await Promise.all(todo.slice(i, i + 8).map(async u => {
        const code = await fetchChunk(u, aesKey);
        if (code) { texts.set(u, deobf(code, seed && seed.name, seed && seed.val)); extra++; }
      }));
    }
  }
  console.log('lazy chunks decrypted:', extra);

  // 5. signer chunk: VIV_CVKEY / VIV_CV (XOR literals with the mask) and ABI seed
  let signerUrl = null, signerText = null;
  for (const [u, t] of texts) if (/x-sig/.test(t) && /x-cv/.test(t)) { signerUrl = u; signerText = t; break; }
  if (!signerUrl) throw new Error('signer chunk not found');
  console.log('signer chunk', signerUrl);
  const xcvAt = signerText.indexOf('"x-cv"');
  const win = signerText.slice(Math.max(0, xcvAt - 9000), xcvAt + 1000);
  const hex64 = [...win.matchAll(/"([0-9a-f]{64})"/g)].map(m => m[1]);
  const mask = hex64[0], cvKeyInput = hex64[1];
  const cvm = /"([0-9a-f]{12})",\s*[A-Za-z_$][\w$]*(?:\["slice"\]|\.slice)\(([^)]+)\)/.exec(win);
  if (!mask || !cvKeyInput || !cvm) throw new Error('CV/CVKEY literals not found in signer chunk');
  const cvKey = xorHex(cvKeyInput, mask);
  const cv = xorHex(cvm[1], mask.slice(evalNum(cvm[2])));
  console.log('VIV_CV', cv, '| VIV_CVKEY', cvKey);

  // 6. computeProof module: ABI seed, the three programs and the four T constants
  let cpUrl = null, cpText = null;
  for (const [u, t] of texts) if (/"computeProof",\s*\(\)\s*=>/.test(t)) { cpUrl = u; cpText = t; break; }
  if (!cpUrl) throw new Error('computeProof module not found');
  const exps = wasmExports(wasm);
  let abiSeed = null;
  for (const m of cpText.matchAll(/"([0-9a-f]{64})"/g)) {
    const a = abiOf(m[1]);
    if (a.memory in ex && a.inPtr in ex && a.outPtr in ex && a.sign in ex && a.pow in ex) { abiSeed = m[1]; break; }
  }
  if (!abiSeed) throw new Error('ABI seed not found in computeProof module');
  const abi = abiOf(abiSeed);
  abi._inPtr = ex[abi.inPtr](); abi._outPtr = ex[abi.outPtr]();
  console.log('ABI seed', abiSeed, '| po', abi.po.join(''), 'lm', abi.lm, 'rm', abi.rm);

  // programs: var y=w("[...]") before S, and the two w("[...]") in the x<0 branch of S
  const expM = /"computeProof",\s*\(\)\s*=>\s*([A-Za-z_$][\w$]*)/.exec(cpText);
  const sName = expM && expM[1], expAt = expM ? expM.index : 0;
  const sFn = sName && new RegExp('(?:async\\s+)?function\\s+' + sName + '\\s*\\(').exec(cpText.slice(expAt));
  if (!sFn) throw new Error('computeProof function not found');
  const sAt = expAt + sFn.index;
  const yM = /w\("(\[[0-9,\s-]+\])"\)/.exec(cpText.slice(Math.max(expAt, sAt - 600), sAt));
  const negM = [...cpText.slice(sAt, sAt + 900).matchAll(/w\("(\[[0-9,\s-]+\])"\)/g)].map(m => m[1]);
  if (!yM || negM.length < 2) throw new Error('computeProof programs not found');
  const PF_Y = JSON.parse(yM[1]), PF_N1 = JSON.parse(negM[0]), PF_N2 = JSON.parse(negM[1]);

  // T constants: pfa(index, "value") calls; module-local name comes from the export list, other chunks call ["pfa"]
  const T = [];
  const pfaName = (/"pfa",\s*\(\)\s*=>\s*([A-Za-z_$][\w$]*)/.exec(cpText) || [])[1];
  const pfaCalls = [];
  if (pfaName) for (const m of cpText.matchAll(new RegExp('\\b' + pfaName + '\\(([^,()]+),"([0-9]+)"\\)', 'g'))) pfaCalls.push([m[1], m[2]]);
  for (const t of texts.values()) for (const m of t.matchAll(/\["pfa"\]\)\s*\(\s*([0-9+\-*^() ]+)\s*,\s*"([0-9]+)"\s*\)/g)) pfaCalls.push([m[1], m[2]]);
  for (const [idxExpr, val] of pfaCalls) { try { T[evalNum(idxExpr.trim())] = +val; } catch (e) { } }
  if (T.filter(x => typeof x === 'number').length < 4) throw new Error('computeProof T constants incomplete: ' + JSON.stringify(T));
  console.log('PF_T', JSON.stringify(T));

  // 7. pow constants and piece order from the wasm (validated against the pow export)
  const pc = powConstsFromWasm(wasm, abi, mem, data);
  if (!pc.order) throw new Error('pow piece order not found');
  const tag = Buffer.from(cvKey.slice(0, 16), 'hex');
  const testNonce = 'abcdef0123456789.1790000000.0123456789abcdef';
  const nb = Buffer.from(testNonce), n = 8 + nb.length, inPtr = abi._inPtr;
  for (let i = 0; i < n; i++) mem[inPtr + i] = (i < 8 ? tag[i] : nb[i - 8]) ^ abi.im[i % 8];
  const args = []; args[abi.po[0]] = (n ^ abi.lm) >>> 0; args[abi.po[1]] = 8; args[abi.po[2]] = 0xffffffff;
  const wx = (ex[abi.pow](args[0], args[1], args[2]) ^ abi.rm) >>> 0;
  const rotl = (v, r) => ((v << r) | (v >>> (32 - r))) >>> 0;
  let pow = null;
  for (const cand of pc.tables) {
    for (let c = 0; c <= wx; c++) {
      const t4 = Math.imul(rotl((c ^ cand.XOR) >>> 0, cand.ROT), cand.MUL) >>> 0;
      const ctr = Buffer.from([t4 >>> 24, (t4 >>> 16) & 255, (t4 >>> 8) & 255, t4 & 255]);
      const parts = []; for (const ch of pc.order) parts.push(ch === '0' ? tag : ch === '1' ? nb : ctr);
      const h = crypto.createHash('sha256').update(Buffer.concat(parts)).digest();
      if (h[0] === 0) { if (c === wx) pow = cand; break; }
    }
    if (pow) break;
  }
  if (!pow) throw new Error('pow constants could not be validated against the wasm');
  console.log('PoW constants: xor', pow.XOR, 'rot', pow.ROT, 'mul', pow.MUL, 'order', pc.order);

  // 8. verify sign() in plain JS == wasm sign, using the ABI
  const msg = Buffer.from('GET\n/api/es?id=550&type=movie\n1790000000\n' + cvKey);
  for (let i = 0; i < msg.length; i++) mem[inPtr + i] = msg[i] ^ abi.im[i % 8];
  const lm = (msg.length ^ abi.lm) >>> 0, rnd = 0x12345678;
  ex[abi.sign].apply(null, abi.so ? [rnd, lm] : [lm, rnd]);
  const outPtr = abi._outPtr; const wasmSig = Buffer.alloc(32);
  for (let i = 0; i < 32; i++) wasmSig[i] = mem[outPtr + i] ^ abi.om[i % 8];
  const jsSig = crypto.createHmac('sha256', Buffer.from(sigKey, 'latin1')).update(msg).digest();
  if (!wasmSig.equals(jsSig)) throw new Error('plain HMAC does not match the wasm signer');
  console.log('signer verified against wasm');

  // 9. write src/vivarium.js
  let src = fs.readFileSync(PROVIDER, 'utf8');
  const setConst = (name, value) => {
    const re = new RegExp('(var ' + name + " = ')[^']*(';)");
    if (!re.test(src)) throw new Error('constant ' + name + ' not found in src/vivarium.js');
    src = src.replace(re, (_, a, b) => a + value + b);
  };
  const setJson = (name, value) => {
    const re = new RegExp('(var ' + name + ' = )\\[[^\\]]*\\](;)');
    if (!re.test(src)) throw new Error('constant ' + name + ' not found in src/vivarium.js');
    src = src.replace(re, (_, a, b) => a + JSON.stringify(value).replace(/,/g, ', ') + b);
  };
  const setNum = (name, value) => {
    const re = new RegExp('(var ' + name + ' = )-?\\d+(;)');
    if (!re.test(src)) throw new Error('constant ' + name + ' not found in src/vivarium.js');
    src = src.replace(re, (_, a, b) => a + value + b);
  };
  setConst('VIV_SIG_KEY', sigKey);
  setConst('VIV_CV', cv);
  setConst('VIV_CVKEY', cvKey);
  setNum('VIV_POW_XOR', pow.XOR);
  setNum('VIV_POW_ROT', pow.ROT);
  setNum('VIV_POW_MUL', pow.MUL);
  setConst('VIV_POW_ORDER', pc.order);
  setJson('VIV_PF_T', T);
  setJson('VIV_PF_Y', PF_Y);
  setJson('VIV_PF_N1', PF_N1);
  setJson('VIV_PF_N2', PF_N2);
  fs.writeFileSync(PROVIDER, src);
  console.log('src/vivarium.js updated: VIV_CV=' + cv + ' VIV_CVKEY=' + cvKey.slice(0, 8) + '… VIV_SIG_KEY=' + sigKey.slice(0, 8) + '…');
})().catch(e => { console.error('FAILED:', e.message); process.exit(1); });
