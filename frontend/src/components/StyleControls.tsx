import { useEffect, useMemo, useRef, useState } from "react";

import type {
  ColormapPreset,
  ExpressionPreset,
  LayerDetail,
  RenderParams,
  ResamplingMethod,
} from "../types/api";
import { formatRescale, gradientCss, parseRescale } from "../utils/colormap";
import { formatNumber } from "../utils/format";
import { buildQuickPresets, percentileRescale, validateExpression } from "../utils/spectral";
import styles from "./StyleControls.module.css";
import ui from "./ui.module.css";

export const STYLE_DEBOUNCE_MS = 150;

interface StyleControlsProps {
  detail: LayerDetail;
  params: RenderParams;
  colormaps: ColormapPreset[];
  expressionPresets: ExpressionPreset[];
  onChange: (params: RenderParams) => void;
  debounceMs?: number;
}

type Patch = (patch: Partial<RenderParams>) => void;

const RESAMPLING: Array<[ResamplingMethod, string]> = [
  ["nearest", "Nearest"],
  ["bilinear", "Bilinear"],
  ["cubic", "Cubic"],
];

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
}: StyleControlsProps) {
  const [draft, setDraft] = useState<RenderParams>(params);
  const onChangeRef = useRef(onChange);

  useEffect(() => {
    onChangeRef.current = onChange;
  });

  useEffect(() => {
    if (draft === params) return;
    const timer = window.setTimeout(() => onChangeRef.current(draft), debounceMs);
    return () => window.clearTimeout(timer);
  }, [draft, params, debounceMs]);

  const update: Patch = (patch) => setDraft((prev) => ({ ...prev, ...patch }));

  return (
    <section className={ui.section} aria-label="Стилизация слоя">
      <div className={ui.sectionHeader}>
        <h2 className={ui.sectionTitle}>Отображение</h2>
        <button
          type="button"
          className={ui.btn}
          onClick={() => setDraft(detail.default_render_params)}
        >
          Сбросить
        </button>
      </div>

      {detail.raster_kind === "rgb_ortho" && (
        <RgbOrthoControls detail={detail} draft={draft} update={update} />
      )}
      {detail.raster_kind === "dem_elevation" && (
        <ContinuousControls detail={detail} draft={draft} update={update} colormaps={colormaps} />
      )}
      {detail.raster_kind === "single_band_continuous" && (
        <ContinuousControls detail={detail} draft={draft} update={update} colormaps={colormaps} />
      )}
      {detail.raster_kind === "multispectral" && (
        <MultispectralControls
          detail={detail}
          draft={draft}
          update={update}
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

function bandLabel(detail: LayerDetail, band: number): string {
  const description = detail.bands_stats.find((s) => s.band_index === band)?.description;
  return description ? `b${band} · ${description}` : `b${band}`;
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
  return (
    <div className={styles.bandGrid}>
      {(["R", "G", "B"] as const).map((channel, slot) => (
        <label key={channel} className={ui.field}>
          <span className={styles[`channel${channel}`]}>{channel}</span>
          <select
            className={ui.select}
            aria-label={`Канал ${channel}`}
            value={value[slot] ?? bands[0]}
            onChange={(e) => {
              const next = [...value];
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
  const bidx = draft.bidx && draft.bidx.length >= 3 ? draft.bidx : detail.data_bands.slice(0, 3);
  const stretched = draft.rescale !== null;
  const stretchFor = (bands: number[]) => percentileRescale(detail, bands);

  return (
    <>
      <p className={ui.subTitle}>Порядок каналов</p>
      <BandTriple
        detail={detail}
        value={bidx}
        onChange={(next) => update({ bidx: next, rescale: stretched ? stretchFor(next) : null })}
      />

      <p className={ui.subTitle}>Ресемплинг</p>
      <div className={ui.segmented} role="group" aria-label="Метод ресемплинга">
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
          disabled={!stretched && stretchFor(bidx) === null}
          onChange={(e) => update({ rescale: e.target.checked ? stretchFor(bidx) : null })}
        />
        Авто-растяжение p2–p98
      </label>
      {!stretched && stretchFor(bidx) === null && (
        <p className={ui.hint}>Нет статистики по выбранным каналам для растяжения.</p>
      )}
    </>
  );
}

function ContinuousControls({
  detail,
  draft,
  update,
  colormaps,
}: KindProps & { colormaps: ColormapPreset[] }) {
  const band = draft.bidx?.[0] ?? detail.data_bands[0] ?? 1;
  const stat = detail.bands_stats.find((s) => s.band_index === band) ?? detail.bands_stats[0];
  const range = parseRescale(draft.rescale)[0] ?? (stat ? [stat.min, stat.max] : [0, 1]);
  const isDem = detail.raster_kind === "dem_elevation";
  const fallbackColormap = isDem ? "terrain" : detail.sub_kind === "index" ? "rdylgn" : "inferno";
  const colormapId = draft.colormap ?? fallbackColormap;
  const stops = colormaps.find((c) => c.id === colormapId)?.stops;

  return (
    <>
      <ColormapPicker
        colormaps={colormaps}
        value={colormapId}
        onChange={(id) => update({ colormap: id })}
      />

      <RangeEditor
        range={range as [number, number]}
        unit={isDem ? "м" : undefined}
        autoLabel={isDem ? "Авто (p2–p98)" : "p2–p98"}
        autoRange={stat ? [stat.p2, stat.p98] : null}
        onChange={(next) => update({ rescale: formatRescale([next]) })}
      />

      <ColorLegend
        stops={stops}
        min={range[0]}
        max={range[1]}
        unit={isDem ? "м" : undefined}
        title={isDem ? "Высота, м" : (stat?.description ?? "Значение")}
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
            Hillshade (отмывка рельефа)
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
            label="Z-фактор"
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
    </>
  );
}

function MultispectralControls({
  detail,
  draft,
  update,
  colormaps,
  expressionPresets,
}: KindProps & { colormaps: ColormapPreset[]; expressionPresets: ExpressionPreset[] }) {
  const presets = useMemo(
    () => buildQuickPresets(detail, expressionPresets),
    [detail, expressionPresets],
  );
  const mode = draft.expression ? "expression" : "rgb";
  const [expressionText, setExpressionText] = useState(draft.expression ?? "");
  const [rescaleText, setRescaleText] = useState(draft.rescale ?? "");
  const expressionError =
    mode === "expression" ? validateExpression(expressionText, detail.band_count) : null;
  const bidx = draft.bidx && draft.bidx.length >= 3 ? draft.bidx : detail.data_bands.slice(0, 3);

  const applyPatch = (patch: Partial<RenderParams>) => {
    if (patch.expression !== undefined) setExpressionText(patch.expression ?? "");
    if (patch.rescale !== undefined) setRescaleText(patch.rescale ?? "");
    update(patch);
  };

  const switchMode = (next: "rgb" | "expression") => {
    if (next === mode) return;
    if (next === "rgb") {
      const truePreset = presets.find((p) => p.id === "true_color" && p.params);
      applyPatch(truePreset?.params ?? { bidx, expression: null, rescale: null, colormap: null });
      return;
    }
    const index = presets.find((p) => p.params?.expression);
    applyPatch(
      index?.params ?? { bidx: null, expression: "b1", rescale: null, colormap: "viridis" },
    );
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
          Композит R/G/B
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

      <p className={ui.subTitle}>Пресеты</p>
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
              onClick={() => preset.params && applyPatch(preset.params)}
            >
              {preset.name}
            </button>
          );
        })}
      </div>

      {mode === "rgb" ? (
        <>
          <BandTriple
            detail={detail}
            value={bidx}
            onChange={(next) =>
              applyPatch({ bidx: next, expression: null, rescale: percentileRescale(detail, next) })
            }
          />
        </>
      ) : (
        <>
          <label className={ui.field}>
            Формула (b1..b{detail.band_count})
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
          {expressionError && <p className={ui.errorText}>{expressionError}</p>}
          <ColormapPicker
            colormaps={colormaps}
            value={draft.colormap ?? "rdylgn"}
            onChange={(id) => update({ colormap: id })}
          />
        </>
      )}

      <label className={ui.field}>
        Rescale ({mode === "rgb" ? "min,max на канал через «;»" : "min,max"})
        <input
          className={`${ui.input} ${ui.mono}`}
          value={rescaleText}
          placeholder={mode === "rgb" ? "1900,17500;2400,16800;1800,14200" : "-0.2,0.9"}
          spellCheck={false}
          onChange={(e) => {
            const text = e.target.value;
            setRescaleText(text);
            if (!text.trim()) update({ rescale: null });
            else if (parseRescale(text).length > 0) update({ rescale: text.trim() });
          }}
        />
      </label>

      {mode === "expression" && (
        <ColorLegend
          stops={colormaps.find((c) => c.id === (draft.colormap ?? "rdylgn"))?.stops}
          min={parseRescale(draft.rescale)[0]?.[0] ?? -1}
          max={parseRescale(draft.rescale)[0]?.[1] ?? 1}
          title="Значение индекса"
        />
      )}
    </>
  );
}

export function CategoryLegend({ detail }: { detail: LayerDetail }) {
  const [focused, setFocused] = useState<number | null>(null);
  const categories = detail.categories ?? [];

  if (categories.length === 0) {
    return <p className={ui.hint}>Классы не описаны в метаданных слоя.</p>;
  }

  return (
    <>
      <p className={ui.subTitle}>Легенда классов</p>
      <ul className={styles.categoryList} aria-label="Легенда классов">
        {categories.map((item) => {
          const active = focused === item.value;
          return (
            <li key={item.value}>
              <button
                type="button"
                className={`${styles.categoryRow} ${active ? styles.categoryRowActive : ""}`}
                aria-pressed={active}
                onClick={() => setFocused(active ? null : item.value)}
              >
                <span
                  className={styles.swatch}
                  style={{ background: item.color_hex }}
                  aria-hidden="true"
                />
                <span className={styles.categoryLabel}>{item.label}</span>
                <span className={`${styles.categoryValue} tabular`}>{item.value}</span>
                <span className={`${styles.categoryPercent} tabular`}>
                  {item.pixel_percent === null ? "—" : `${formatNumber(item.pixel_percent, 1)}%`}
                </span>
                <span className={styles.categoryBar} aria-hidden="true">
                  <span
                    style={{
                      width: `${Math.min(100, item.pixel_percent ?? 0)}%`,
                      background: item.color_hex,
                    }}
                  />
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      <p className={ui.hint}>Ресемплинг nearest: границы классов не размываются.</p>
    </>
  );
}

function ColormapPicker({
  colormaps,
  value,
  onChange,
}: {
  colormaps: ColormapPreset[];
  value: string;
  onChange: (id: string) => void;
}) {
  if (colormaps.length === 0) {
    return <p className={ui.hint}>Палитры загружаются…</p>;
  }
  return (
    <div className={ui.field}>
      <span>Палитра (colormap)</span>
      <div className={styles.colormapGrid} role="radiogroup" aria-label="Палитра">
        {colormaps.map((cmap) => (
          <button
            key={cmap.id}
            type="button"
            role="radio"
            aria-checked={cmap.id === value}
            className={`${styles.colormapOption} ${cmap.id === value ? styles.colormapActive : ""}`}
            onClick={() => onChange(cmap.id)}
          >
            <span className={styles.gradient} style={{ background: gradientCss(cmap.stops) }} />
            <span className={styles.colormapName}>{cmap.name}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

function RangeEditor({
  range,
  unit,
  autoLabel,
  autoRange,
  onChange,
}: {
  range: [number, number];
  unit?: string;
  autoLabel: string;
  autoRange: [number, number] | null;
  onChange: (range: [number, number]) => void;
}) {
  const [lo, hi] = range;
  const [text, setText] = useState<[string, string]>([String(lo), String(hi)]);

  // Follow external range changes (auto p2–p98, reset) without clobbering in-progress typing.
  useEffect(() => {
    setText((prev) =>
      Number(prev[0]) === lo && Number(prev[1]) === hi ? prev : [String(lo), String(hi)],
    );
  }, [lo, hi]);

  const edit = (slot: 0 | 1, value: string) => {
    const next: [string, string] = slot === 0 ? [value, text[1]] : [text[0], value];
    setText(next);
    const nextLo = Number.parseFloat(next[0]);
    const nextHi = Number.parseFloat(next[1]);
    if (Number.isFinite(nextLo) && Number.isFinite(nextHi) && nextLo < nextHi) {
      onChange([nextLo, nextHi]);
    }
  };

  return (
    <div className={styles.rangeRow}>
      <label className={ui.field}>
        Min{unit ? `, ${unit}` : ""}
        <input
          type="number"
          className={ui.input}
          value={text[0]}
          step="any"
          onChange={(e) => edit(0, e.target.value)}
        />
      </label>
      <label className={ui.field}>
        Max{unit ? `, ${unit}` : ""}
        <input
          type="number"
          className={ui.input}
          value={text[1]}
          step="any"
          onChange={(e) => edit(1, e.target.value)}
        />
      </label>
      <button
        type="button"
        className={ui.btn}
        disabled={!autoRange}
        onClick={() => autoRange && onChange(autoRange)}
      >
        {autoLabel}
      </button>
    </div>
  );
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
