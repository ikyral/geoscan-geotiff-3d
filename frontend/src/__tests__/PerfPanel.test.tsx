import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { MOCK_LAYERS } from "../api/mockData";
import { PerfPanel } from "../components/PerfPanel";
import { createPerfStore } from "../utils/perf";

describe("PerfPanel", () => {
  it("shows FPS and, per visible layer, processing, first tile and the share of the file read", () => {
    const store = createPerfStore();
    const layer = { ...structuredClone(MOCK_LAYERS[0]), file_size_bytes: 400_000_000 };
    store.markLayerShown(layer.id, 0);
    store.recordTile(layer.id, 1_000_000, 42);
    store.recordTile(layer.id, 1_000_000, 80);
    for (let t = 0; t < 1000; t += 25) store.recordFrame(t);

    render(<PerfPanel layers={[layer]} store={store} now={() => 999} onBenchmark={() => {}} />);

    expect(screen.getByText("40")).toBeInTheDocument();
    const row = screen.getByRole("row", { name: new RegExp(layer.name) });
    expect(within(row).getByText("42 мс")).toBeInTheDocument();
    expect(within(row).getByText(/1,9 МБ/)).toBeInTheDocument();
    expect(within(row).getByText(/0,5 %/)).toBeInTheDocument();
  });

  it("explains an empty table when no layer is shown", () => {
    render(
      <PerfPanel layers={[]} store={createPerfStore()} now={() => 0} onBenchmark={() => {}} />,
    );
    expect(screen.getByText(/Включите слой/)).toBeInTheDocument();
  });
});
