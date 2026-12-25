import { useEffect, useState } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { Button } from "@/components/arc/button/button";
import { Input } from "@/components/arc/input/input";
import { motionTokens } from "@/components/arc/lib/motion-tokens";
import { ThemeSwitch, type Theme } from "@/components/arc/theme-switch/theme-switch";
import { LOCAL_BOX, loadProviders, setBase, setView, useStore, type View } from "@/lib/store";
import { Manifests } from "./views/Manifests";
import { Providers } from "./views/Providers";
import { Settings } from "./views/Settings";
import s from "./App.module.css";

const NAV: { id: View; label: string }[] = [
  { id: "providers", label: "Providers" },
  { id: "settings", label: "Settings" },
  { id: "manifests", label: "Manifest URLs" },
];

function useTheme() {
  const [theme, setTheme] = useState<Theme>(() => (document.documentElement.dataset.theme === "dark" ? "dark" : "light"));
  useEffect(() => {
    const m = matchMedia("(prefers-color-scheme: dark)");
    const follow = () => {
      if (localStorage.getItem("yosu.theme")) return;
      const t: Theme = m.matches ? "dark" : "light";
      document.documentElement.dataset.theme = t; setTheme(t);
    };
    m.addEventListener("change", follow);
    return () => m.removeEventListener("change", follow);
  }, []);
  const change = (next: Theme) => {
    localStorage.setItem("yosu.theme", next);
    document.documentElement.dataset.theme = next; setTheme(next);
  };
  return [theme, change] as const;
}

export function App() {
  const view = useStore(st => st.view);
  const base = useStore(st => st.base);
  const defaultBase = useStore(st => st.defaultBase);
  const loading = useStore(st => st.loading);
  const announce = useStore(st => st.announce);
  const nProviders = useStore(st => st.rows.length);
  const reduce = useReducedMotion();
  const [theme, changeTheme] = useTheme();

  useEffect(() => { void loadProviders(); }, []);

  return (
    <div className={s.app}>
      <a className={s.skip} href="#main">Skip to content</a>
      <aside className={s.rail} aria-label="Box and navigation">
        <p className={s.brand}>Yosu dashboard</p>
        <nav aria-label="Views" className={s.nav}>
          {NAV.map(n => (
            <button key={n.id} type="button" className={s.navItem} aria-current={view === n.id ? "page" : undefined} onClick={() => setView(n.id)}>
              <span>{n.label}</span>
              {n.id !== "settings" ? <span className={s.navCount}>{nProviders || ""}</span> : null}
            </button>
          ))}
        </nav>
        <section className={s.box} aria-labelledby="box-h">
          <h2 id="box-h" className={s.boxH}>Box</h2>
          <form onSubmit={e => { e.preventDefault(); void loadProviders(base); }} className={s.boxForm}>
            <Input label="Box URL" value={base} spellCheck={false} onChange={e => setBase(e.target.value)} />
            <Button type="submit" variant="secondary" loading={loading}>Load providers</Button>
          </form>
          <div className={s.presets} role="group" aria-label="Box presets">
            <Button variant="ghost" size="sm" title={LOCAL_BOX} onClick={() => void loadProviders(LOCAL_BOX)}>Local</Button>
            {defaultBase !== LOCAL_BOX ? <Button variant="ghost" size="sm" title={defaultBase} onClick={() => void loadProviders(defaultBase)}>Default</Button> : null}
          </div>
        </section>
        <footer className={s.foot}>
          <dl className={s.keys}>
            <div><dt><kbd>j</kbd> <kbd>k</kbd></dt><dd>Move through providers</dd></div>
            <div><dt><kbd>Enter</kbd></dt><dd>Open the provider</dd></div>
            <div><dt><kbd>t</kbd></dt><dd>Test the selected provider</dd></div>
            <div><dt><kbd>/</kbd></dt><dd>Search providers</dd></div>
          </dl>
          <ThemeSwitch theme={theme} variant="rise" iconOnly onThemeChange={next => changeTheme(next)} />
        </footer>
      </aside>
      <main id="main" className={s.main} tabIndex={-1}>
        <AnimatePresence mode="wait" initial={false}>
          <motion.div key={view} initial={reduce ? false : { opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, transition: { duration: reduce ? 0 : motionTokens.duration.instant } }}
            transition={reduce ? { duration: 0 } : { duration: motionTokens.duration.standard, ease: [...motionTokens.ease.enter] }}>
            {view === "providers" ? <Providers /> : view === "settings" ? <Settings /> : <Manifests />}
          </motion.div>
        </AnimatePresence>
      </main>
      <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">{announce}</div>
    </div>
  );
}
