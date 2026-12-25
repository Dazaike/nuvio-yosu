import { memo } from "react";
import { Button } from "@/components/arc/button/button";
import { plural, qCounts, trunc } from "@/lib/format";
import { testOne } from "@/lib/store";
import type { Row, Status } from "@/lib/types";
import { Elapsed, StatusBadge, STATUS_LABEL } from "./StatusBadge";
import s from "./ProviderList.module.css";

const GROUP_ORDER: Status[] = ["running", "error", "empty", "ok", "idle"];

interface Props {
  rows: Row[];
  group: boolean;
  selectedId: string;
  onOpen: (id: string) => void;
  onFocusRow: (id: string) => void;
}

const RowView = memo(function RowView({ row, selected, onOpen, onFocusRow }: { row: Row; selected: boolean; onOpen: (id: string) => void; onFocusRow: (id: string) => void }) {
  const q = qCounts(row.streams), n = row.streams.length;
  const note = row.st === "error" ? row.error : row.cf ? "Cloudflare challenge" : "";
  return (
    <tr className={s.row} data-id={row.id} data-selected={selected || undefined}>
      <td className={s.status}><StatusBadge st={row.st} /></td>
      <td className={s.name}>
        <button type="button" className={s.pick} aria-current={selected || undefined} onClick={() => onOpen(row.id)} onFocus={() => onFocusRow(row.id)}>
          <span className={s.title}>{row.name}</span>
          <span className={s.id}>{row.id}</span>
        </button>
        {note ? <span className={s.note} title={note}>{trunc(note, 90)}</span> : null}
      </td>
      <td className={s.num}>{row.st === "idle" || row.st === "running" ? "" : <><span className="sr-only">{plural(n, "stream")}</span><span aria-hidden="true">{n}</span></>}</td>
      <td className={`${s.num} ${s.quality}`}>{n ? q.k4 : ""}</td>
      <td className={`${s.num} ${s.quality}`}>{n ? q.p1080 : ""}</td>
      <td className={s.num}><Elapsed row={row} /></td>
      <td className={s.act}><Button variant="ghost" size="sm" disabled={row.st === "running"} onClick={() => void testOne(row.id)} aria-label={"Test " + row.name}>Test</Button></td>
    </tr>
  );
});

export function ProviderList({ rows, group, selectedId, onOpen, onFocusRow }: Props) {
  const groups = group
    ? GROUP_ORDER.map(st => ({ st, rows: rows.filter(r => r.st === st) })).filter(g => g.rows.length)
    : [{ st: null, rows }];
  return (
    <div className={s.wrap}>
      <table className={s.table}>
        <caption className="sr-only">Providers, {plural(rows.length, "row")}</caption>
        <thead>
          <tr>
            <th scope="col">Status</th>
            <th scope="col">Provider</th>
            <th scope="col" className={s.num}>Streams</th>
            <th scope="col" className={`${s.num} ${s.quality}`}>4K</th>
            <th scope="col" className={`${s.num} ${s.quality}`}>1080p</th>
            <th scope="col" className={s.num}>Time</th>
            <th scope="col"><span className="sr-only">Actions</span></th>
          </tr>
        </thead>
        {groups.map(g => (
          <tbody key={g.st ?? "all"}>
            {g.st ? <tr className={s.groupRow}><th scope="rowgroup" colSpan={7}>{STATUS_LABEL[g.st]} <span className={s.count}>{g.rows.length}</span></th></tr> : null}
            {g.rows.map(r => <RowView key={r.id} row={r} selected={r.id === selectedId} onOpen={onOpen} onFocusRow={onFocusRow} />)}
          </tbody>
        ))}
      </table>
    </div>
  );
}
