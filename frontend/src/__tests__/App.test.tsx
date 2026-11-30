import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import App from "../App";
import { apiClient } from "../api/client";

vi.mock("../components/GlobeViewer", () => ({
  GlobeViewer: ({ layers }: { layers: Array<{ layer: { id: string }; visible: boolean }> }) => (
    <div data-testid="globe-viewer-mock">
      {layers
        .filter((l) => l.visible)
        .map((l) => l.layer.id)
        .join(",")}
    </div>
  ),
}));

describe("App in mock mode", () => {
  beforeEach(() => apiClient.setMockMode(true));
  afterEach(() => apiClient.setMockMode(false));

  it("loads the catalog, shows the first layer and its adaptive controls", async () => {
    render(<App />);

    expect(await screen.findByText("ok (mock) · слоёв: 5")).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByTestId("globe-viewer-mock")).toHaveTextContent("mock-rgb-banjaluka"),
    );
    expect(screen.getByText("Авто-растяжение p2–p98")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Luchanovo_p3_DEM_elev.tif" }));
    expect(await screen.findByRole("switch", { name: /Hillshade/ })).toBeChecked();

    const card = screen.getByTestId("layer-card-mock-dem-luchanovo");
    fireEvent.click(within(card).getByRole("checkbox"));
    await waitFor(() =>
      expect(screen.getByTestId("globe-viewer-mock")).toHaveTextContent("mock-dem-luchanovo"),
    );
  });
});
