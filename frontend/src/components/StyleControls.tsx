import { useEffect, useMemo, useRef, useState } from "react";

import type {
  ColormapPreset,
  ExpressionPreset,
  LayerDetail,
  RenderParams,
  ResamplingMethod,
} from "../types/api";
import {
  checkRescaleInput,
  colormapLabel,
  formatRescale,
  gradientCss,
  parseRescale,
} from "../utils/colormap";
import { formatNumber, formatPercent } from "../utils/format";
import { isTerrainCapable } from "../utils/terrainHelpers";
import {
  buildQuickPresets,
  percentileRescale,
  stretchRange,
  validateExpression,
} from "../utils/spectral";
import styles from "./StyleControls.module.css";
import ui from "./ui.module.css";

const STYLE_DEBOUNCE_MS = 280;

interface StyleControlsProps {
  detail: LayerDetail;
  params: RenderParams;
  colormaps: ColormapPreset[];
  expressionPresets: ExpressionPreset[];
  onChange: (params: RenderParams) => void;
  debounceMs?: number;
  isTerrainActive?: boolean;
  terrainExaggeration?: number;
  onToggleTerrain?: (active: boolean) => void;
  onTerrainExaggerationChange?: (value: number) => void;
}

type Patch = (patch: Partial<RenderParams>) => void;

const RESAMPLING: Array<[ResamplingMethod, string]> = [
  ["nearest", "Без сглаживания"],
  ["bilinear", "Билинейное"],
  ["cubic", "Кубическое"],
];

const CHANNELS = [
  ["R", "Красный"],
  ["G", "Зелёный"],
  ["B", "Синий"],
] as const;

/**
 * Render-parameter controls adapted to `raster_kind`. Edits apply locally at once and are
 * propagated to `onChange` after a short debounce so the tiler is not flooded with requests.
 * Mount with `key={detail.id}` to reset the draft when another layer is selected.
 */
export function StyleControls({
  detail,
  params,
  colormaps,
  expressionPresets,
  onChange,
  debounceMs = STYLE_DEBOUNCE_MS,
  isTerrainActive = false,
  terrainExaggeration = 1,
  onToggleTerrain,
  onTerrainExaggerationChange,
}: StyleControlsProps) {
  const [draft, setDraft] = useState<RenderParams>(params);
  // Parameters changed from outside (reset by the workspace) replace the draft;
  // otherwise the debounce below would write the stale draft back over them.
  const [seenParams, setSeenParams] = useState<RenderParams>(params);
  if (params !== seenParams) {
    setSeenParams(params);
    setDraft(params);
  }
  const [resetSeq, setResetSeq] = useState(0);
  const onChangeRef = useRef(onChange);
  const pendingRef = useRef<RenderParams | null>(null);

  useEffect(() => {
    onChangeRef.current = onChange;
  });

  useEffect(() => {
    if (draft === params) {
      pendingRef.current = null;
      return;
    }
    pendingRef.current = draft;
    const timer = window.setTimeout(() => {
      pendingRef.current = null;
      onChangeRef.current(draft);
    }, debounceMs);
    return () => window.clearTimeout(timer);
  }, [draft, params, debounceMs]);

  // Flush an edit still waiting for the debounce when another layer is selected.
  useEffect(
    () => () => {
      if (pendingRef.current) onChangeRef.current(pendingRef.current);
    },
    [],
  );

  const update: Patch = (patch) => setDraft((prev) => ({ ...prev, ...patch }));

  return (
    <section className={ui.section} aria-label="Стилизация слоя">
      <div className={ui.sectionHeader}>
        <h2 className={ui.sectionTitle}>Отображение</h2>
        <button
          type="button"
          className={ui.btn}
          onClick={() => {
            setDraft(detail.default_render_params);
            setResetSeq((s) => s + 1);
          }}
        >
          Сбросить
        </button>
      </div>

      {detail.raster_kind === "rgb_ortho" && (
        <RgbOrthoControls detail={detail} draft={draft} update={update} />
      )}
      {(detail.raster_kind === "dem_elevation" ||
        detail.raster_kind === "single_band_continuous") && (
        <ContinuousControls
          detail={detail}
          draft={draft}
          update={update}
          resetSeq={resetSeq}
          colormaps={colormaps}
          isTerrainActive={isTerrainActive}
          terrainExaggeration={terrainExaggeration}
          onToggleTerrain={onToggleTerrain}
          onTerrainExaggerationChange={onTerrainExaggerationChange}
        />
      )}
      {detail.raster_kind === "multispectral" && (
        <MultispectralControls
          detail={detail}
          draft={draft}
          update={update}
          resetSeq={resetSeq}
          colormaps={colormaps}
          expressionPresets={expressionPresets}
        />
      )}
      {detail.raster_kind === "categorical" && <CategoryLegend detail={detail} />}
    </section>
  );
}

