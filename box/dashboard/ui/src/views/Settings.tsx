import { useEffect, useRef } from "react";
import { Accordion } from "@/components/arc/accordion/accordion";
import { Alert } from "@/components/arc/alert/alert";
import { Badge } from "@/components/arc/badge/badge";
import { Button } from "@/components/arc/button/button";
import { Dialog, DialogClose, DialogContent } from "@/components/arc/dialog/dialog";
import { EmptyState } from "@/components/arc/empty-state/empty-state";
import { Input } from "@/components/arc/input/input";
import { Select } from "@/components/arc/select/select";
import { Skeleton } from "@/components/arc/skeleton/skeleton";
import { Switch } from "@/components/arc/switch/switch";
import { plural } from "@/lib/format";
import {
  GENERIC_FROM, REQUIRED, cancelSwitch, confirmSwitch, cookieIds, cookieStatus, delPending, discardPending, editProvider,
  loadSettings, saveSettings, selectProvider, setOnlyCookie, setPending, testCookieProviders, useStore,
} from "@/lib/store";
import type { Pending, SchemaRow, Saved } from "@/lib/types";
import s from "./Settings.module.css";

const DEFAULT = "__default";
type Tone = "neutral" | "success" | "info" | "warning" | "danger";
const CLS_TONE: Record<string, Tone> = { idle: "neutral", running: "info", ok: "success", empty: "warning", error: "danger" };

