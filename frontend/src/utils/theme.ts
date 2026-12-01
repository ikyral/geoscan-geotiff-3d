export type Theme = "dark" | "light";

export const THEME_STORAGE_KEY = "geoscan-theme";

/** The system preference; light when it cannot be read (no matchMedia, old browser). */
function systemTheme(): Theme {
  try {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  } catch {
    return "light";
  }
}

/** A saved choice wins; otherwise the system preference. Mirrored in the script of index.html. */
export function initialTheme(): Theme {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === "light" || saved === "dark") return saved;
  } catch {
    // Storage is blocked (private mode, sandboxed preview): the system preference still works.
  }
  return systemTheme();
}

/** `remember: false` on start: only an explicit choice of the viewer is stored. */
export function applyTheme(theme: Theme, { remember = true }: { remember?: boolean } = {}): void {
  document.documentElement.dataset.theme = theme;
  if (!remember) return;
  try {
    localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Not remembered across reloads, but the switch itself still applies.
  }
}