interface KindProps {
  detail: LayerDetail;
  draft: RenderParams;
  update: Patch;
}

/** Bands of the RGB composite: the chosen triple, or the first three data bands. */
function compositeBands(detail: LayerDetail, draft: RenderParams): number[] {
  return draft.bidx && draft.bidx.length >= 3 ? draft.bidx : detail.data_bands.slice(0, 3);
}

function bandLabel(detail: LayerDetail, band: number): string {
  const description = detail.bands_stats.find((s) => s.band_index === band)?.description;
  return description ? `Канал ${band}: ${description}` : `Канал ${band}`;
}

function BandTriple({
  detail,
  value,
  onChange,
}: {
  detail: LayerDetail;
  value: number[];
  onChange: (bidx: number[]) => void;
}) {
  const bands = detail.data_bands.length > 0 ? detail.data_bands : [1, 2, 3];
  const fallback = bands[0] ?? 1;
  return (
    <div className={styles.bandGrid}>
      {CHANNELS.map(([channel, name], slot) => (
        <label key={channel} className={styles.bandRow}>
          <span className={styles.channelName}>
            <span className={styles[`channel${channel}`]} aria-hidden="true" />
            {name}
          </span>
          <select
            className={ui.select}
            aria-label={`${name} цвет на экране`}
            value={value[slot] ?? fallback}
            onChange={(e) => {
              const next = [value[0] ?? fallback, value[1] ?? fallback, value[2] ?? fallback];
              next[slot] = Number(e.target.value);
              onChange(next);
            }}
          >
            {bands.map((band) => (
              <option key={band} value={band}>
                {bandLabel(detail, band)}
              </option>
            ))}
          </select>
        </label>
      ))}
    </div>
  );
}

function RgbOrthoControls({ detail, draft, update }: KindProps) {
  const bidx = compositeBands(detail, draft);
  const stretched = draft.rescale !== null;
  const stretchFor = (bands: number[]) => percentileRescale(detail, bands);
  const noStats = stretchFor(bidx) === null;

  return (
    <>
      <p className={ui.subTitle}>Каналы</p>
      <BandTriple
        detail={detail}
        value={bidx}
        onChange={(next) => update({ bidx: next, rescale: stretched ? stretchFor(next) : null })}
      />

      <p className={ui.subTitle}>Сглаживание при увеличении</p>
      <div className={ui.segmented} role="group" aria-label="Сглаживание при увеличении">
        {RESAMPLING.map(([id, label]) => (
          <button
            key={id}
            type="button"
            className={`${ui.segment} ${draft.resampling === id ? ui.segmentActive : ""}`}
            aria-pressed={draft.resampling === id}
            onClick={() => update({ resampling: id })}
          >
            {label}
          </button>
        ))}
      </div>

      <label className={ui.checkbox}>
        <input
          type="checkbox"
          checked={stretched}
          disabled={!stretched && noStats}
          onChange={(e) => update({ rescale: e.target.checked ? stretchFor(bidx) : null })}
        />
        Растянуть контраст по 2–98 % значений
      </label>
      {!stretched && noStats && (
        <p className={ui.hint}>Нет статистики по выбранным каналам для растяжения.</p>
      )}
    </>
  );
}

