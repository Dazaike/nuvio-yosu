import { useSyncExternalStore } from "react";
import type { Pending, ProbeResult, ProviderInfo, Row, SettingsProvider, Status, Stream } from "./types";
import { fmtMs, plural } from "./format";

// ---- constants carried over from the first dashboard ---------------------------------------------------------------------------
/** These return 0 streams ("Cloudflare challenge / cf_clearance missing") without their cookie, token or session; any other cookie provider is optional. */
export const REQUIRED = new Set(["popcornmovies", "nepu", "cinelite", "reelby", "koddo"]);
const COOKIE_KEY = /cookie|clearance|^sid$|token_url/i;
export const GENERIC_FROM = /^resolutions to show$/i;
export const LOCAL_BOX = "http://127.0.0.1:7861";
export const PRESETS = [
  { label: "Interstellar", imdb: "tt0816692", type: "movie" as const },
  { label: "Breaking Bad S1E1", imdb: "tt0903747", type: "series" as const, s: 1, e: 1 },
  { label: "Anime tmdb:37854 S1E1", imdb: "tmdb:37854", type: "series" as const, s: 1, e: 1 },
  { label: "Fight Club", imdb: "tt0137523", type: "movie" as const },
  { label: "Spider-Man: Brand New Day", imdb: "tt22084616", type: "movie" as const },
];

// ---- state ---------------------------------------------------------------------------------------------------------------------
const VIEWS = ["providers", "settings", "manifests"] as const;
export type View = (typeof VIEWS)[number];
export interface Title { imdb: string; type: "movie" | "series"; season: number; episode: number; conc: number }
export interface Batch { active: boolean; stopped: boolean; startedAt: number; endedAt: number }
export interface Settings {
  providers: Record<string, SettingsProvider>;
  pending: Pending;
  cur: string;
  onlyCookie: boolean;
  msg: { text: string; cls: "idle" | "ok" | "error" | "empty" };
  saving: boolean;
  /** True while /api/settings is loading. */
  busy: boolean;
  loadError: string;
  /** A provider switch waiting for the user to confirm discarding unsaved changes. */
  confirmSwitch: { id: string; onlyCookie?: boolean } | null;
  /** Bumped when the editor should be scrolled into view. */
  jump: number;
}
export interface State {
  view: View;
  defaultBase: string;
  base: string;
  loadedBase: string;
  loading: boolean;
  loaded: boolean;
  loadError: string;
  rows: Row[];
  title: Title;
  running: number;
  batch: Batch | null;
  announce: string;
  settings: Settings;
}

const ls = {
  get: (k: string) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* storage unavailable */ } },
};
const num = (v: string | null, d: number) => { const n = parseInt(v ?? "", 10); return n >= 0 ? n : d; };

function init(): State {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="yosu-default-base"]')?.content ?? "";
  const defaultBase = meta && !meta.startsWith("__") ? meta : LOCAL_BOX;
  return {
    view: (VIEWS.find(v => v === location.hash.slice(1)) ?? "providers") as View,
    defaultBase,
    base: ls.get("yosu.base") || defaultBase,
    loadedBase: "",
    loading: true,
    loaded: false,
    loadError: "",
    rows: [],
    title: {
      imdb: ls.get("yosu.imdb") || "tt0816692",
      type: ls.get("yosu.type") === "series" ? "series" : "movie",
      season: num(ls.get("yosu.s"), 1),
      episode: num(ls.get("yosu.e"), 1),
      conc: num(ls.get("yosu.conc"), 4) || 4,
    },
    running: 0,
    batch: null,
    announce: "",
    settings: {
      providers: {}, pending: {}, cur: "", onlyCookie: ls.get("yosu.sonly") === "1", msg: { text: "", cls: "idle" },
      saving: false, busy: false, loadError: "", confirmSwitch: null, jump: 0,
    },
  };
}

let state: State = init();
const subs = new Set<() => void>();
const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };
function set(p: Partial<State> | ((s: State) => Partial<State>)) {
  state = { ...state, ...(typeof p === "function" ? p(state) : p) };
  subs.forEach(f => f());
}
const setSettings = (p: Partial<Settings> | ((s: Settings) => Partial<Settings>)) =>
  set(s => ({ settings: { ...s.settings, ...(typeof p === "function" ? p(s.settings) : p) } }));

