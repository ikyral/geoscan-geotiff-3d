import { fireEvent, render, screen } from "@testing-library/react";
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

describe("theme", () => {
  it("starts dark unless the viewer chose light before", () => {
    expect(initialTheme()).toBe("dark");
    localStorage.setItem(THEME_STORAGE_KEY, "light");
    expect(initialTheme()).toBe("light");
    localStorage.setItem(THEME_STORAGE_KEY, "garbage");
    expect(initialTheme()).toBe("dark");
  });

  it("puts the theme on <html> and remembers it", () => {
    applyTheme("light");
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
  });

  it("does not store the default on start, so a later default change reaches old visitors", () => {
    applyTheme(initialTheme(), { remember: false });
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBeNull();
  });

  it("switches between dark and light from the sidebar", async () => {
    apiClient.setMockMode(true);
    applyTheme("dark");
    render(<App />);
    await screen.findByText("Демо-данные, готово слоёв: 11");

    const toggle = screen.getByRole("button", { name: "Тёмная тема" });
    expect(toggle).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(toggle);
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(toggle).toHaveAttribute("aria-pressed", "false");
  });
});