function ContinuousControls({
  detail,
  draft,
  update,
  resetSeq,
  colormaps,
  isTerrainActive = false,
  terrainExaggeration = 1,
  onToggleTerrain,
  onTerrainExaggerationChange,
}: KindProps & {
  resetSeq: number;
  colormaps: ColormapPreset[];
  isTerrainActive?: boolean;
  terrainExaggeration?: number;
  onToggleTerrain?: (active: boolean) => void;
  onTerrainExaggerationChange?: (value: number) => void;
}) {
  const band = draft.bidx?.[0] ?? detail.data_bands[0] ?? 1;
  const stat = detail.bands_stats.find((s) => s.band_index === band) ?? detail.bands_stats[0];
  const range = parseRescale(draft.rescale)[0] ?? (stat ? [stat.min, stat.max] : [0, 1]);
  const isDem = detail.raster_kind === "dem_elevation";
  const isElevation = isDem || detail.sub_kind === "elevation";
  const terrainReady = isTerrainCapable(detail);
  const unit = isElevation ? "м" : undefined;
  // No colormap in params means the tiler renders grayscale, so nothing is shown as selected.
  const stops = colormaps.find((c) => c.id === draft.colormap)?.stops;

  // An all-nodata file has min = max = 0: the range editor would greet the user with
  // "«от» must be less than «до»" for something they never typed.
  if (stat && stat.valid_percent === 0) {
    return (
      <p className={ui.hint}>
        В файле нет данных: все пиксели равны пустому значению ({detail.nodata ?? "nodata"}). На
        глобусе показан только контур экстента: по нему видно, куда легла привязка.
      </p>
    );
  }
  if (stat && stat.max <= stat.min) {
    return (
      <p className={ui.hint}>
        Все пиксели слоя имеют одно значение ({formatNumber(stat.min)}
        {unit ? ` ${unit}` : ""}), растягивать по цветам нечего.
      </p>
    );
  }

  return (
    <>
      <ColormapPicker
        colormaps={colormaps}
        value={draft.colormap}
        onChange={(id) => update({ colormap: id })}
      />

      <RangeEditor
        range={range as [number, number]}
        unit={unit}
        autoLabel="Авто"
        autoRange={stat ? stretchRange(stat) : null}
        resetSeq={resetSeq}
        onChange={(next) => update({ rescale: formatRescale([next]) })}
      />

      <ColorLegend
        stops={stops}
        min={range[0]}
        max={range[1]}
        unit={unit}
        title={isElevation ? "Высота, м" : (stat?.description ?? "Значение")}
      />

      {isDem && (
        <>
          <label className={ui.checkbox}>
            <input
              type="checkbox"
              role="switch"
              checked={draft.hillshade}
              onChange={(e) => update({ hillshade: e.target.checked })}
            />
            Теневая отмывка рельефа
          </label>
          <Slider
            label="Азимут солнца"
            min={0}
            max={360}
            step={5}
            unit="°"
            value={draft.azimuth}
            disabled={!draft.hillshade}
            onChange={(azimuth) => update({ azimuth })}
          />
          <Slider
            label="Высота солнца"
            min={1}
            max={90}
            step={1}
            unit="°"
            value={draft.altitude}
            disabled={!draft.hillshade}
            onChange={(altitude) => update({ altitude })}
          />
          <Slider
            label="Усиление рельефа"
            min={0.1}
            max={10}
            step={0.1}
            unit="×"
            value={draft.z_factor}
            disabled={!draft.hillshade}
            onChange={(z_factor) => update({ z_factor })}
          />
        </>
      )}

      {isElevation && onToggleTerrain && (
        <>
          <p className={ui.subTitle}>3D-поверхность рельефа</p>
          <label className={ui.checkbox}>
            <input
              type="checkbox"
              role="switch"
              checked={isTerrainActive}
              disabled={!terrainReady}
              onChange={(e) => onToggleTerrain(e.target.checked)}
            />
            Поднять как 3D-рельеф
          </label>
          {!terrainReady && <p className={ui.hint}>Нет геопривязки WGS84 для 3D-рельефа</p>}
          {isTerrainActive && onTerrainExaggerationChange && (
            <Slider
              label="Масштаб высот 3D"
              min={1}
              max={10}
              step={0.5}
              unit="×"
              value={terrainExaggeration}
              onChange={onTerrainExaggerationChange}
            />
          )}
          <p className={ui.hint}>
            Уточняет глобальный 3D-рельеф высокоточным DEM в границах этого слоя; ортофото и слои
            сверху лягут на его поверхность.
          </p>
        </>
      )}
    </>
  );
}