export const getState = () => state;
export function useStore<T>(sel: (s: State) => T): T {
  return useSyncExternalStore(subscribe, () => sel(state));
}
const announce = (announce: string) => set({ announce });

export function setView(view: View) {
  history.replaceState(null, "", "#" + view);
  set({ view });
}

// ---- title inputs --------------------------------------------------------------------------------------------------------------
export function setTitle(p: Partial<Title>) {
  const title = { ...state.title, ...p };
  ls.set("yosu.imdb", title.imdb); ls.set("yosu.type", title.type);
  ls.set("yosu.s", String(title.season)); ls.set("yosu.e", String(title.episode)); ls.set("yosu.conc", String(title.conc));
  set({ title });
}
export const setBase = (base: string) => set({ base });

function titleQuery(): URLSearchParams {
  const t = state.title;
  const q = new URLSearchParams({ base: state.loadedBase, type: t.type, imdb: t.imdb.trim() });
  if (t.type === "series") { q.set("season", String(t.season)); q.set("episode", String(t.episode)); }
  return q;
}

// ---- providers -----------------------------------------------------------------------------------------------------------------
async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, init);
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || "HTTP " + r.status);
  return j as T;
}

export async function loadProviders(base = state.base) {
  const b = base.trim().replace(/\/+$/, "");
  ls.set("yosu.base", b);
  set({ base: b, loadedBase: b, loading: true, loadError: "", rows: [], batch: null });
  try {
    const j = await fetchJson<{ base: string; providers: ProviderInfo[] }>("/api/providers?base=" + encodeURIComponent(b));
    const rows: Row[] = j.providers.map(p => ({ ...p, st: "idle", ms: 0, t0: 0, streams: [], error: "", cf: "", stale: false, run: 0 }));
    set({ base: j.base, loadedBase: j.base, rows, loading: false, loaded: true, announce: plural(rows.length, "provider") + " loaded" });
  } catch (e) {
    set({ loading: false, loaded: true, loadError: "Cannot load providers from " + b + ": " + msgOf(e) });
  }
  void loadSettings();
}
const msgOf = (e: unknown) => String((e as Error)?.message ?? e);

function patchRow(id: string, f: (r: Row) => Partial<Row>, run?: number) {
  set(s => ({ rows: s.rows.map(r => (r.id === id && (run === undefined || r.run === run) ? { ...r, ...f(r) } : r)) }));
}
function patchStream(id: string, run: number, idx: number, f: (s: Stream) => Partial<Stream>) {
  patchRow(id, r => ({ streams: r.streams.map((s, i) => (i === idx ? { ...s, ...f(s) } : s)) }), run);
}

let runCounter = 0;
export async function testOne(id: string) {
  const row = state.rows.find(r => r.id === id);
  if (!row || row.st === "running") return;
  const run = ++runCounter, t0 = Date.now(), base = state.loadedBase;
  patchRow(id, () => ({ st: "running", t0, ms: 0, error: "", streams: [], cf: "", stale: false, run }));
  set(s => ({ running: s.running + 1 }));
  let result: Partial<Row>;
  try {
    const q = titleQuery(); q.set("id", id); q.set("logs", "1");
    const j = await fetchJson<{ ok: boolean; ms: number; streams: Stream[]; error?: string; cf?: string }>("/api/test?" + q);
    result = { ms: j.ms, streams: j.streams, error: j.error || "", cf: j.cf || "", stale: false, st: !j.ok ? "error" : j.streams.length ? "ok" : "empty" };
  } catch (e) {
    result = { ms: Date.now() - t0, st: "error", error: msgOf(e) };
  }
  if (state.loadedBase === base) patchRow(id, () => result, run);
  set(s => ({ running: s.running - 1 }));
  if (!state.batch?.active) {
    const n = result.streams?.length ?? 0;
    announce(`${row.name}: ${result.st}${result.st === "error" ? ", " + result.error : ", " + plural(n, "stream")}, ${fmtMs(result.ms ?? 0)}`);
  }
}

const countBy = (rows: Row[], st: Status) => rows.filter(r => r.st === st).length;

