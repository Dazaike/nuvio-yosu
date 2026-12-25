export const fmtMs = (ms: number) => (ms < 1000 ? Math.round(ms) + " ms" : (ms / 1000).toFixed(1) + " s");
export const trunc = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
export const plural = (n: number, one: string, many = one + "s") => n + " " + (n === 1 ? one : many);
export const qualityLabel = (q: string) => (q === "2160p" ? "4K" : q);
export function qCounts(streams: { quality: string }[]) {
  let k4 = 0, p1080 = 0;
  for (const s of streams) { if (s.quality === "2160p") k4++; else if (s.quality === "1080p") p1080++; }
  return { k4, p1080 };
}
