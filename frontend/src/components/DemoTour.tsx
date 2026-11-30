import { useMemo, useState } from "react";

import type { LayerSummary } from "../types/api";
import { TOUR_STEPS, resolveTour, type ResolvedStep } from "../utils/tour";
import styles from "./DemoTour.module.css";
import ui from "./ui.module.css";

interface DemoTourProps {
  layers: LayerSummary[];
  /** Show the step on the globe: select, fly, apply its preset or relief. */
  onStep: (resolved: ResolvedStep) => void;
  onStop: () => void;
}

/** A guided walk through the jury files, one click per stop. */
export function DemoTour({ layers, onStep, onStop }: DemoTourProps) {
  const steps = useMemo(() => resolveTour(TOUR_STEPS, layers), [layers]);
  const [index, setIndex] = useState<number | null>(null);
  const current = index === null ? null : steps[index];

  const go = (next: number) => {
    const target = steps[next];
    if (!target) return;
    setIndex(next);
    onStep(target);
  };

  const stop = () => {
    setIndex(null);
    onStop();
  };

  return (
    <>
      <button
        type="button"
        className={`${ui.btn} ${current ? ui.btnActive : ""}`}
        disabled={steps.length === 0}
        title={steps.length === 0 ? "Файлы демо-сценария ещё не загружены" : undefined}
        onClick={() => (current ? stop() : go(0))}
      >
        Демо-тур
      </button>
      {current && index !== null && (
        <aside className={styles.card} aria-label="Демо-тур" aria-live="polite">
          <p className={styles.counter}>
            {index + 1} из {steps.length}
          </p>
          <h2 className={styles.title}>{current.step.title}</h2>
          <p className={styles.caption}>{current.step.caption}</p>
          <div className={styles.actions}>
            <button
              type="button"
              className={ui.btn}
              disabled={index === 0}
              onClick={() => go(index - 1)}
            >
              Назад
            </button>
            {index < steps.length - 1 ? (
              <button
                type="button"
                className={`${ui.btn} ${ui.btnPrimary}`}
                onClick={() => go(index + 1)}
              >
                Дальше
              </button>
            ) : null}
            <button type="button" className={ui.btn} onClick={stop}>
              Закончить тур
            </button>
          </div>
        </aside>
      )}
    </>
  );
}
