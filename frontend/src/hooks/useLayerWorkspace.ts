import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { apiClient } from "../api/client";
import {
  DEFAULT_VIEW_STATE,
  type LayerViewState,
  type MoveDirection,
} from "../components/layerView";
import type {
  HealthResponse,
  LayerDetail,
  LayerSummary,
  PresetsResponse,
  RenderParams,
} from "../types/api";
import { PENDING_STATUSES } from "../utils/format";

export const POLL_INTERVAL_MS = 1500;

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

function omit<T>(record: Record<string, T>, key: string): Record<string, T> {
  const next = { ...record };
  delete next[key];
  return next;
}

/** New ids go on top of the stack, known ids keep their order, vanished ids are dropped. */
function mergeOrder(prev: string[], list: LayerSummary[]): string[] {
  const ids = new Set(list.map((l) => l.id));
  const fresh = list.map((l) => l.id).filter((id) => !prev.includes(id));
  return [...fresh, ...prev.filter((id) => ids.has(id))];
}

export function useLayerWorkspace(mockMode: boolean) {
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [presets, setPresets] = useState<PresetsResponse | null>(null);
  const [summaries, setSummaries] = useState<Record<string, LayerSummary>>({});
  const [details, setDetails] = useState<Record<string, LayerDetail>>({});
  const [order, setOrder] = useState<string[]>([]);
  const [viewState, setViewState] = useState<Record<string, LayerViewState>>({});
  const [renderParams, setRenderParams] = useState<Record<string, RenderParams>>({});
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [rescanning, setRescanning] = useState(false);

  const summariesRef = useRef(summaries);
  const autoShowRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    summariesRef.current = summaries;
  });

  const storeDetail = useCallback((detail: LayerDetail) => {
    setDetails((prev) => ({ ...prev, [detail.id]: detail }));
    setSummaries((prev) => ({ ...prev, [detail.id]: detail }));
    setRenderParams((prev) =>
      prev[detail.id] ? prev : { ...prev, [detail.id]: detail.default_render_params },
    );
  }, []);

  const fetchDetail = useCallback(
    async (id: string): Promise<LayerDetail | null> => {
      try {
        const detail = await apiClient.getLayerDetail(id);
        storeDetail(detail);
        return detail;
      } catch (err) {
        setError(errorMessage(err, "Ошибка загрузки деталей слоя"));
        return null;
      }
    },
    [storeDetail],
  );

  const applyList = useCallback((list: LayerSummary[]) => {
    setSummaries(Object.fromEntries(list.map((l) => [l.id, l])));
    setOrder((prev) => mergeOrder(prev, list));
    setDetails((prev) => {
      const next: Record<string, LayerDetail> = {};
      for (const l of list) {
        // Drop cached details whose status changed, they will be refetched on demand.
        if (prev[l.id] && prev[l.id].status === l.status) next[l.id] = prev[l.id];
      }
      return next;
    });
  }, []);

  const refreshList = useCallback(async () => {
    try {
      const [h, list] = await Promise.all([apiClient.getHealth(), apiClient.listLayers()]);
      setHealth(h);
      applyList(list);
      return list;
    } catch (err) {
      setHealth(null);
      setError(errorMessage(err, "Не удалось подключиться к API"));
      return null;
    }
  }, [applyList]);

  // Full reload on start and whenever the API mode switches.
  useEffect(() => {
    let cancelled = false;
    setError(null);
    setNotice(null);
    setSummaries({});
    setDetails({});
    setOrder([]);
    setViewState({});
    setRenderParams({});
    setSelectedId(null);
    autoShowRef.current.clear();

    void apiClient
      .getPresets()
      .then((p) => !cancelled && setPresets(p))
      .catch(() => !cancelled && setPresets(null));

    void refreshList().then(async (list) => {
      if (cancelled || !list) return;
      const first = list.find((l) => l.status === "ready");
      if (!first) return;
      setSelectedId(first.id);
      setViewState({ [first.id]: { visible: true, opacity: 1 } });
      await fetchDetail(first.id);
    });

    return () => {
      cancelled = true;
    };
  }, [mockMode, refreshList, fetchDetail]);

  const hasPending = Object.values(summaries).some((l) => PENDING_STATUSES.has(l.status));

  // Poll layers that are still being scanned / converted until they settle.
  useEffect(() => {
    if (!hasPending) return;
    let inFlight = false;
    const timer = window.setInterval(async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const pending = Object.values(summariesRef.current).filter((l) =>
          PENDING_STATUSES.has(l.status),
        );
        const results = await Promise.allSettled(
          pending.map((l) => apiClient.getLayerDetail(l.id)),
        );
        for (const result of results) {
          if (result.status !== "fulfilled") continue;
          const detail = result.value;
          storeDetail(detail);
          if (detail.status === "ready" && autoShowRef.current.has(detail.id)) {
            autoShowRef.current.delete(detail.id);
            setViewState((prev) => ({ ...prev, [detail.id]: { visible: true, opacity: 1 } }));
            setSelectedId(detail.id);
          }
        }
      } finally {
        inFlight = false;
      }
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [hasPending, storeDetail]);

  const ensureDetail = useCallback(
    (id: string) => {
      const summary = summariesRef.current[id];
      if (details[id] && details[id].status === summary?.status) {
        return Promise.resolve(details[id]);
      }
      return fetchDetail(id);
    },
    [details, fetchDetail],
  );

  const selectLayer = useCallback(
    (id: string) => {
      setSelectedId(id);
      void ensureDetail(id);
    },
    [ensureDetail],
  );

  const toggleVisible = useCallback(
    (id: string, visible: boolean) => {
      setViewState((prev) => ({ ...prev, [id]: { ...(prev[id] ?? DEFAULT_VIEW_STATE), visible } }));
      if (visible) void ensureDetail(id);
    },
    [ensureDetail],
  );

  const setOpacity = useCallback((id: string, opacity: number) => {
    setViewState((prev) => ({ ...prev, [id]: { ...(prev[id] ?? DEFAULT_VIEW_STATE), opacity } }));
  }, []);

  const moveLayer = useCallback((id: string, direction: MoveDirection) => {
    setOrder((prev) => {
      const index = prev.indexOf(id);
      const target = direction === "up" ? index - 1 : index + 1;
      if (index < 0 || target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
  }, []);

  const [flyTarget, setFlyTarget] = useState<{ layer: LayerDetail; seq: number } | null>(null);

  const flyTo = useCallback(
    async (id: string) => {
      const detail = await ensureDetail(id);
      if (!detail) return;
      setSelectedId(id);
      setViewState((prev) => ({
        ...prev,
        [id]: { ...(prev[id] ?? DEFAULT_VIEW_STATE), visible: true },
      }));
      setFlyTarget((prev) => ({ layer: detail, seq: (prev?.seq ?? 0) + 1 }));
    },
    [ensureDetail],
  );

  const deleteLayer = useCallback(
    async (id: string) => {
      try {
        await apiClient.deleteLayer(id);
        setSelectedId((prev) => (prev === id ? null : prev));
        setViewState((prev) => omit(prev, id));
        setRenderParams((prev) => omit(prev, id));
        await refreshList();
      } catch (err) {
        setError(errorMessage(err, "Не удалось удалить слой"));
      }
    },
    [refreshList],
  );

  const rescan = useCallback(async () => {
    setRescanning(true);
    setError(null);
    try {
      const result = await apiClient.rescan();
      setNotice(
        `Найдено новых: ${result.discovered}, уже в каталоге: ${result.already_indexed}, ` +
          `в очереди на COG: ${result.queued_for_cog}`,
      );
      await refreshList();
    } catch (err) {
      setError(errorMessage(err, "Не удалось пересканировать папку"));
    } finally {
      setRescanning(false);
    }
  }, [refreshList]);

  const handleUploaded = useCallback(
    (layers: LayerSummary[]) => {
      setError(null);
      for (const layer of layers) {
        if (layer.status === "ready") {
          setViewState((prev) => ({ ...prev, [layer.id]: { visible: true, opacity: 1 } }));
        } else {
          autoShowRef.current.add(layer.id);
        }
      }
      setSummaries((prev) => ({
        ...prev,
        ...Object.fromEntries(layers.map((l) => [l.id, l])),
      }));
      setOrder((prev) => [...layers.map((l) => l.id).filter((id) => !prev.includes(id)), ...prev]);
      void refreshList();
    },
    [refreshList],
  );

  const updateRenderParams = useCallback((id: string, params: RenderParams) => {
    setRenderParams((prev) => ({ ...prev, [id]: params }));
  }, []);

  const orderedSummaries = useMemo(
    () => order.map((id) => summaries[id]).filter((l): l is LayerSummary => Boolean(l)),
    [order, summaries],
  );

  return {
    health,
    presets,
    layers: orderedSummaries,
    details,
    viewState,
    renderParams,
    selectedId,
    selectedDetail: selectedId ? (details[selectedId] ?? null) : null,
    flyTarget,
    error,
    notice,
    rescanning,
    dismissError: () => setError(null),
    selectLayer,
    toggleVisible,
    setOpacity,
    moveLayer,
    flyTo,
    deleteLayer,
    rescan,
    handleUploaded,
    updateRenderParams,
  };
}
