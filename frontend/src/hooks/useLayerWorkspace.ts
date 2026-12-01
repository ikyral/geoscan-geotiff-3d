import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ApiError, apiClient, describeError, isOfflineError } from "../api/client";
import type { FlyTarget } from "../components/GlobeViewer";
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
import {
  GLOBAL_TERRAIN_ID,
  hasValidElevationData,
  isTerrainCapable,
} from "../utils/terrainHelpers";
import { PENDING_STATUSES } from "../utils/format";

export const POLL_INTERVAL_MS = 1500;
export const RECONNECT_INTERVAL_MS = 5000;
/** A pending layer whose status request failed this many times in a row stops being polled. */
export const MAX_POLL_FAILURES = 5;

export interface Toast {
  id: number;
  text: string;
}

const OFFLINE_HINT =
  "Сервер не отвечает. Проверьте, что бэкенд запущен: переподключение произойдёт само. " +
  "Без сервера можно посмотреть демо-данные (переключатель внизу панели).";

function omit<T>(record: Record<string, T>, key: string): Record<string, T> {
  const next = { ...record };
  delete next[key];
  return next;
}

const SHOWN: LayerViewState = { visible: true, opacity: 1 };

/** A hidden tab does not need fresh progress: skip timer ticks until the user comes back. */
function tabHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

/** New ids go on top of the stack, known ids keep their order. */
function prependNew(prev: string[], ids: string[]): string[] {
  return [...ids.filter((id) => !prev.includes(id)), ...prev];
}

