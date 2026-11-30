import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { BenchmarkTable } from "../components/BenchmarkTable";
import type { BenchmarkRow } from "../utils/benchmark";

const ROW: BenchmarkRow = {
  id: "a",
  name: "3bands.tif",
  kind: "rgb_ortho",
  tier: "simple",
  processingMs: 196,
  zeroCopy: true,
  firstTileMs: 14,
  blockMs: 40,
  tiles: 9,
  bytes: 450_000,
  fileBytes: 583_716_358,
  ok: true,
};

describe("BenchmarkTable", () => {
  it("shows progress while running and the rows with totals when done", () => {
    const { rerender } = render(
      <BenchmarkTable rows={[]} running total={10} onDownload={vi.fn()} onClose={vi.fn()} />,
    );
    expect(screen.getByText("Идёт замер: 0 из 10")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Скачать CSV" })).toBeDisabled();

    rerender(
      <BenchmarkTable
        rows={[ROW]}
        running={false}
        total={1}
        onDownload={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const row = screen.getByRole("row", { name: /3bands\.tif/ });
    expect(row).toHaveTextContent("14 мс");
    expect(row).toHaveTextContent("0,08 %");
  });

  it("exports CSV and Markdown and closes", () => {
    const onDownload = vi.fn();
    const onClose = vi.fn();
    render(
      <BenchmarkTable
        rows={[ROW]}
        running={false}
        total={1}
        onDownload={onDownload}
        onClose={onClose}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Скачать CSV" }));
    fireEvent.click(screen.getByRole("button", { name: "Скачать Markdown" }));
    fireEvent.click(screen.getByRole("button", { name: "Закрыть" }));
    expect(onDownload.mock.calls).toEqual([["csv"], ["md"]]);
    expect(onClose).toHaveBeenCalled();
  });
});
