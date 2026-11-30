export type Theme = "dark" | "light";

export const THEME_STORAGE_KEY = "geoscan-theme";

/** Dark by default: the globe is dark anyway, and light panels around it look like a hole. */
export function initialTheme(): Theme {
  try {
    return localStorage.getItem(THEME_STORAGE_KEY) === "light" ? "light" : "dark";
  } catch {
    // Storage is blocked (private mode, sandboxed preview): the default still works.
    return "dark";
  }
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
