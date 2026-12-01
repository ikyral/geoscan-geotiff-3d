/** Camera orbit math for the map compass: angles in radians, heading clockwise from north. */

const TWO_PI = Math.PI * 2;
export const ROTATE_STEP_RAD = (30 * Math.PI) / 180;
export const PITCH_TOP_RAD = -Math.PI / 2;
export const PITCH_OBLIQUE_RAD = (-45 * Math.PI) / 180;
/** Steeper than this counts as the top view for the 2D / 3D switch. */
const TOP_VIEW_LIMIT_RAD = (-70 * Math.PI) / 180;

export type CompassAction = "left" | "right" | "north" | "tilt";

/** Heading wrapped into [0, 2π). */
export function normalizeHeading(heading: number): number {
  const h = heading % TWO_PI;
  return h < 0 ? h + TWO_PI : h;
}

export function isTopView(pitch: number): boolean {
  return pitch <= TOP_VIEW_LIMIT_RAD;
}

/** Heading and pitch the camera flies to for a compass button. */
export function compassTarget(
  action: CompassAction,
  heading: number,
  pitch: number,
): { heading: number; pitch: number } {
  switch (action) {
    case "left":
      return { heading: normalizeHeading(heading - ROTATE_STEP_RAD), pitch };
    case "right":
      return { heading: normalizeHeading(heading + ROTATE_STEP_RAD), pitch };
    case "north":
      return { heading: 0, pitch };
    case "tilt":
      return {
        heading: normalizeHeading(heading),
        pitch: isTopView(pitch) ? PITCH_OBLIQUE_RAD : PITCH_TOP_RAD,
      };
  }
}