function MultispectralControls({
  detail,
  draft,
  update,
  resetSeq,
  colormaps,
  expressionPresets,
}: KindProps & {
  resetSeq: number;
  colormaps: ColormapPreset[];
  expressionPresets: ExpressionPreset[];
}) {
  const presets = useMemo(
    () => buildQuickPresets(detail, expressionPresets),
    [detail, expressionPresets],
  );
  const mode = draft.expression ? "expression" : "rgb";
  const [expressionText, setExpressionText] = useState(draft.expression ?? "");
  const [rescaleText, setRescaleText] = useState(draft.rescale ?? "");
  const expressionError =
    mode === "expression" ? validateExpression(expressionText, detail.band_count) : null;
  // An index has one output range; a composite takes one range for all channels or one per channel.
  const rescaleCounts = mode === "expression" ? [1] : [1, 3];
  const rescaleCheck = checkRescaleInput(rescaleText, rescaleCounts);
  const bidx = compositeBands(detail, draft);
  const indexRange = parseRescale(draft.rescale)[0];

  // Follow external changes (presets, reset) without clobbering in-progress typing.
  const lastExprResetRef = useRef(resetSeq);
  useEffect(() => {
    const forced = lastExprResetRef.current !== resetSeq;
    lastExprResetRef.current = resetSeq;
    setExpressionText((prev) =>
      !forced && prev.trim() === (draft.expression ?? "") ? prev : (draft.expression ?? ""),
    );
  }, [draft.expression, resetSeq]);

  const lastRescaleResetRef = useRef(resetSeq);
  useEffect(() => {
    const forced = lastRescaleResetRef.current !== resetSeq;
    lastRescaleResetRef.current = resetSeq;
    setRescaleText((prev) => {
      if (forced) return draft.rescale ?? "";
      const parsed = checkRescaleInput(prev, [1, 3]);
      return parsed.ok && parsed.rescale === draft.rescale ? prev : (draft.rescale ?? "");
    });
  }, [draft.rescale, resetSeq]);

  const switchMode = (next: "rgb" | "expression") => {
    if (next === mode) return;
    if (next === "rgb") {
      const truePreset = presets.find((p) => p.id === "true_color" && p.params);
      update(truePreset?.params ?? { bidx, expression: null, rescale: null, colormap: null });
      return;
    }
    const index = presets.find((p) => p.params?.expression);
    update(index?.params ?? { bidx: null, expression: "b1", rescale: null, colormap: "viridis" });
  };

  const isActive = (params: Partial<RenderParams>) =>
    params.expression
      ? draft.expression === params.expression
      : !draft.expression && JSON.stringify(draft.bidx) === JSON.stringify(params.bidx);

  return (
    <>
      <div className={ui.segmented} role="group" aria-label="Режим отображения">
        <button
          type="button"
          className={`${ui.segment} ${mode === "rgb" ? ui.segmentActive : ""}`}
          aria-pressed={mode === "rgb"}
          onClick={() => switchMode("rgb")}
        >
          Цветной синтез
        </button>
        <button
          type="button"
          className={`${ui.segment} ${mode === "expression" ? ui.segmentActive : ""}`}
          aria-pressed={mode === "expression"}
          onClick={() => switchMode("expression")}
        >
          Спектральный индекс
        </button>
      </div>

      <p className={ui.subTitle}>Готовые варианты</p>
      <div className={styles.presetGrid}>
        {presets.map((preset) => {
          const active = preset.params !== null && isActive(preset.params);
          return (
            <button
              key={preset.id}
              type="button"
              className={`${ui.btn} ${active ? ui.btnActive : ""}`}
              aria-pressed={active}
              disabled={!preset.params}
              title={preset.unavailableReason ?? preset.name}
              onClick={() => preset.params && update(preset.params)}
            >
              {preset.name}
            </button>
          );
        })}
      </div>

      {mode === "rgb" ? (
        <BandTriple
          detail={detail}
          value={bidx}
          onChange={(next) =>
            update({ bidx: next, expression: null, rescale: percentileRescale(detail, next) })
          }
        />
      ) : (
        <>
          <label className={ui.field}>
            Формула, каналы b1–b{detail.band_count}
            <input
              className={`${ui.input} ${ui.mono} ${expressionError ? ui.inputInvalid : ""}`}
              value={expressionText}
              maxLength={128}
              spellCheck={false}
              aria-invalid={expressionError ? true : undefined}
              onChange={(e) => {
                const text = e.target.value;
                setExpressionText(text);
                if (!validateExpression(text, detail.band_count)) {
                  update({ expression: text.trim(), bidx: null });
                }
              }}
            />
          </label>
          {expressionError ? (
            <p className={ui.errorText}>{expressionError}</p>
          ) : (
            <p className={ui.hint}>Можно: каналы bN, числа, + − * / и скобки.</p>
          )}
          <ColormapPicker
            colormaps={colormaps}
            value={draft.colormap}
            onChange={(id) => update({ colormap: id })}
          />
        </>
      )}

      <label className={ui.field}>
        Диапазон растяжения
        <input
          className={`${ui.input} ${ui.mono} ${rescaleCheck.ok ? "" : ui.inputInvalid}`}
          value={rescaleText}
          placeholder={mode === "rgb" ? "1900,17500;2400,16800;1800,14200" : "-0.2,0.9"}
          spellCheck={false}
          aria-invalid={rescaleCheck.ok ? undefined : true}
          onChange={(e) => {
            const text = e.target.value;
            setRescaleText(text);
            const result = checkRescaleInput(text, rescaleCounts);
            if (result.ok) update({ rescale: result.rescale });
          }}
        />
      </label>
      {rescaleCheck.ok ? (
        <p className={ui.hint}>
          {mode === "rgb"
            ? "Два числа через запятую: от и до. Можно задать по диапазону на каждый канал через «;». Пусто: без растяжения."
            : "Значения индекса от и до, которые растягиваются на палитру."}
        </p>
      ) : (
        <p className={ui.errorText}>{rescaleCheck.error}</p>
      )}

      {mode === "expression" && (
        <ColorLegend
          stops={colormaps.find((c) => c.id === draft.colormap)?.stops}
          min={indexRange?.[0] ?? -1}
          max={indexRange?.[1] ?? 1}
          title="Значение индекса"
        />
      )}
    </>
  );
}

