/**
 * Degrees east of `west` within bounds that may cross the antimeridian (`west > east`, e.g.
 * Chukotka `[170, 60, -170, 70]`): `lon = -175` is then 15° into the layer, not 345° outside it.
 */
export function lonOffset(lon: number, west: number): number {
  const offset = (((lon - west) % 360) + 360) % 360;
  // Keep the east edge itself inside: a full turn is 360, not 0, for a whole-world layer.
  return offset === 0 && lon !== west ? 360 : offset;
}

/** Longitude width of the bounds, positive even when they cross the antimeridian. */
export function lonSpan(west: number, east: number): number {
  return east >= west ? east - west : east + 360 - west;
}

export function boundsContain(
  [west, south, east, north]: [number, number, number, number],
  lon: number,
  lat: number,
): boolean {
  return lat >= south && lat <= north && lonOffset(lon, west) <= lonSpan(west, east);
}
