import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { motion, useReducedMotion } from "motion/react";
import { Alert } from "@/components/arc/alert/alert";
import { Button } from "@/components/arc/button/button";
import { Drawer, DrawerContent } from "@/components/arc/drawer/drawer";
import { EmptyState } from "@/components/arc/empty-state/empty-state";
import { Input } from "@/components/arc/input/input";
import { motionTokens } from "@/components/arc/lib/motion-tokens";
import { NumberField } from "@/components/arc/number-field/number-field";
import { SearchField } from "@/components/arc/search-field/search-field";
import SegmentedControl from "@/components/arc/segmented-control/segmented-control";
import { Select } from "@/components/arc/select/select";
import { Skeleton } from "@/components/arc/skeleton/skeleton";
import { Switch } from "@/components/arc/switch/switch";
import { fmtMs, plural, qCounts } from "@/lib/format";
import { useMedia, useTick } from "@/lib/hooks";
import { PRESETS, loadProviders, setTitle, stopBatch, testAll, testOne, useStore } from "@/lib/store";
import type { Row, Status } from "@/lib/types";
import { Detail } from "./Detail";
import { ProviderList } from "./ProviderList";
import s from "./Providers.module.css";

type Filter = "all" | Status;
const CONC = ["1", "2", "4", "8", "12", "16", "99"].map(v => ({ value: v, label: v === "99" ? "All" : v }));

function Summary({ rows }: { rows: Row[] }) {
  const batch = useStore(st => st.batch);
  useTick(!!batch?.active, 250);
  const n = (st: Status) => rows.filter(r => r.st === st).length;
  let k4 = 0, p1080 = 0, all = 0;
  for (const r of rows) { const q = qCounts(r.streams); k4 += q.k4; p1080 += q.p1080; all += r.streams.length; }
  const stat = (label: string, value: number | string, tone?: string) => (
    <div className={s.stat} data-tone={tone}><dt>{label}</dt><dd>{value}</dd></div>
  );
  const elapsed = batch ? fmtMs((batch.active ? Date.now() : batch.endedAt) - batch.startedAt) : "";
  return (
    <section aria-labelledby="summary-h" className={s.summary}>
      <h2 id="summary-h" className="sr-only">Results summary</h2>
      <dl className={s.stats}>
        {stat("ok", n("ok"), "ok")}
        {stat("empty", n("empty"), "empty")}
        {stat("error", n("error"), "error")}
        {stat("running", n("running"))}
        {stat("not tested", n("idle"))}
        {stat("4K streams", k4)}
        {stat("1080p streams", p1080)}
        {stat("all streams", all)}
        {batch ? stat(batch.active ? "run time" : batch.stopped ? "stopped after" : "run time", elapsed) : null}
      </dl>
    </section>
  );
}