function CookieOverview() {
  const providers = useStore(st => st.settings.providers);
  const rows = useStore(st => st.rows);
  const cur = useStore(st => st.settings.cur);
  const running = useStore(st => st.running);
  const ids = cookieIds().sort((a, b) => Number(REQUIRED.has(b)) - Number(REQUIRED.has(a)));
  if (!ids.length) return null;
  return (
    <section aria-labelledby="cookies-h" className={s.section}>
      <div className={s.sectionHead}>
        <h2 id="cookies-h" className={s.h2}>Providers that take a cookie ({ids.length})</h2>
        <Button variant="secondary" size="sm" disabled={running > 0 || !rows.length} onClick={() => void testCookieProviders()}>Test all cookie providers</Button>
      </div>
      <div className={s.tableWrap}>
        <table className={s.table}>
          <thead><tr><th scope="col">Provider</th><th scope="col">Cookie</th><th scope="col">Saved</th><th scope="col">Status from last test</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>
            {ids.map(id => {
              const p = providers[id], first = p.cookieKeys.find(k => p.values[k] !== undefined), sv = first ? p.values[first] : undefined;
              const st = cookieStatus(id, rows, providers);
              const noUa = sv && p.schema.some(r => r.key === "user_agent") && p.values.user_agent === undefined;
              const req = REQUIRED.has(id);
              return (
                <tr key={id} data-current={id === cur || undefined}>
                  <td><span className={s.pname}>{p.name}</span> <span className={s.id}>{id}</span></td>
                  <td><Badge size="sm" tone={req ? "warning" : "neutral"}>{req ? "required" : "optional"}</Badge></td>
                  <td>
                    {sv ? <><code className={s.code}>{sv.masked ? sv.preview + " (" + sv.length + ")" : "saved"}</code>{noUa ? <> <Badge size="sm" tone="warning" title="The cookie only works with the User-Agent of the browser that earned it">no user_agent</Badge></> : null}</>
                      : <span className={req ? s.missing : s.muted}>not set</span>}
                  </td>
                  <td><span title={st.title}><Badge size="sm" dot tone={CLS_TONE[st.cls]}>{st.text}</Badge></span></td>
                  <td className={s.end}><Button variant="ghost" size="sm" aria-label={"Edit " + p.name} onClick={() => editProvider(id)}>Edit</Button></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function Field({ id, r, pending }: { id: string; r: SchemaRow; pending: Pending }) {
  const sv: Saved | undefined = useStore(st => st.settings.providers[id].values[r.key!]);
  const k = r.key!, has = sv !== undefined, inPend = k in pending, cleared = inPend && pending[k] === null;
  const badge = inPend ? <Badge size="sm" tone="warning">{cleared ? "will reset" : "changed"}</Badge> : has ? <Badge size="sm" tone="success">saved</Badge> : null;
  const resetBtn = has || inPend ? (
    <Button variant="ghost" size="sm" title="Remove the saved value so the provider default applies"
      onClick={() => { if (has) setPending(k, null); else delPending(k); }}>{has ? (r.type === "text" ? "Clear" : "Reset") : "Undo"}</Button>
  ) : null;
  const actions = <div className={s.fieldActions}>{badge}{resetBtn}</div>;

  if (r.type === "toggle") {
    const cur = inPend ? (pending[k] === null ? !!r.defaultValue : !!pending[k]) : has ? !!sv.value : !!r.defaultValue;
    return (
      <div className={s.toggleRow}>
        <div className={s.toggleText}>
          <span id={"l_" + k} className={s.label}>{r.label || k}</span>
          {r.description ? <span id={"d_" + k} className={s.desc}>{r.description}</span> : null}
        </div>
        {actions}
        <Switch checked={cur} aria-labelledby={"l_" + k} aria-describedby={r.description ? "d_" + k : undefined} onCheckedChange={v => setPending(k, v)} />
      </div>
    );
  }
  if (r.type === "select") {
    const cur = inPend ? pending[k] : has ? sv.value : null;
    const def = r.defaultValue != null ? (r.options || []).find(o => o.value === r.defaultValue)?.label ?? String(r.defaultValue) : null;
    const options = [{ value: DEFAULT, label: "Default" + (def ? " (" + def + ")" : "") }, ...(r.options || [])];
    return (
      <div className={s.fieldRow}>
        <div className={s.grow}>
          <Select label={r.label || k} description={r.description} options={options} value={cur == null ? DEFAULT : String(cur)}
            onValueChange={v => setPending(k, v === DEFAULT ? null : v)} />
        </div>
        {actions}
      </div>
    );
  }
  const masked = sv?.masked === true;
  const val = inPend ? String(pending[k] ?? "") : has && !sv.masked ? String(sv.value) : "";
  const ph = cleared ? "will be cleared on save" : masked && !inPend && sv ? "saved: " + sv.preview + " (" + sv.length + " chars), type to replace" : r.placeholder || "";
  return (
    <div className={s.fieldRow}>
      <div className={s.grow}>
        <Input label={r.label || k} description={r.description} value={val} placeholder={ph} spellCheck={false} autoComplete="off" disabled={cleared}
          onChange={e => { const v = e.target.value; if (v === "" && (masked || !has)) delPending(k); else setPending(k, v); }} />
      </div>
      {actions}
    </div>
  );
}

function Rows({ id, rows, pending }: { id: string; rows: SchemaRow[]; pending: Pending }) {
  return <>{rows.map((r, i) => r.type === "header" ? <h3 key={i} className={s.h3}>{r.label}</h3>
    : r.type === "info" ? <p key={i} className={s.hint}>{r.label}</p>
    : r.key ? <Field key={r.key} id={id} r={r} pending={pending} /> : null)}</>;
}

function Editor() {
  const st = useStore(x => x.settings);
  const rows = useStore(x => x.rows);
  const p = st.providers[st.cur];
  const n = Object.keys(st.pending).length;
  const ids = Object.keys(st.providers).filter(id => !st.onlyCookie || st.providers[id].cookieKeys.length);
  const options = ids.map(id => {
    const q = st.providers[id], need = q.cookieKeys.length ? (REQUIRED.has(id) ? "cookie required" : "cookie optional") : "";
    return { value: id, label: q.name + " (" + id + ")" + (need ? " · " + need : "") + (Object.keys(q.values).length ? " · saved values" : "") };
  });
  const anchor = useRef<HTMLElement>(null);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    anchor.current?.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
  }, [st.jump]);

  const gi = p ? p.schema.findIndex(r => r.type === "header" && GENERIC_FROM.test(String(r.label))) : -1;
  const own = p ? (gi < 0 ? p.schema : p.schema.slice(0, gi)) : [], gen = p && gi >= 0 ? p.schema.slice(gi) : [];
  const genSet = gen.filter(r => r.key && (p!.values[r.key] !== undefined || r.key in st.pending)).length;
  const row = rows.find(r => r.id === st.cur);

  return (
    <section aria-labelledby="edit-h" className={s.section} ref={anchor}>
      <h2 id="edit-h" className={s.h2}>Edit provider settings</h2>
      <div className={s.picker}>
        <div className={s.pickSelect}>
          <Select label="Provider" value={st.cur} options={options} onValueChange={v => selectProvider(v)} />
        </div>
        <Switch label="Only providers that need a cookie" checked={st.onlyCookie} onCheckedChange={setOnlyCookie} />
      </div>
      {p ? (
        <div className={s.form}>
          {p.cookieKeys.length ? (
            <p className={s.hint}>
              {REQUIRED.has(st.cur) ? "Cookie required: without it this provider returns no streams. " : "Cookie optional: only needed if Cloudflare blocks the site. "}
              Solve the challenge in a browser, then copy both cf_clearance and user_agent from that same browser (extension: plugins/yosu-plugin/tools/cf-cookie-copier). The cookie only works with the User-Agent and the IP that earned it, so use a browser on this machine's network.
            </p>
          ) : null}
          <Rows id={st.cur} rows={own} pending={st.pending} />
          {gen.length ? (
            <div className={s.generic} key={st.cur}>
              <Accordion defaultOpen={-1} items={[{ title: "Filters and display", content: (
                <div className={s.form}>
                  <p className={s.hint}>{genSet ? plural(genSet, "value") + " set" : "No values set, provider defaults apply"}</p>
                  <Rows id={st.cur} rows={gen} pending={st.pending} />
                </div>
              ) }]} />
            </div>
          ) : null}
          <div className={s.saveBar}>
            <Button loading={st.saving} disabled={!n} onClick={() => void saveSettings(false)}>Save changes</Button>
            <Button variant="secondary" disabled={!n || st.saving} onClick={() => void saveSettings(true)}>Save and test</Button>
            <Button variant="ghost" disabled={!n || st.saving} onClick={discardPending}>Discard changes</Button>
            <span className={s.msg} role="status" data-cls={n ? "empty" : st.msg.cls}>{n ? plural(n, "unsaved change") : st.msg.text}</span>
          </div>
          {row && row.st !== "idle" ? <p className={s.muted}>Last test of {p.name}: {row.st === "running" ? "running" : row.st + ", " + plural(row.streams.length, "stream")}{row.stale ? " (saved since, test again)" : ""}.</p> : null}
        </div>
      ) : null}
    </section>
  );
}

export function Settings() {
  const loadError = useStore(st => st.settings.loadError);
  const loading = useStore(st => st.loading || st.settings.busy);
  const hasProviders = useStore(st => Object.keys(st.settings.providers).length > 0);
  const sw = useStore(st => st.settings.confirmSwitch);
  const cur = useStore(st => st.settings.cur);
  return (
    <div className={s.page}>
      <header className={s.head}>
        <h1 className={s.h1}>Provider settings</h1>
        <p className={s.sub}>Saved to the box config (providers.&lt;id&gt;) and used by the next request, no restart. Only works with a box running on this machine. Saved cookies are never shown, only a short preview. Leave a field empty to keep its saved value.</p>
      </header>
      {loadError ? <Alert tone="danger" title="Settings did not load"><p>{loadError}</p><Button variant="secondary" size="sm" onClick={() => void loadSettings()}>Retry load</Button></Alert> : null}
      {loading && !hasProviders ? <Skeleton label="Loading settings" lines={5} /> : null}
      {!loadError && !loading && !hasProviders ? <EmptyState title="No settings loaded" description="Load a box in the left panel to edit its provider settings." /> : null}
      {hasProviders ? <><CookieOverview /><Editor /></> : null}
      <Dialog open={!!sw} onOpenChange={o => { if (!o) cancelSwitch(); }}>
        <DialogContent title="Discard unsaved changes?" description={"Your edits to " + cur + " are lost if you switch provider."}>
          <div className={s.dialogBtns}>
            <DialogClose asChild><Button variant="secondary">Keep editing</Button></DialogClose>
            <Button variant="danger" onClick={confirmSwitch}>Discard changes</Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