function CategoryLegend({ detail }: { detail: LayerDetail }) {
  const categories = detail.categories ?? [];

  if (categories.length === 0) {
    return <p className={ui.hint}>Классы не описаны в метаданных слоя.</p>;
  }

  return (
    <>
      <p className={ui.subTitle}>Классы</p>
      <ul className={styles.categoryList} aria-label="Легенда классов">
        {categories.map((item) => (
          <li key={item.value} className={styles.categoryRow}>
            <span
              className={styles.swatch}
              style={{ background: item.color_hex }}
              aria-hidden="true"
            />
            <span className={styles.categoryLabel}>{item.label}</span>
            <span className={`${styles.categoryValue} tabular`}>{item.value}</span>
            <span className={`${styles.categoryPercent} tabular`}>
              {item.pixel_percent === null ? "—" : formatPercent(item.pixel_percent, 1)}
            </span>
            <span className={styles.categoryBar} aria-hidden="true">
              <span
                style={{
                  width: `${Math.min(100, item.pixel_percent ?? 0)}%`,
                  background: item.color_hex,
                }}
              />
            </span>
          </li>
        ))}
      </ul>
      <p className={ui.hint}>Границы классов не сглаживаются при увеличении.</p>
    </>
  );
}

function ColormapPicker({
  colormaps,
  value,
  onChange,
}: {
  colormaps: ColormapPreset[];
  value: string | null;
  onChange: (id: string) => void;
}) {
  if (colormaps.length === 0) {
    return <p className={ui.hint}>Палитры загружаются…</p>;
  }
  return (
    <div className={ui.field}>
      <span>Палитра</span>
      <div className={styles.colormapGrid} role="group" aria-label="Палитра">
        {colormaps.map((cmap) => (
          <button
            key={cmap.id}
            type="button"
            aria-pressed={cmap.id === value}
            className={`${styles.colormapOption} ${cmap.id === value ? styles.colormapActive : ""}`}
            onClick={() => onChange(cmap.id)}
          >
            <span className={styles.gradient} style={{ background: gradientCss(cmap.stops) }} />
            <span className={styles.colormapName}>{colormapLabel(cmap)}</span>
          </button>
        ))}
      </div>
      {value === null && <span className={ui.hint}>Палитра не выбрана: оттенки серого.</span>}
    </div>
  );
}

