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

export function applyTheme(theme: Theme): void {
  document.documentElement.dataset.theme = theme;
  try {
    localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Not remembered across reloads, but the switch itself still applies.
  }
}
