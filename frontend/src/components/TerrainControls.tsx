import ui from "./ui.module.css";

export interface TerrainState {
  active: boolean;
  exaggeration: number;
}

interface TerrainControlsProps extends TerrainState {
  onChange: (next: TerrainState) => void;
}

/** One click turns a DEM into the globe's relief; the slider stretches heights for visibility. */
export function TerrainControls({ active, exaggeration, onChange }: TerrainControlsProps) {
  return (
    <section className={ui.section} aria-label="Рельеф">
      <div className={ui.sectionHeader}>
        <h2 className={ui.sectionTitle}>Рельеф</h2>
        <button
          type="button"
          className={`${ui.btn} ${active ? ui.btnActive : ""}`}
          aria-pressed={active}
          onClick={() => onChange({ active: !active, exaggeration })}
        >
          Рельеф в 3D
        </button>
      </div>
      <p className={ui.hint}>
        Высоты из этого же файла становятся поверхностью глобуса, снимок ложится поверх. Без Cesium
        Ion: тайлы высот отдаёт наш сервер.
      </p>
      {active && (
        <label className={ui.range}>
          <span className={ui.rangeHeader}>
            Преувеличение высоты
            <span className={`${ui.rangeValue} tabular`}>×{exaggeration}</span>
          </span>
          <input
            type="range"
            min={1}
            max={10}
            step={0.5}
            value={exaggeration}
            onChange={(e) => onChange({ active, exaggeration: Number(e.target.value) })}
          />
        </label>
      )}
    </section>
  );
}
