import { Badge, type BadgeTone } from "@/components/arc/badge/badge";
import { fmtMs } from "@/lib/format";
import { useTick } from "@/lib/hooks";
import type { Row, Status } from "@/lib/types";

const TONE: Record<Status, BadgeTone> = { idle: "neutral", running: "info", ok: "success", empty: "warning", error: "danger" };
export const STATUS_LABEL: Record<Status, string> = { idle: "not tested", running: "running", ok: "ok", empty: "empty", error: "error" };

export function StatusBadge({ st }: { st: Status }) {
  return <Badge tone={TONE[st]} dot size="sm">{STATUS_LABEL[st]}</Badge>;
}

/** Elapsed time of a running test, final time otherwise. */
export function Elapsed({ row }: { row: Pick<Row, "st" | "t0" | "ms"> }) {
  useTick(row.st === "running");
  if (row.st === "idle") return null;
  return <>{fmtMs(row.st === "running" ? Date.now() - row.t0 : row.ms)}</>;
}