function RangeEditor({
  range,
  unit,
  autoLabel,
  autoRange,
  resetSeq,
  onChange,
}: {
  range: [number, number];
  unit?: string;
  autoLabel: string;
  autoRange: [number, number] | null;
  resetSeq: number;
  onChange: (range: [number, number]) => void;
}) {
  const [lo, hi] = range;
  const [text, setText] = useState<[string, string]>([shortNumber(lo), shortNumber(hi)]);
  const [autoSeq, setAutoSeq] = useState(0);
  const syncSeq = resetSeq + autoSeq;
  const lastSyncRef = useRef(syncSeq);

  // Follow external range changes (auto p2–p98, reset) without clobbering in-progress typing.
  useEffect(() => {
    const forced = lastSyncRef.current !== syncSeq;
    lastSyncRef.current = syncSeq;
    setText((prev) =>
      !forced &&
      prev[0].trim() !== "" &&
      prev[1].trim() !== "" &&
      Number(prev[0]) === lo &&
      Number(prev[1]) === hi
        ? prev
        : [shortNumber(lo), shortNumber(hi)],
    );
  }, [lo, hi, syncSeq]);

  const error = rangeError(Number.parseFloat(text[0]), Number.parseFloat(text[1]));

  const edit = (slot: 0 | 1, value: string) => {
    const next: [string, string] = slot === 0 ? [value, text[1]] : [text[0], value];
    setText(next);
    const nextLo = Number.parseFloat(next[0]);
    const nextHi = Number.parseFloat(next[1]);
    if (rangeError(nextLo, nextHi) === null) onChange([nextLo, nextHi]);
  };

  return (
    <>
      <div className={styles.rangeRow}>
        <label className={ui.field}>
          От{unit ? `, ${unit}` : ""}
          <input
            type="number"
            className={`${ui.input} ${error ? ui.inputInvalid : ""}`}
            aria-invalid={error ? true : undefined}
            value={text[0]}
            step="any"
            onChange={(e) => edit(0, e.target.value)}
          />
        </label>
        <label className={ui.field}>
          До{unit ? `, ${unit}` : ""}
          <input
            type="number"
            className={`${ui.input} ${error ? ui.inputInvalid : ""}`}
            aria-invalid={error ? true : undefined}
            value={text[1]}
            step="any"
            onChange={(e) => edit(1, e.target.value)}
          />
        </label>
        <button
          type="button"
          className={ui.btn}
          disabled={!autoRange}
          onClick={() => {
            if (!autoRange) return;
            setAutoSeq((s) => s + 1);
            onChange(autoRange);
          }}
        >
          {autoLabel}
        </button>
      </div>
      {error && <p className={ui.errorText}>{error}</p>}
    </>
  );
}

/** Why a typed range cannot be applied, or `null` when it can. */
function rangeError(lo: number, hi: number): string | null {
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return "Заполните оба поля";
  if (lo >= hi) return "Значение «от» должно быть меньше «до»";
  return null;
}

/** Float32 statistics arrive as `436.4000244140625`: six significant digits are enough to edit. */
function shortNumber(value: number): string {
  return String(Number(value.toPrecision(6)));
}

function Slider({
  label,
  min,
  max,
  step,
  unit,
  value,
  disabled,
  onChange,
}: {
  label: string;
  min: number;
  max: number;
  step: number;
  unit: string;
  value: number;
  disabled?: boolean;
  onChange: (value: number) => void;
}) {
  return (
    <label className={ui.field}>
      <span className={ui.rangeHeader}>
        <span>{label}</span>
        <span className={ui.rangeValue}>
          {formatNumber(value, 1)}
          {unit}
        </span>
      </span>
      <input
        type="range"
        className={ui.range}
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        aria-valuetext={`${formatNumber(value, 1)}${unit}`}
        onChange={(e) => onChange(Number(e.target.value))}
      />
    </label>
  );
}

function ColorLegend({
  stops,
  min,
  max,
  unit,
  title,
}: {
  stops: string[] | undefined;
  min: number;
  max: number;
  unit?: string;
  title: string;
}) {
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((t) => min + (max - min) * t);
  return (
    <figure className={styles.legend} aria-label={`Легенда: ${title}`}>
      <figcaption className={ui.hint}>{title}</figcaption>
      <div className={styles.legendBar} style={{ background: gradientCss(stops) }} />
      <div className={styles.legendTicks}>
        {ticks.map((tick, i) => (
          <span key={i} className="tabular">
            {formatNumber(tick, Math.abs(max - min) < 10 ? 2 : 0)}
            {unit && i === ticks.length - 1 ? ` ${unit}` : ""}
          </span>
        ))}
      </div>
    </figure>
  );
}
