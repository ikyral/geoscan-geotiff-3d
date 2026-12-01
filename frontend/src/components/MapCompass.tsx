import { BoundingSphere, Cartesian2, Cartesian3, HeadingPitchRange, type Viewer } from "cesium";
import { useEffect, useRef, useState } from "react";

import { compassTarget, isTopView, type CompassAction } from "../utils/compass";
import ui from "./ui.module.css";
import styles from "./MapCompass.module.css";

const HINT = "Поворот и наклон: Ctrl + мышь или правая кнопка";

/** Point of the surface at the centre of the screen, or null when the camera looks at the sky. */
function screenCenter(viewer: Viewer): Cartesian3 | null {
  const scene = viewer.scene;
  const canvas = scene.canvas;
  const px = new Cartesian2(canvas.clientWidth / 2, canvas.clientHeight / 2);
  if (scene.pickPositionSupported) {
    const p = scene.pickPosition(px);
    if (p) return p;
  }
  const ray = viewer.camera.getPickRay(px);
  return (
    (ray ? scene.globe.pick(ray, scene) : undefined) ??
    viewer.camera.pickEllipsoid(px, scene.globe.ellipsoid) ??
    null
  );
}

export function MapCompass({ viewer }: { viewer: Viewer | null }) {
  const arrowRef = useRef<HTMLSpanElement>(null);
  const [top, setTop] = useState(true);

  // The arrow follows the camera without React re-renders; only the 2D/3D label is state.
  useEffect(() => {
    if (!viewer || viewer.isDestroyed()) return;
    const camera = viewer.camera;
    const previous = camera.percentageChanged;
    camera.percentageChanged = 0.001;
    let lastHeading = Number.NaN;
    const sync = () => {
      const heading = camera.heading;
      if (heading !== lastHeading && arrowRef.current) {
        lastHeading = heading;
        arrowRef.current.style.transform = `rotate(${-heading}rad)`;
      }
      setTop(isTopView(camera.pitch));
    };
    sync();
    const remove = camera.changed.addEventListener(sync);
    const removeMoveEnd = camera.moveEnd.addEventListener(sync);
    return () => {
      remove();
      removeMoveEnd();
      if (!viewer.isDestroyed()) camera.percentageChanged = previous;
    };
  }, [viewer]);

  const act = (action: CompassAction) => {
    if (!viewer || viewer.isDestroyed()) return;
    const center = screenCenter(viewer);
    if (!center) return;
    const camera = viewer.camera;
    const range = Cartesian3.distance(camera.positionWC, center);
    const target = compassTarget(action, camera.heading, camera.pitch);
    const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    camera.flyToBoundingSphere(new BoundingSphere(center, 0), {
      offset: new HeadingPitchRange(target.heading, target.pitch, range),
      duration: reduceMotion ? 0 : 0.4,
    });
    viewer.scene.requestRender();
  };

  const button = (action: CompassAction, label: string, content: React.ReactNode) => (
    <button
      type="button"
      className={`${ui.iconBtn} ${styles.button}`}
      aria-label={label}
      title={label}
      onClick={() => act(action)}
    >
      {content}
    </button>
  );

  return (
    <div className={styles.root} role="group" aria-label="Компас" title={HINT}>
      {button("left", "Повернуть влево на 30°", "↺")}
      {button(
        "north",
        "Развернуть на север",
        <span ref={arrowRef} className={styles.arrow} aria-hidden="true">
          <svg viewBox="0 0 16 16" width="16" height="16">
            <path d="M8 1 L12 9 H4 Z" fill="var(--brick, #c0392b)" />
            <path d="M8 15 L4 9 H12 Z" fill="currentColor" />
          </svg>
        </span>,
      )}
      {button("right", "Повернуть вправо на 30°", "↻")}
      {button("tilt", top ? "Наклонить, 3D" : "Вид сверху, 2D", top ? "3D" : "2D")}
    </div>
  );
}
