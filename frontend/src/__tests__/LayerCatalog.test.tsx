import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MOCK_LAYERS } from "../api/mockData";
import { LayerCatalog } from "../components/LayerCatalog";
import type { LayerSummary } from "../types/api";
import { KIND_LABEL, TIER_LABEL } from "../utils/format";

const layers: LayerSummary[] = MOCK_LAYERS.map((layer) => ({ ...layer }));

function renderCatalog(overrides: Partial<Parameters<typeof LayerCatalog>[0]> = {}) {
  const handlers = {
    onSelect: vi.fn(),
    onToggleVisible: vi.fn(),
    onOpacityChange: vi.fn(),
    onMove: vi.fn(),
    onFlyTo: vi.fn(),
    onDelete: vi.fn(),
    onRescan: vi.fn(),
  };
  render(
    <LayerCatalog
      layers={layers}
      viewState={{ [layers[0].id]: { visible: true, opacity: 0.5 } }}
      selectedId={layers[0].id}
      {...handlers}
      {...overrides}
    />,
  );
  return handlers;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("LayerCatalog", () => {
  it("filters by complexity tier and search text", () => {
    renderCatalog();
    expect(screen.getAllByRole("listitem")).toHaveLength(11);

    fireEvent.click(screen.getByRole("button", { name: "Средние" }));
    expect(screen.getAllByRole("listitem")).toHaveLength(5);

    fireEvent.change(screen.getByRole("searchbox", { name: "Поиск слоёв" }), {
      target: { value: "thermal" },
    });
    const items = screen.getAllByRole("listitem");
    expect(items).toHaveLength(1);
    expect(items[0]).toHaveTextContent("Thermal_Gray.tif");
  });

  it("shows the kind and the complexity of every layer", () => {
    renderCatalog();
    for (const layer of layers) {
      const card = screen.getByTestId(`layer-card-${layer.id}`);
      expect(card).toHaveTextContent(KIND_LABEL[layer.raster_kind]);
      expect(card).toHaveTextContent(TIER_LABEL[layer.complexity_tier]);
    }
  });

  it("wires visibility, opacity, ordering and fly-to controls", () => {
    const handlers = renderCatalog();
    const top = screen.getByTestId(`layer-card-${layers[0].id}`);

    expect(within(top).getByRole("button", { name: /Поднять/ })).toBeDisabled();
    fireEvent.click(within(top).getByRole("button", { name: /Опустить/ }));
    expect(handlers.onMove).toHaveBeenCalledWith(layers[0].id, "down");

    fireEvent.click(within(top).getByRole("checkbox"));
    expect(handlers.onToggleVisible).toHaveBeenCalledWith(layers[0].id, false);

    fireEvent.change(within(top).getByRole("slider"), { target: { value: "0.25" } });
    expect(handlers.onOpacityChange).toHaveBeenCalledWith(layers[0].id, 0.25);
    expect(within(top).getByText("50 %")).toBeInTheDocument();
    expect(within(top).getByRole("slider")).toHaveAttribute("aria-valuetext", "50\u00a0%");

    fireEvent.click(within(top).getByRole("button", { name: "Перейти к слою" }));
    expect(handlers.onFlyTo).toHaveBeenCalledWith(layers[0].id);
  });

  it("offers deletion only for uploaded layers and asks for confirmation", () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const handlers = renderCatalog({ selectedId: "mock-landcover-classes" });

    const deleteButtons = screen.getAllByRole("button", { name: /Удалить слой/ });
    expect(deleteButtons).toHaveLength(1);
    fireEvent.click(deleteButtons[0]);
    expect(handlers.onDelete).toHaveBeenCalledWith("mock-landcover-classes");
  });

  it("shows COG preparation progress for pending layers and triggers rescan", () => {
    const pending: LayerSummary = {
      ...layers[0],
      id: "pending-1",
      name: "new_upload.tif",
      status: "converting",
      progress: 45,
      status_message: "Конвертация в COG",
    };
    const handlers = renderCatalog({ layers: [pending, ...layers] });

    const card = screen.getByTestId("layer-card-pending-1");
    expect(within(card).getByText("45 %")).toBeInTheDocument();
    expect(within(card).getByRole("checkbox")).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Обновить папку" }));
    expect(handlers.onRescan).toHaveBeenCalledTimes(1);
  });

  it("shows a loading skeleton instead of the empty-catalog text while the list is loading", () => {
    renderCatalog({ layers: [], loading: true });

    expect(screen.getByTestId("catalog-skeleton")).toHaveAttribute("aria-busy", "true");
    expect(screen.queryByText(/Слоёв пока нет/)).not.toBeInTheDocument();
  });

  it("offers a retry when the server is unreachable and the catalog is empty", () => {
    const onRetry = vi.fn();
    renderCatalog({ layers: [], offline: true, onRetry });

    expect(screen.getByText(/Список слоёв недоступен/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Повторить" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("locks the delete button while the layer is being deleted", () => {
    renderCatalog({
      selectedId: "mock-landcover-classes",
      deletingIds: ["mock-landcover-classes"],
    });

    expect(screen.getByRole("button", { name: /Удалить слой/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: /Удалить слой/ })).toHaveTextContent("Удаляю…");
  });

  it("moves keyboard focus to the next layer after a delete instead of dropping it on <body>", () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const uploaded = layers.map((l) => ({ ...l, source: "uploaded" as const }));
    const props = {
      viewState: {},
      selectedId: uploaded[1].id,
      onSelect: vi.fn(),
      onToggleVisible: vi.fn(),
      onOpacityChange: vi.fn(),
      onMove: vi.fn(),
      onFlyTo: vi.fn(),
      onDelete: vi.fn(),
      onRescan: vi.fn(),
    };
    const { rerender } = render(<LayerCatalog layers={uploaded} {...props} />);

    const del = screen.getByRole("button", { name: `Удалить слой ${uploaded[1].name}` });
    del.focus();
    fireEvent.click(del);
    rerender(
      <LayerCatalog layers={uploaded.filter((_, i) => i !== 1)} {...props} selectedId={null} />,
    );

    expect(document.activeElement).toBe(screen.getByRole("button", { name: uploaded[2].name }));
  });

  it("focuses the search field when the last layer is deleted", () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const only = [{ ...layers[0], source: "uploaded" as const }];
    const props = {
      viewState: {},
      selectedId: only[0].id,
      onSelect: vi.fn(),
      onToggleVisible: vi.fn(),
      onOpacityChange: vi.fn(),
      onMove: vi.fn(),
      onFlyTo: vi.fn(),
      onDelete: vi.fn(),
      onRescan: vi.fn(),
    };
    const { rerender } = render(<LayerCatalog layers={only} {...props} />);

    fireEvent.click(screen.getByRole("button", { name: /Удалить слой/ }));
    rerender(<LayerCatalog layers={[]} {...props} selectedId={null} />);

    expect(document.activeElement).toBe(screen.getByRole("searchbox", { name: "Поиск слоёв" }));
  });

  it("disables reorder buttons when a search or tier filter is active", () => {
    renderCatalog({ selectedId: layers[1].id });

    const card = screen.getByTestId(`layer-card-${layers[1].id}`);
    expect(within(card).getByRole("button", { name: /Поднять слой/ })).toBeEnabled();
    expect(within(card).getByRole("button", { name: /Опустить слой/ })).toBeEnabled();

    fireEvent.change(screen.getByRole("searchbox", { name: "Поиск слоёв" }), {
      target: { value: "Luchanovo" },
    });
    expect(within(card).getByRole("button", { name: /Поднять слой/ })).toBeDisabled();
    expect(within(card).getByRole("button", { name: /Опустить слой/ })).toBeDisabled();
    expect(within(card).getByRole("button", { name: /Поднять слой/ })).toHaveAttribute(
      "title",
      "Сбросьте фильтр, чтобы менять порядок слоёв",
    );

    fireEvent.change(screen.getByRole("searchbox", { name: "Поиск слоёв" }), {
      target: { value: "" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Средние" }));
    expect(within(card).getByRole("button", { name: /Поднять слой/ })).toBeDisabled();
    expect(within(card).getByRole("button", { name: /Опустить слой/ })).toBeDisabled();
  });
});