export function Providers() {
  const rows = useStore(st => st.rows);
  const title = useStore(st => st.title);
  const loading = useStore(st => st.loading);
  const loaded = useStore(st => st.loaded);
  const loadError = useStore(st => st.loadError);
  const loadedBase = useStore(st => st.loadedBase);
  const batch = useStore(st => st.batch);
  const running = useStore(st => st.running);
  const reduce = useReducedMotion();
  const docked = useMedia("(min-width: 1180px)");

  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [group, setGroup] = useState(() => localStorage.getItem("yosu.group") !== "0");
  const [selectedId, setSelectedId] = useState("");
  const [drawer, setDrawer] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const detailRef = useRef<HTMLDivElement>(null);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rows.filter(r => (filter === "all" || r.st === filter) && (!q || r.name.toLowerCase().includes(q) || r.id.toLowerCase().includes(q)));
  }, [rows, query, filter]);
  // Rows in the order they appear on screen, so j and k follow the grouping.
  const order = useMemo(() => {
    if (!group) return visible;
    return (["running", "error", "empty", "ok", "idle"] as Status[]).flatMap(st => visible.filter(r => r.st === st));
  }, [visible, group]);
  const selected = rows.find(r => r.id === selectedId);

  const counts = useMemo(() => {
    const c: Record<string, number> = { all: rows.length };
    for (const r of rows) c[r.st] = (c[r.st] ?? 0) + 1;
    return c;
  }, [rows]);

  const focusRow = useCallback((id: string) => {
    setSelectedId(id);
    listRef.current?.querySelector<HTMLElement>(`tr[data-id="${CSS.escape(id)}"] button`)?.focus();
  }, []);
  const move = useCallback((d: number) => {
    if (!order.length) return;
    const i = order.findIndex(r => r.id === selectedId);
    const next = order[Math.min(order.length - 1, Math.max(0, i < 0 ? (d > 0 ? 0 : order.length - 1) : i + d))];
    focusRow(next.id);
  }, [order, selectedId, focusRow]);
  const openRow = (id: string) => {
    setSelectedId(id);
    if (docked) detailRef.current?.focus(); else setDrawer(true);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement;
      const typing = t.closest("input, textarea, select, [contenteditable='true'], [role='combobox']");
      if (typing || document.querySelector("[role='dialog'], [role='listbox']")) return;
      if (e.key === "/") { e.preventDefault(); searchRef.current?.focus(); }
      else if (e.key === "j") { e.preventDefault(); move(1); }
      else if (e.key === "k") { e.preventDefault(); move(-1); }
      else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && listRef.current?.contains(t)) { e.preventDefault(); move(e.key === "ArrowDown" ? 1 : -1); }
      else if (e.key === "t" && selectedId) { e.preventDefault(); void testOne(selectedId); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [move, selectedId]);

  const busy = batch?.active || running > 0;
  const toggleGroup = (on: boolean) => { setGroup(on); localStorage.setItem("yosu.group", on ? "1" : "0"); };

  return (
    <div className={s.page}>
      <header className={s.head}>
        <h1 className={s.h1}>Providers</h1>
        <p className={s.sub}>{loadedBase ? plural(rows.length, "provider") + " on " + loadedBase : "No box loaded"}</p>
      </header>

      <section aria-labelledby="run-h" className={s.run}>
        <h2 id="run-h" className="sr-only">Test settings</h2>
        <div className={s.runFields}>
          <div className={s.titleField}>
            <Input label="Title id" value={title.imdb} spellCheck={false} placeholder="tt0816692 or tmdb:37854"
              onChange={e => setTitle({ imdb: e.target.value })} onKeyDown={e => { if (e.key === "Enter") void testAll(); }} />
          </div>
          <div className={s.field}>
            <span className={s.fieldLabel} id="type-l">Type</span>
            <SegmentedControl label="Type" value={title.type} onValueChange={v => setTitle({ type: v === "series" ? "series" : "movie" })}
              options={[{ value: "movie", label: "Movie" }, { value: "series", label: "Series" }]} />
          </div>
          {title.type === "series" ? (
            <>
              <div className={s.num}><NumberField label="Season" size="md" value={title.season} min={0} onValueChange={v => setTitle({ season: v })} /></div>
              <div className={s.num}><NumberField label="Episode" size="md" value={title.episode} min={0} onValueChange={v => setTitle({ episode: v })} /></div>
            </>
          ) : null}
          <div className={s.conc}>
            <Select label="Parallel" value={String(title.conc)} options={CONC} onValueChange={v => setTitle({ conc: +v })} />
          </div>
          <div className={s.runBtns}>
            <Button onClick={() => void testAll()} disabled={!rows.length || busy}>Test all providers</Button>
            <Button variant="secondary" onClick={stopBatch} disabled={!batch?.active}>Stop</Button>
          </div>
        </div>
        <div className={s.presets} role="group" aria-label="Title presets">
          {PRESETS.map(p => (
            <Button key={p.label} variant="ghost" size="sm" title={p.imdb}
              onClick={() => setTitle({ imdb: p.imdb, type: p.type, ...(p.type === "series" ? { season: p.s, episode: p.e } : {}) })}>{p.label}</Button>
          ))}
        </div>
      </section>

      <Summary rows={rows} />

      {loadError ? (
        <Alert tone="danger" title="Providers did not load">
          <p>{loadError}</p>
          <Button variant="secondary" size="sm" onClick={() => void loadProviders()}>Retry load</Button>
        </Alert>
      ) : null}

      <div className={s.work} data-docked={docked || undefined}>
        <section aria-labelledby="list-h" className={s.listCol} aria-busy={loading}>
          <h2 id="list-h" className="sr-only">Provider list</h2>
          <div className={s.toolbar}>
            <div className={s.search}>
              <SearchField ref={searchRef} label="Search providers" value={query} onValueChange={setQuery} placeholder="Search by name or id (press /)"
                onKeyDown={e => { if (e.key === "Escape") { e.currentTarget.blur(); } }} />
            </div>
            <SegmentedControl label="Filter by status" value={filter} onValueChange={v => setFilter(v as Filter)}
              options={([["all", "All"], ["error", "Error"], ["empty", "Empty"], ["ok", "Ok"], ["idle", "Not tested"]] as const).map(([value, label]) => ({
                value, label: label + " " + (counts[value] ?? 0),
              }))} />
            <Switch label="Group by status" checked={group} onCheckedChange={toggleGroup} />
          </div>
          <div ref={listRef}>
            {loading ? <Skeleton label="Loading providers" lines={6} />
              : !rows.length && loaded && !loadError ? <EmptyState title="No providers" description="This box reported no providers. Check the box URL in the left panel and load again." />
              : visible.length === 0 && rows.length ? <EmptyState title="No matching providers" description="Clear the search or the status filter to see every provider."
                action={<Button variant="secondary" onClick={() => { setQuery(""); setFilter("all"); }}>Clear filters</Button>} />
              : rows.length ? <ProviderList rows={visible} group={group} selectedId={selectedId} onOpen={openRow} onFocusRow={setSelectedId} /> : null}
          </div>
        </section>

        {docked ? (
          <motion.aside key="detail" ref={detailRef} tabIndex={-1} className={s.detail} aria-label="Provider detail"
            initial={reduce ? false : { opacity: 0, x: 8 }} animate={{ opacity: 1, x: 0 }} transition={reduce ? { duration: 0 } : motionTokens.spring.smooth}>
            <Detail row={selected} />
          </motion.aside>
        ) : (
          <Drawer open={drawer && !!selected} onOpenChange={setDrawer}>
            <DrawerContent title={selected?.name ?? "Provider"} description={selected?.id}>
              <Detail row={selected} />
            </DrawerContent>
          </Drawer>
        )}
      </div>
    </div>
  );
}
