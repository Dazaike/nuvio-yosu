import { useEffect, useState, useSyncExternalStore } from "react";

export function useMedia(query: string): boolean {
  return useSyncExternalStore(
    cb => { const m = matchMedia(query); m.addEventListener("change", cb); return () => m.removeEventListener("change", cb); },
    () => matchMedia(query).matches,
  );
}

/** Re-renders on an interval while `active`; used for live elapsed times. */
export function useTick(active: boolean, ms = 200) {
  const [, setN] = useState(0);
  useEffect(() => {
    if (!active) return;
    const i = setInterval(() => setN(n => n + 1), ms);
    return () => clearInterval(i);
  }, [active, ms]);
}
