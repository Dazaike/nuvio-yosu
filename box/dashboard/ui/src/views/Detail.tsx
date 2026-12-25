import { Alert } from "@/components/arc/alert/alert";
import { Badge } from "@/components/arc/badge/badge";
import { Button } from "@/components/arc/button/button";
import { CopyButton } from "@/components/arc/copy-button/copy-button";
import { EmptyState } from "@/components/arc/empty-state/empty-state";
import { fmtMs, plural, qCounts, qualityLabel, trunc } from "@/lib/format";
import { editProvider, probe, probeAll, testOne, useStore } from "@/lib/store";
import type { ProbeResult, Row, Stream } from "@/lib/types";
import { Elapsed, StatusBadge } from "./StatusBadge";
import s from "./Detail.module.css";

function probeText(r: ProbeResult): string {
  if (r.error) return "Failed: " + r.error;
  let t = "HTTP " + r.status + " · " + (r.contentType || "no content-type") + (r.contentLength ? " · " + r.contentLength + " B" : "") + " · " + fmtMs(r.ms ?? 0);
  if (r.m3u8) t += " · " + (r.m3u8.valid ? "#EXTM3U ok" : "not a playlist (" + JSON.stringify(r.m3u8.head.slice(0, 60)) + ")") + " · " + r.m3u8.variants + " variants, " + r.m3u8.segments + " segments";
  if (r.note) t += " · " + r.note;
  if (r.finalUrl !== r.url) t += " · redirected to " + trunc(r.finalUrl, 70);
  return (r.ok ? "Playable: " : "Failed: ") + t;
}

function StreamItem({ stream, id, idx }: { stream: Stream; id: string; idx: number }) {
  const sameTitle = stream.title && stream.title !== stream.name;
  return (
    <li className={s.stream}>
      <p className={s.streamTitle}>{stream.name || "(no name)"}{sameTitle ? " · " + stream.title : ""}</p>
      {stream.description ? <p className={s.desc}>{trunc(stream.description, 300)}</p> : null}
      <div className={s.tags}>
        {stream.quality ? <Badge size="sm" tone="info">{qualityLabel(stream.quality)}</Badge> : null}
        {stream.size ? <Badge size="sm">{stream.size}</Badge> : null}
        {stream.needsHeaders && stream.headers
          ? <Badge size="sm" tone="warning">{"headers: " + Object.keys(stream.headers).join(", ")}</Badge>
          : <Badge size="sm">no headers needed</Badge>}
        <Badge size="sm">{plural(stream.subtitles, "subtitle")}</Badge>
      </div>
      <div className={s.url}>
        <code title={stream.url}>{trunc(stream.url, 90)}</code>
        <CopyButton value={stream.url} label={"Copy stream URL"} iconOnly variant="plain" />
        <Button variant="secondary" size="sm" loading={stream.probing} onClick={() => void probe(id, idx)}>Probe stream</Button>
      </div>
      {stream.probe ? <p className={s.probe} data-ok={stream.probe.ok} role="status">{probeText(stream.probe)}</p> : null}
    </li>
  );
}

export function Detail({ row }: { row: Row | undefined }) {
  const hasSettings = useStore(st => (row ? !!st.settings.providers[row.id] : false));
  if (!row) return <EmptyState title="No provider selected" description="Select a provider in the list to see its streams and probe results." />;
  const q = qCounts(row.streams), n = row.streams.length;
  return (
    <article className={s.root} aria-labelledby="detail-title">
      <header className={s.head}>
        <div>
          <h2 id="detail-title" className={s.name}>{row.name}</h2>
          <p className={s.id}>{row.id}{row.types.length ? " · " + row.types.join(", ") : ""}</p>
        </div>
        <StatusBadge st={row.st} />
      </header>
      {row.description ? <p className={s.desc}>{trunc(row.description, 240)}</p> : null}
      <p className={s.facts}>
        <span><Elapsed row={row} /></span>
        {row.st !== "idle" && row.st !== "running" ? <span>{plural(n, "stream")}</span> : null}
        {n ? <span>{q.k4} 4K</span> : null}
        {n ? <span>{q.p1080} 1080p</span> : null}
      </p>
      <div className={s.actions}>
        <Button variant="secondary" size="sm" disabled={row.st === "running"} onClick={() => void testOne(row.id)}>Test provider</Button>
        {n ? <Button variant="secondary" size="sm" disabled={row.streams.some(x => x.probing)} onClick={() => void probeAll(row.id)}>Probe all streams</Button> : null}
        <CopyButton value={row.manifestUrl} label="Copy manifest URL" />
        {hasSettings ? <Button variant="ghost" size="sm" onClick={() => editProvider(row.id)}>Edit settings</Button> : null}
      </div>
      {row.error ? <Alert tone="danger" title="Test failed">{row.error}</Alert> : null}
      {row.cf ? <Alert tone="warning" title="Cloudflare challenge seen">{row.cf}</Alert> : null}
      {n ? <ol className={s.streams} aria-label="Streams">{row.streams.map((st, i) => <StreamItem key={i} stream={st} id={row.id} idx={i} />)}</ol>
        : row.st === "idle" ? <p className={s.muted}>Not tested yet. Press t to test this provider.</p>
        : row.st === "running" ? <p className={s.muted}>Testing</p>
        : !row.error ? <p className={s.muted}>No streams returned.</p> : null}
    </article>
  );
}
