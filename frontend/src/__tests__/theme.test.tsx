import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import App from "../App";
import { apiClient } from "../api/client";
import { THEME_STORAGE_KEY, applyTheme, initialTheme } from "../utils/theme";

vi.mock("../components/GlobeViewer", () => ({
  GlobeViewer: () => <div data-testid="globe-viewer-mock" />,
}));

afterEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute("data-theme");
  apiClient.setMockMode(false);
});

/** jsdom has no matchMedia: the system preference is stubbed. */
function stubSystemTheme(dark: boolean) {
  vi.stubGlobal("matchMedia", vi.fn().mockReturnValue({ matches: dark } as MediaQueryList));
}

describe("theme", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("follows the system preference unless the viewer chose a theme before", () => {
    stubSystemTheme(true);
    expect(initialTheme()).toBe("dark");
    localStorage.setItem(THEME_STORAGE_KEY, "light");
    expect(initialTheme()).toBe("light");
    localStorage.setItem(THEME_STORAGE_KEY, "garbage");
    expect(initialTheme()).toBe("dark");
    stubSystemTheme(false);
    expect(initialTheme()).toBe("light");
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    expect(initialTheme()).toBe("dark");
  });

  it("is light when the system preference cannot be read", () => {
    expect(initialTheme()).toBe("light");
  });

  it("puts the theme on <html> and remembers it", () => {
    applyTheme("light");
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
  });

  it("does not store the default on start, so a later default change reaches old visitors", () => {
    stubSystemTheme(true);
    applyTheme(initialTheme(), { remember: false });
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBeNull();
  });

  it("switches between dark and light from the header icon button", async () => {
    apiClient.setMockMode(true);
    applyTheme("light");
    render(<App />);
    await screen.findByText("Демо-данные, готово слоёв: 11");

    fireEvent.click(screen.getByRole("button", { name: "Тёмная тема" }));
    expect(document.documentElement.dataset.theme).toBe("dark");

    fireEvent.click(screen.getByRole("button", { name: "Светлая тема" }));
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(screen.getByRole("button", { name: "Тёмная тема" })).toBeInTheDocument();
  });

  it("keeps the header strip outside the layer catalog and the title equal to the label", async () => {
    apiClient.setMockMode(true);
    applyTheme("light");
    render(<App />);
    await screen.findByText("Демо-данные, готово слоёв: 11");

    // The inspector has its own <header>, so pick the banner that holds the logo.
    const header = screen
      .getAllByRole("banner")
      .find((el) => within(el).queryByRole("img", { name: "Geoscan" }));
    if (!header) throw new Error("header strip not found");
    expect(screen.getByRole("complementary", { name: "Каталог слоёв" }).contains(header)).toBe(
      false,
    );
    const toggle = within(header).getByRole("button", { name: "Тёмная тема" });
    expect(toggle).toHaveAttribute("title", toggle.getAttribute("aria-label"));
    expect(toggle).not.toHaveAttribute("aria-pressed");

    fireEvent.click(toggle);
    const dark = within(header).getByRole("button", { name: "Светлая тема" });
    expect(dark).toHaveAttribute("title", "Светлая тема");
  });

  it("shows only the Geoscan logo image in the header, next to the theme button", async () => {
    apiClient.setMockMode(true);
    render(<App />);
    await screen.findByText("Демо-данные, готово слоёв: 11");

    const logo = screen.getByRole("img", { name: "Geoscan" });
    expect(logo).toHaveAttribute("src", "/brand/geoscan.png");
    expect(screen.queryByText("GeoScan 3D")).toBeNull();
    expect(screen.getByRole("button", { name: "Тёмная тема" })).toBeInTheDocument();
  });

  it("uses the white-letter logo in the dark theme, where dark letters would vanish", async () => {
    apiClient.setMockMode(true);
    render(<App />);
    await screen.findByText("Демо-данные, готово слоёв: 11");
    const toggle = screen.getByRole("button", { name: "Тёмная тема" });
    const logo = () => screen.getByRole("img", { name: "Geoscan" });

    expect(logo()).toHaveAttribute("src", "/brand/geoscan.png");
    fireEvent.click(toggle);
    expect(logo()).toHaveAttribute("src", "/brand/geoscan-white.png");
    fireEvent.click(toggle);
    expect(logo()).toHaveAttribute("src", "/brand/geoscan.png");
  });
});
