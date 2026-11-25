/**
 * Per-viewer conveniences: light/dark theme and the Team/Mine scope. Stored in localStorage when
 * it is available; everything works without it.
 */
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import type { Scope } from "@/model/inbox";

export type Theme = "light" | "dark";

const read = (key: string): string | null => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};
const write = (key: string, value: string) => {
  try {
    localStorage.setItem(key, value);
  } catch {
    // private mode or blocked storage: keep it for this page only
  }
};

export function initialTheme(): Theme {
  const stored = read("sf.theme");
  if (stored === "light" || stored === "dark") return stored;
  return typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";
}

/** Sets data-theme on <html>: our tokens and the affectUI components both follow it. */
export function applyTheme(theme: Theme) {
  document.documentElement.dataset.theme = theme;
}

type Prefs = {
  theme: Theme;
  setTheme: (t: Theme) => void;
  toggleTheme: () => void;
  scope: Scope;
  setScope: (s: Scope) => void;
};

const PrefsContext = createContext<Prefs | null>(null);

export function PrefsProvider({ children }: { children: ReactNode }) {
  const [theme, setThemeState] = useState<Theme>(initialTheme);
  // §5.10: the Inbox and the board are team-wide, with "mine" as a filter. Team is the default,
  // so a solo user verifying other agents' pull requests sees them without changing anything.
  const [scope, setScopeState] = useState<Scope>(() =>
    read("sf.scope") === "mine" ? "mine" : "team",
  );
  useEffect(() => applyTheme(theme), [theme]);
  const setTheme = useCallback((t: Theme) => {
    setThemeState(t);
    write("sf.theme", t);
  }, []);
  const setScope = useCallback((s: Scope) => {
    setScopeState(s);
    write("sf.scope", s);
  }, []);
  const value = useMemo<Prefs>(
    () => ({
      theme,
      setTheme,
      toggleTheme: () => setTheme(theme === "dark" ? "light" : "dark"),
      scope,
      setScope,
    }),
    [theme, setTheme, scope, setScope],
  );
  return <PrefsContext.Provider value={value}>{children}</PrefsContext.Provider>;
}

export function usePrefs(): Prefs {
  const p = useContext(PrefsContext);
  if (!p) throw new Error("usePrefs outside PrefsProvider");
  return p;
}