export async function testAll() {
  const s0 = state;
  if (s0.batch?.active || !s0.rows.length || s0.running > 0) return;
  const startedAt = Date.now();
  set(s => ({
    batch: { active: true, stopped: false, startedAt, endedAt: 0 },
    rows: s.rows.map(r => ({ ...r, st: "idle", streams: [], error: "", cf: "", ms: 0 })),
    announce: "Testing " + plural(s.rows.length, "provider"),
  }));
  const queue = state.rows.map(r => r.id);
  await Promise.all(Array.from({ length: state.title.conc }, async () => {
    while (queue.length && !state.batch?.stopped) await testOne(queue.shift()!);
  }));
  const stopped = !!state.batch?.stopped;
  set(s => ({ batch: { ...s.batch!, active: false, endedAt: Date.now() } }));
  const r = state.rows;
  announce(`${stopped ? "Stopped" : "Done"}: ${countBy(r, "ok")} ok, ${countBy(r, "empty")} empty, ${countBy(r, "error")} error, ${fmtMs(Date.now() - startedAt)}`);
}
export const stopBatch = () => set(s => (s.batch?.active ? { batch: { ...s.batch, stopped: true } } : {}));

export async function testCookieProviders() {
  const q = cookieIds().filter(id => state.rows.some(r => r.id === id));
  await Promise.all(Array.from({ length: 2 }, async () => { while (q.length) await testOne(q.shift()!); }));
}

// ---- stream probe --------------------------------------------------------------------------------------------------------------
export async function probe(id: string, idx: number) {
  const row = state.rows.find(r => r.id === id), s = row?.streams[idx];
  if (!row || !s) return;
  const run = row.run;
  patchStream(id, run, idx, () => ({ probing: true }));
  let result: ProbeResult;
  try {
    const r = await fetch("/api/probe", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url: s.url, headers: s.headers || {} }) });
    const j = await r.json();
    result = r.ok ? j : { ok: false, error: j.error || "HTTP " + r.status, url: s.url, finalUrl: s.url };
  } catch (e) {
    result = { ok: false, error: msgOf(e), url: s.url, finalUrl: s.url };
  }
  patchStream(id, run, idx, () => ({ probing: false, probe: result }));
}
export async function probeAll(id: string) {
  const row = state.rows.find(r => r.id === id);
  if (!row) return;
  const q = row.streams.map((_, i) => i);
  await Promise.all(Array.from({ length: 3 }, async () => { while (q.length) await probe(id, q.shift()!); }));
  const done = state.rows.find(r => r.id === id)?.streams ?? [];
  announce(`Probe of ${row.name}: ${done.filter(s => s.probe?.ok).length} of ${done.length} streams playable`);
}

// ---- provider settings ---------------------------------------------------------------------------------------------------------
export const savedOf = (id: string, k: string) => state.settings.providers[id]?.values[k];
export const cookieIds = () => Object.keys(state.settings.providers).filter(id => state.settings.providers[id].cookieKeys.length);
export const setSMsg = (text: string, cls: Settings["msg"]["cls"] = "idle") => setSettings({ msg: { text, cls } });

export async function loadSettings() {
  setSettings({ busy: true, msg: { text: "", cls: "idle" } });
  try {
    const j = await fetchJson<{ providers: Record<string, SettingsProvider> }>("/api/settings?base=" + encodeURIComponent(state.loadedBase));
    const providers = j.providers;
    for (const p of Object.values(providers)) p.cookieKeys = p.schema.filter(r => r.key && r.type === "text" && COOKIE_KEY.test(r.key)).map(r => r.key!);
    setSettings(s => {
      const ids = Object.keys(providers), want = ls.get("yosu.sprov") ?? "";
      let cur = ids.includes(s.cur) ? s.cur : ids.includes(want) ? want : ids[0] || "";
      if (s.onlyCookie && providers[cur] && !providers[cur].cookieKeys.length) cur = ids.find(id => providers[id].cookieKeys.length) || cur;
      return { providers, pending: {}, cur, loadError: "", busy: false };
    });
  } catch (e) {
    setSettings({ providers: {}, cur: "", pending: {}, busy: false, loadError: "Settings unavailable: " + msgOf(e) });
  }
}