/** Like `prependNew`, but ids that vanished from the list are dropped. */
function mergeOrder(prev: string[], list: LayerSummary[]): string[] {
  const ids = list.map((l) => l.id);
  const listed = new Set(ids);
  return prependNew(
    prev.filter((id) => listed.has(id)),
    ids,
  );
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
  const [globalTerrain, setGlobalTerrain] = useState<boolean>(false);
  const [terrainLayerId, setTerrainLayerId] = useState<string | null>(null);
  const [terrainExaggeration, setTerrainExaggerationState] = useState<number>(1);
  const [error, setError] = useState<string | null>(null);
  /** False until the first list arrives after a start or an API mode switch. */
  const [listLoaded, setListLoaded] = useState(false);
  const [deletingIds, setDeletingIds] = useState<string[]>([]);
  /**
   * Whether each stored detail came from demo data. Kept per layer and written in the same call
   * as the detail: a separate "current mode" state can commit in another React lane than the
   * list, and the globe would then send demo layers to the tile server for a render or two.
   */
  const [detailMock, setDetailMock] = useState<Record<string, boolean>>({});
  const [rescanning, setRescanning] = useState(false);
  const [offline, setOffline] = useState(false);
  const [flyTarget, setFlyTarget] = useState<FlyTarget | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);

  const summariesRef = useRef(summaries);
  const detailsRef = useRef(details);
  const autoShowRef = useRef<Set<string>>(new Set());
  /** Layers whose render params came from a ready detail and may now hold user edits. */
  const seededRef = useRef<Set<string>>(new Set());
  const presetsRef = useRef<PresetsResponse | null>(null);
  const presetsLoadingRef = useRef(false);
  const detailRequestsRef = useRef<Map<string, Promise<LayerDetail | null>>>(new Map());
  const toastSeqRef = useRef(0);
  const offlineRef = useRef(false);
  const terrainLayerIdRef = useRef<string | null>(null);
  /** The first ready layer is shown once per API mode, even if the server comes up late. */
  const initialPickDoneRef = useRef(false);
  /** Deleted ids: a poll or detail request sent before the delete must not bring them back. */
  const deletedRef = useRef<Set<string>>(new Set());
  const deletingRef = useRef<Set<string>>(new Set());
  /** Bumped by deletes and uploads: a list request sent before them answers with stale data. */
  const listEpochRef = useRef(0);
  const pollFailuresRef = useRef<Map<string, number>>(new Map());
  /** Pending layers whose status keeps failing: no more polling until "Повторить". */
  const pollStoppedRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    summariesRef.current = summaries;
    detailsRef.current = details;
  });

  const pushToast = useCallback((text: string) => {
    const id = ++toastSeqRef.current;
    setToasts((prev) => [...prev, { id, text }]);
  }, []);

  const dismissToast = useCallback((id: number) => {
    setToasts((prev) => prev.filter((toast) => toast.id !== id));
  }, []);

  /** Merge `patch` into the layer's view state; a layer seen for the first time starts hidden. */
  const patchView = useCallback((id: string, patch: Partial<LayerViewState>) => {
    setViewState((prev) => ({ ...prev, [id]: { ...(prev[id] ?? DEFAULT_VIEW_STATE), ...patch } }));
  }, []);

  const requestFlyTo = useCallback((layer: LayerDetail, oblique?: boolean) => {
    setFlyTarget((prev) => ({
      layer,
      seq: (prev?.seq ?? 0) + 1,
      ...(oblique ? { oblique: true } : {}),
    }));
  }, []);

  const storeDetail = useCallback((detail: LayerDetail, mock: boolean) => {
    if (deletedRef.current.has(detail.id)) return;
    setDetails((prev) => ({ ...prev, [detail.id]: detail }));
    setDetailMock((prev) => (prev[detail.id] === mock ? prev : { ...prev, [detail.id]: mock }));
    setSummaries((prev) => ({ ...prev, [detail.id]: detail }));
    // Defaults of a layer that is still processing are provisional (kind and statistics are not
    // known yet): replace them until the first ready detail, then keep the user's edits.
    const keep = seededRef.current.has(detail.id);
    if (detail.status === "ready") seededRef.current.add(detail.id);
    setRenderParams((prev) =>
      keep && prev[detail.id] ? prev : { ...prev, [detail.id]: detail.default_render_params },
    );
  }, []);

  const fetchDetail = useCallback(
    (id: string): Promise<LayerDetail | null> => {
      // Select + show + the refetch effect may ask for the same layer at once: one request.
      const running = detailRequestsRef.current.get(id);
      if (running) return running;
      const mode = apiClient.isMockMode;
      const request = (async () => {
        try {
          const detail = await apiClient.getLayerDetail(id);
          // The API mode was switched while the request was in flight: the answer is stale.
          if (apiClient.isMockMode !== mode) return null;
          storeDetail(detail, mode);
          return detail;
        } catch (err) {
          if (apiClient.isMockMode === mode) {
            setError(describeError(err, "Ошибка загрузки деталей слоя"));
          }
          return null;
        }
      })();
      detailRequestsRef.current.set(id, request);
      // `request` never rejects: failures are reported above and resolve to null.
      void request.finally(() => {
        if (detailRequestsRef.current.get(id) === request) detailRequestsRef.current.delete(id);
      });
      return request;
    },
    [storeDetail],
  );

  /** A freshly uploaded layer finished processing: show it, select it and fly there. */
  const revealUploaded = useCallback(
    (detail: LayerDetail) => {
      autoShowRef.current.delete(detail.id);
      // The user now looks at this layer: a reconnect must not switch to "the first ready one".
      initialPickDoneRef.current = true;
      patchView(detail.id, SHOWN);
      setSelectedId(detail.id);
      requestFlyTo(detail);
      pushToast(`Слой «${detail.name}» готов и показан на глобусе`);
    },
    [patchView, requestFlyTo, pushToast],
  );

  const loadPresets = useCallback(async () => {
    if (presetsRef.current || presetsLoadingRef.current) return;
    presetsLoadingRef.current = true;
    const mode = apiClient.isMockMode;
    try {
      const presets = await apiClient.getPresets();
      if (apiClient.isMockMode !== mode) return;
      presetsRef.current = presets;
      setPresets(presets);
    } catch {
      // Retried after the next successful list refresh.
    } finally {
      presetsLoadingRef.current = false;
    }
  }, []);

  const applyList = useCallback(
    (list: LayerSummary[]) => {
      for (const l of list) {
        // The list was requested after the last delete: a layer listed again (re-indexed by a
        // rescan) is back for real.
        deletedRef.current.delete(l.id);
      }
      for (const l of list) {
        if (!autoShowRef.current.has(l.id)) continue;
        if (l.status === "error") autoShowRef.current.delete(l.id);
        // The list saw the upload finish before the poll did: reveal it from here.
        if (l.status === "ready") {
          autoShowRef.current.delete(l.id);
          void fetchDetail(l.id).then((detail) => {
            if (detail?.status === "ready") revealUploaded(detail);
            // A request sent before the conversion ended answered "converting": try next time.
            else if (detail && !deletedRef.current.has(detail.id)) autoShowRef.current.add(l.id);
          });
        }
      }
      // A selected layer that left the catalog (pruned by a rescan, deleted in another tab)
      // would leave the inspector on "Загружаю сведения…" forever.
      setSelectedId((prev) => (prev && !list.some((l) => l.id === prev) ? null : prev));
      const byId = new Map(list.map((l) => [l.id, l]));
      setListLoaded(true);
      const nextSummaries = Object.fromEntries(byId);
      summariesRef.current = nextSummaries;
      setSummaries(nextSummaries);
      setSelectedId((prev) => (prev && byId.has(prev) ? prev : null));
      if (terrainLayerIdRef.current) {
        const terrainSummary = byId.get(terrainLayerIdRef.current);
        if (!terrainSummary || !isTerrainCapable(terrainSummary)) {
          terrainLayerIdRef.current = null;
          setTerrainLayerId(null);
        }
      }
      setOrder((prev) => mergeOrder(prev, list));
      setDetails((prev) => {
        const next: Record<string, LayerDetail> = {};
        for (const l of list) {
          // Drop cached details whose status changed, they will be refetched on demand.
          if (prev[l.id] && prev[l.id].status === l.status) next[l.id] = prev[l.id];
        }
        return next;
      });
    },
    [fetchDetail, revealUploaded],
  );

  const refreshList = useCallback(async () => {
    const mode = apiClient.isMockMode;
    const epoch = listEpochRef.current;
    try {
      const [h, list] = await Promise.all([apiClient.getHealth(), apiClient.listLayers()]);
      if (apiClient.isMockMode !== mode) return null;
      // Sent before a delete or upload: it would bring a deleted layer back or hide a new one.
      // The refresh that follows the change brings the fresh list.
      if (listEpochRef.current !== epoch) return null;
      setHealth(h);
      // Back online: the "no connection" banner is no longer true.
      if (offlineRef.current) setError(null);
      offlineRef.current = false;
      setOffline(false);
      applyList(list);
      void loadPresets();
      return list;
    } catch (err) {
      if (apiClient.isMockMode !== mode) return null;
      setHealth(null);
      if (isOfflineError(err)) {
        // Show the banner once per outage: a dismissed banner must not return on every retry.
        if (!offlineRef.current) setError(OFFLINE_HINT);
        offlineRef.current = true;
        setOffline(true);
      } else {
        setError(describeError(err, "Не удалось подключиться к API"));
        // Not an outage, so no reconnect loop: show the banner instead of an endless skeleton.
        setListLoaded(true);
      }
      return null;
    }
  }, [applyList, loadPresets]);

  const pickInitialLayer = useCallback(
    async (list: LayerSummary[]) => {
      if (initialPickDoneRef.current) return;
      const first = list.find((l) => l.status === "ready");
      if (!first) return;
      initialPickDoneRef.current = true;
      setSelectedId(first.id);
      patchView(first.id, SHOWN);
      // The camera starts over the whole planet: a few hundred meters of raster are invisible.
      const detail = await fetchDetail(first.id);
      if (detail) requestFlyTo(detail);
    },
    [patchView, fetchDetail, requestFlyTo],
  );

  /** "Повторить" in the error banner and in the empty catalog: reload instead of waiting. */
  const retry = useCallback(async () => {
    pollFailuresRef.current.clear();
    pollStoppedRef.current.clear();
    const list = await refreshList();
    if (list) void pickInitialLayer(list);
  }, [refreshList, pickInitialLayer]);

  // Full reload on start and whenever the API mode switches.
  useEffect(() => {
    setHealth(null);
    setPresets(null);
    presetsRef.current = null;
    // A request of the previous mode may hang for minutes: it must not block the new one.
    presetsLoadingRef.current = false;
    detailRequestsRef.current.clear();
    setError(null);
    setListLoaded(false);
    setDeletingIds([]);
    setRescanning(false);
    summariesRef.current = {};
    setSummaries({});
    setDetails({});
    setDetailMock({});
    setOrder([]);
    setViewState({});
    setRenderParams({});
    setSelectedId(null);
    setGlobalTerrain(false);
    terrainLayerIdRef.current = null;
    setTerrainLayerId(null);
    setTerrainExaggerationState(1);
    setFlyTarget(null);
    setToasts([]);
    setOffline(false);
    offlineRef.current = false;
    autoShowRef.current.clear();
    seededRef.current.clear();
    deletedRef.current.clear();
    deletingRef.current.clear();
    pollFailuresRef.current.clear();
    pollStoppedRef.current.clear();
    listEpochRef.current += 1;
    initialPickDoneRef.current = false;

    let cancelled = false;
    void refreshList().then((list) => {
      if (!cancelled && list) void pickInitialLayer(list);
    });

    return () => {
      cancelled = true;
    };
  }, [mockMode, refreshList, pickInitialLayer]);

  // While the server is unreachable, quietly retry so the user does not have to reload the page.
  useEffect(() => {
    if (!offline) return;
    let inFlight = false;
    const timer = window.setInterval(async () => {
      if (inFlight || tabHidden()) return;
      inFlight = true;
      try {
        await retry();
      } finally {
        inFlight = false;
      }
    }, RECONNECT_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [offline, retry]);

  const hasPending = Object.values(summaries).some((l) => PENDING_STATUSES.has(l.status));

  // Poll layers that are still being scanned / converted until they settle. While offline the
  // reconnect timer alone knocks on the server; it resumes polling once the list comes back.
  useEffect(() => {
    if (!hasPending || offline) return;
    let inFlight = false;
    const timer = window.setInterval(async () => {
      if (inFlight || tabHidden()) return;
      inFlight = true;
      try {
        const mode = apiClient.isMockMode;
        const pending = Object.values(summariesRef.current).filter(
          (l) => PENDING_STATUSES.has(l.status) && !pollStoppedRef.current.has(l.id),
        );
        if (pending.length === 0) return;
        const results = await Promise.allSettled(
          pending.map((l) => apiClient.getLayerDetail(l.id)),
        );
        if (apiClient.isMockMode !== mode) return;
        // A vanished layer (404) or a finished conversion needs a fresh list and health.
        let needsRefresh = false;
        const countFailure = (layer: LayerSummary, reason: unknown) => {
          const failures = (pollFailuresRef.current.get(layer.id) ?? 0) + 1;
          pollFailuresRef.current.set(layer.id, failures);
          if (failures >= MAX_POLL_FAILURES) {
            pollStoppedRef.current.add(layer.id);
            const what = `Не удалось получить статус слоя «${layer.name}»`;
            // The server answers other requests, so "temporarily unavailable" would be wrong.
            setError(
              reason instanceof ApiError && reason.status >= 500
                ? `${what} (ошибка ${reason.status})`
                : describeError(reason, what),
            );
          }
        };
        // 5xx on one layer: an outage if the list refresh fails too, a broken layer otherwise.
        const serverErrors: [LayerSummary, unknown][] = [];
        for (const [i, result] of results.entries()) {
          const layer = pending[i];
          if (result.status !== "fulfilled") {
            // A vanished layer, or a server that went down: the list refresh sorts it out and
            // switches to offline mode with a banner when needed.
            const reason: unknown = result.reason;
            if (isOfflineError(reason) || (reason instanceof ApiError && reason.status === 404)) {
              needsRefresh = true;
              if (reason instanceof ApiError && reason.status >= 500) {
                serverErrors.push([layer, reason]);
              }
              continue;
            }
            // Any other failure (a 4xx, a proxy page) would repeat every poll without a word.
            countFailure(layer, reason);
            continue;
          }
          pollFailuresRef.current.delete(layer.id);
          const detail = result.value;
          storeDetail(detail, mode);
          if (!PENDING_STATUSES.has(detail.status)) needsRefresh = true;
          if (detail.status === "ready" && autoShowRef.current.has(detail.id)) {
            revealUploaded(detail);
          }
        }
        if (needsRefresh) {
          const list = await refreshList();
          if (list) for (const [layer, reason] of serverErrors) countFailure(layer, reason);
        }
      } finally {
        inFlight = false;
      }
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [hasPending, offline, storeDetail, refreshList, revealUploaded]);

  // The list may report a layer ready (or failed) before the poll does, and applyList then drops
  // its stale detail: refetch it for layers on screen, otherwise they stay blank until a click.
  useEffect(() => {
    for (const id of order) {
      const wanted = id === selectedId || id === terrainLayerId || viewState[id]?.visible;
      const status = summaries[id]?.status;
      if (wanted && status && !PENDING_STATUSES.has(status) && !details[id]) void fetchDetail(id);
    }
  }, [order, summaries, details, selectedId, terrainLayerId, viewState, fetchDetail]);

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
      initialPickDoneRef.current = true;
      setSelectedId(id);
      void ensureDetail(id);
    },
    [ensureDetail],
  );

  const toggleVisible = useCallback(
    (id: string, visible: boolean) => {
      patchView(id, { visible });
      if (visible) void ensureDetail(id);
    },
    [patchView, ensureDetail],
  );

  const setOpacity = useCallback(
    (id: string, opacity: number) => patchView(id, { opacity }),
    [patchView],
  );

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

  const flyTo = useCallback(
    async (id: string) => {
      const detail = await ensureDetail(id);
      if (!detail) return;
      initialPickDoneRef.current = true;
      setSelectedId(id);
      patchView(id, { visible: true });
      requestFlyTo(detail);
    },
    [ensureDetail, patchView, requestFlyTo],
  );

  const deleteLayer = useCallback(
    async (id: string) => {
      // A second click before the button locks must not send a second DELETE.
      if (deletingRef.current.has(id)) return;
      deletingRef.current.add(id);
      const mode = apiClient.isMockMode;
      const name = summariesRef.current[id]?.name ?? id;
      setDeletingIds((prev) => [...prev, id]);
      try {
        await apiClient.deleteLayer(id);
      } catch (err) {
        // 404: already deleted (another tab, a rescan): the goal is reached, clean up below.
        if (!(err instanceof ApiError && err.status === 404)) {
          if (apiClient.isMockMode === mode) {
            setError(describeError(err, "Не удалось удалить слой"));
          }
          return;
        }
      } finally {
        deletingRef.current.delete(id);
        if (apiClient.isMockMode === mode) {
          setDeletingIds((prev) => prev.filter((other) => other !== id));
        }
      }
      if (apiClient.isMockMode !== mode) return;
      // Drop the layer right away: the list refresh below may fail, the server already forgot it.
      deletedRef.current.add(id);
      listEpochRef.current += 1;
      autoShowRef.current.delete(id);
      seededRef.current.delete(id);
      setSelectedId((prev) => (prev === id ? null : prev));
      if (terrainLayerIdRef.current === id) terrainLayerIdRef.current = null;
      setTerrainLayerId((prev) => (prev === id ? null : prev));
      summariesRef.current = omit(summariesRef.current, id);
      setSummaries((prev) => omit(prev, id));
      setDetails((prev) => omit(prev, id));
      setDetailMock((prev) => omit(prev, id));
      setOrder((prev) => prev.filter((other) => other !== id));
      setViewState((prev) => omit(prev, id));
      setRenderParams((prev) => omit(prev, id));
      pushToast(`Слой «${name}» удалён`);
      await refreshList();
    },
    [refreshList, pushToast],
  );

  const rescan = useCallback(async () => {
    const mode = apiClient.isMockMode;
    setRescanning(true);
    setError(null);
    try {
      const result = await apiClient.rescan();
      if (apiClient.isMockMode !== mode) return;
      pushToast(
        `Найдено новых: ${result.discovered}, уже в каталоге: ${result.already_indexed}, ` +
          `в очереди на COG: ${result.queued_for_cog}`,
      );
      await refreshList();
    } catch (err) {
      if (apiClient.isMockMode === mode) {
        setError(describeError(err, "Не удалось пересканировать папку"));
      }
    } finally {
      if (apiClient.isMockMode === mode) {
        setRescanning(false);
      }
    }
  }, [refreshList, pushToast]);

  const handleUploaded = useCallback(
    (layers: LayerSummary[]) => {
      setError(null);
      listEpochRef.current += 1;
      if (layers.some((l) => l.status !== "ready")) {
        pushToast(`Файлов загружено: ${layers.length}. Идёт обработка, слой появится сам.`);
      }
      for (const layer of layers) {
        if (layer.status === "ready") {
          patchView(layer.id, SHOWN);
        } else {
          autoShowRef.current.add(layer.id);
        }
      }
      setSummaries((prev) => ({
        ...prev,
        ...Object.fromEntries(layers.map((l) => [l.id, l])),
      }));
      setOrder((prev) =>
        prependNew(
          prev,
          layers.map((l) => l.id),
        ),
      );
      void refreshList();
      // A layer that is ready right away is drawn only once its detail is loaded: fetch it
      // and fly there, otherwise the upload looks like it did nothing.
      const firstReady = layers.find((l) => l.status === "ready");
      if (firstReady) void flyTo(firstReady.id);
    },
    [patchView, refreshList, flyTo, pushToast],
  );

  const updateRenderParams = useCallback((id: string, params: RenderParams) => {
    if (!summariesRef.current[id]) return;
    setRenderParams((prev) => ({ ...prev, [id]: params }));
  }, []);

  const setTerrainLayer = useCallback(
    (id: string | null, options?: { flyTo?: boolean }) => {
      if (!id) {
        setGlobalTerrain(false);
        terrainLayerIdRef.current = null;
        setTerrainLayerId(null);
        return;
      }
      if (id === GLOBAL_TERRAIN_ID) {
        setGlobalTerrain(true);
        terrainLayerIdRef.current = null;
        setTerrainLayerId(null);
        return;
      }
      const existing = summariesRef.current[id];
      if (existing && !isTerrainCapable(existing)) {
        terrainLayerIdRef.current = null;
        setTerrainLayerId(null);
        return;
      }
      const cachedDetail = detailsRef.current[id];
      if (cachedDetail && !hasValidElevationData(cachedDetail)) {
        setGlobalTerrain(true);
        terrainLayerIdRef.current = null;
        setTerrainLayerId(null);
        pushToast(
          `В слое «${cachedDetail.name}» нет валидных высот — используется глобальный 3D-рельеф`,
        );
        return;
      }
      setGlobalTerrain(true);
      terrainLayerIdRef.current = id;
      setTerrainLayerId(id);
      const shouldFly = options?.flyTo !== false;
      void ensureDetail(id).then((detail) => {
        if (terrainLayerIdRef.current !== id) return;
        if (!detail || !isTerrainCapable(detail)) {
          terrainLayerIdRef.current = null;
          setTerrainLayerId(null);
          return;
        }
        if (!hasValidElevationData(detail)) {
          terrainLayerIdRef.current = null;
          setTerrainLayerId(null);
          pushToast(
            `В слое «${detail.name}» нет валидных высот — используется глобальный 3D-рельеф`,
          );
          return;
        }
        patchView(id, { visible: true });
        if (shouldFly) requestFlyTo(detail, true);
      });
    },
    [ensureDetail, patchView, pushToast, requestFlyTo],
  );

  const setTerrainExaggeration = useCallback((value: number) => {
    if (!Number.isFinite(value)) return;
    setTerrainExaggerationState(Math.min(10, Math.max(1, value)));
  }, []);

  const orderedSummaries = useMemo(
    () => order.map((id) => summaries[id]).filter((l): l is LayerSummary => Boolean(l)),
    [order, summaries],
  );

  const terrainCandidates = useMemo(
    () => orderedSummaries.filter(isTerrainCapable),
    [orderedSummaries],
  );

  const terrainLayer = useMemo(() => {
    if (!terrainLayerId) return null;
    const detail = details[terrainLayerId];
    return detail && isTerrainCapable(detail) ? detail : null;
  }, [terrainLayerId, details]);

  return {
    health,
    detailMock,
    presets,
    layers: orderedSummaries,
    details,
    viewState,
    renderParams,
    selectedId,
    selectedDetail: selectedId ? (details[selectedId] ?? null) : null,
    globalTerrain,
    terrainLayerId,
    terrainLayer,
    terrainCandidates,
    terrainExaggeration,
    flyTarget,
    toasts,
    error,
    listLoaded,
    deletingIds,
    rescanning,
    offline,
    dismissError: () => setError(null),
    dismissToast,
    selectLayer,
    toggleVisible,
    setOpacity,
    moveLayer,
    flyTo,
    deleteLayer,
    rescan,
    retry,
    handleUploaded,
    updateRenderParams,
    setTerrainLayer,
    setTerrainExaggeration,
  };
}
