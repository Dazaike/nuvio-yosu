import { CopyButton } from "@/components/arc/copy-button/copy-button";
import { EmptyState } from "@/components/arc/empty-state/empty-state";
import { useStore } from "@/lib/store";
import s from "./Manifests.module.css";

export function Manifests() {
  const rows = useStore(st => st.rows);
  const all = rows.map(r => r.name.padEnd(14) + " " + r.manifestUrl).join("\n");
  return (
    <div className={s.page}>
      <header className={s.head}>
        <h1 className={s.h1}>Manifest URLs ({rows.length})</h1>
        {rows.length ? <CopyButton value={all} label="Copy all" /> : null}
      </header>
      {rows.length ? (
        <div className={s.wrap}>
          <table className={s.table}>
            <thead><tr><th scope="col">Provider</th><th scope="col">Manifest URL</th><th scope="col"><span className="sr-only">Copy</span></th></tr></thead>
            <tbody>
              {rows.map(r => (
                <tr key={r.id}>
                  <td className={s.name}>{r.name}</td>
                  <td><code className={s.url}>{r.manifestUrl}</code></td>
                  <td className={s.end}><CopyButton value={r.manifestUrl} label={"Copy manifest URL of " + r.name} iconOnly variant="plain" /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : <EmptyState title="No manifest URLs yet" description="Load a box in the left panel to list the manifest URL of each provider." />}
    </div>
  );
}