function applySelect(id: string, onlyCookie?: boolean) {
  ls.set("yosu.sprov", id);
  if (onlyCookie !== undefined) ls.set("yosu.sonly", onlyCookie ? "1" : "0");
  setSettings(s => ({ cur: id, pending: {}, confirmSwitch: null, msg: { text: "", cls: "idle" }, ...(onlyCookie === undefined ? {} : { onlyCookie }) }));
}
/** Switching provider with unsaved edits asks first (the dialog calls confirmSwitch / cancelSwitch). */
export function selectProvider(id: string, onlyCookie?: boolean) {
  const s = state.settings;
  if (id === s.cur) { if (onlyCookie !== undefined) { ls.set("yosu.sonly", onlyCookie ? "1" : "0"); setSettings({ onlyCookie }); } return; }
  if (Object.keys(s.pending).length) setSettings({ confirmSwitch: { id, onlyCookie } });
  else applySelect(id, onlyCookie);
}
export const confirmSwitch = () => { const c = state.settings.confirmSwitch; if (c) applySelect(c.id, c.onlyCookie); };
export const cancelSwitch = () => setSettings({ confirmSwitch: null });
export function setOnlyCookie(on: boolean) {
  const s = state.settings, p = s.providers[s.cur];
  if (on && p && !p.cookieKeys.length) selectProvider(cookieIds()[0] || s.cur, true);
  else { ls.set("yosu.sonly", on ? "1" : "0"); setSettings({ onlyCookie: on }); }
}
export function editProvider(id: string) {
  setView("settings");
  selectProvider(id);
  setSettings(s => ({ jump: s.jump + 1 }));
}
export const setPending = (k: string, v: string | boolean | null) => setSettings(s => ({ pending: { ...s.pending, [k]: v } }));
export const delPending = (k: string) => setSettings(s => { const pending = { ...s.pending }; delete pending[k]; return { pending }; });
export const discardPending = () => setSettings({ pending: {}, msg: { text: "", cls: "idle" } });

export async function saveSettings(thenTest: boolean) {
  const { cur: id, pending: set_ } = state.settings;
  if (!id || !Object.keys(set_).length) return;
  setSettings({ saving: true, msg: { text: "Saving", cls: "idle" } });
  try {
    const j = await fetchJson<{ values: SettingsProvider["values"] }>("/api/settings?base=" + encodeURIComponent(state.loadedBase), {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, set: set_ }),
    });
    setSettings(s => ({
      providers: { ...s.providers, [id]: { ...s.providers[id], values: j.values } },
      pending: {}, saving: false, msg: { text: "Saved. The next request to " + id + " uses it.", cls: "ok" },
    }));
    const row = state.rows.find(r => r.id === id);
    if (row && row.st !== "running" && row.st !== "idle") patchRow(id, () => ({ stale: true }));
    if (thenTest && row) void testOne(id);
  } catch (e) {
    setSettings({ saving: false, msg: { text: "Save failed: " + msgOf(e), cls: "error" } });
  }
}

/** Status of one cookie provider: what is saved plus what the last real test said. */
export function cookieStatus(id: string, rows: Row[], providers: Settings["providers"]): { cls: "idle" | "running" | "empty" | "ok" | "error"; text: string; title?: string } {
  const p = providers[id], c = rows.find(r => r.id === id);
  const saved = p.cookieKeys.some(k => p.values[k] !== undefined);
  if (!c || c.st === "idle") return { cls: "idle", text: "not tested" };
  if (c.st === "running") return { cls: "running", text: "testing" };
  if (c.stale) return { cls: "empty", text: "saved, test again" };
  const n = c.streams.length;
  if (n) return { cls: "ok", text: "working (" + plural(n, "stream") + ")" };
  if (c.cf) return saved ? { cls: "error", text: "cookie rejected (Cloudflare challenge)", title: c.cf } : { cls: "error", text: "blocked by Cloudflare, cookie needed", title: c.cf };
  if (c.st === "error") return { cls: "error", text: "error", title: c.error };
  return saved ? { cls: "empty", text: "no streams (cookie saved)" } : { cls: "empty", text: REQUIRED.has(id) ? "no streams, cookie not set" : "no streams" };
}
