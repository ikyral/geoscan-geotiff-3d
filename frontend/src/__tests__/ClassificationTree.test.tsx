import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { MOCK_LAYERS } from "../api/mockData";
import { ClassificationTree } from "../components/ClassificationTree";
import type { ClassificationStep, LayerDetail } from "../types/api";

const TRACE: ClassificationStep[] = [
  { id: "palette", question: "Есть палитра?", passed: false, evidence: "палитры нет" },
  { id: "rgb_uint8", question: "3 канала по 8 бит?", passed: false, evidence: "5 каналов, uint16" },
  { id: "single_band", question: "Один канал данных?", passed: false, evidence: "5 каналов" },
  { id: "multispectral", question: "Больше 3 каналов?", passed: true, evidence: "спектр" },
  { id: "nir_rededge", question: "Где NIR?", passed: true, evidence: "NIR = канал 5" },
  { id: "alpha_mask", question: "Прозрачность?", passed: true, evidence: "канал 6 — маска" },
];

function multispectral(trace: ClassificationStep[] | undefined = TRACE): LayerDetail {
  const layer = structuredClone(MOCK_LAYERS.find((l) => l.raster_kind === "multispectral")!);
  return { ...layer, classification_trace: trace };
}

describe("ClassificationTree", () => {
  it("lists the decision path in order with answers and evidence", () => {
    render(<ClassificationTree detail={multispectral()} />);
    const path = screen.getByRole("list", { name: "Путь классификатора" });
    const steps = within(path).getAllByRole("listitem");
    expect(steps.map((s) => s.dataset.step)).toEqual([
      "palette",
      "rgb_uint8",
      "single_band",
      "multispectral",
    ]);
    expect(steps[0]).toHaveTextContent("нет");
    expect(steps[3]).toHaveTextContent("да");
    expect(steps[3]).toHaveTextContent("спектр");
  });

  it("keeps extra checks apart from the decisions", () => {
    render(<ClassificationTree detail={multispectral()} />);
    const extra = screen.getByRole("list", { name: "Дополнительные проверки" });
    expect(extra).toHaveTextContent("NIR = канал 5");
    expect(extra).toHaveTextContent("канал 6 — маска");
  });

  it("marks the chosen kind on the simple-to-complex scale", () => {
    render(<ClassificationTree detail={multispectral()} />);
    const scale = screen.getByRole("list", { name: "Типы от простого к сложному" });
    const kinds = within(scale).getAllByRole("listitem");
    expect(kinds.map((k) => k.textContent)).toEqual([
      expect.stringContaining("Ортофотоплан"),
      expect.stringContaining("Модель рельефа"),
      expect.stringContaining("Одноканальный"),
      expect.stringContaining("Мультиспектральный"),
      expect.stringContaining("Карта классов"),
    ]);
    expect(within(scale).getByText("Мультиспектральный").closest("li")).toHaveAttribute(
      "aria-current",
      "true",
    );
  });

  it("shows the file facts the rules look at, including a custom CRS", () => {
    const layer = multispectral();
    layer.processing_flags = { ...layer.processing_flags, is_custom_crs: true };
    render(<ClassificationTree detail={layer} />);
    const facts = screen.getByRole("list", { name: "Признаки файла" });
    expect(facts).toHaveTextContent(layer.dtype);
    expect(facts).toHaveTextContent("Custom CRS");
    expect(facts).toHaveTextContent(`канал ${layer.alpha_band}`);
  });

  it("falls back to the facts alone for a server without a trace", () => {
    const layer = multispectral();
    delete layer.classification_trace;
    render(<ClassificationTree detail={layer} />);
    expect(screen.queryByRole("list", { name: "Путь классификатора" })).toBeNull();
    expect(screen.getByRole("list", { name: "Признаки файла" })).toBeInTheDocument();
  });
});
