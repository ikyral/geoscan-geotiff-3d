/** All data bands of the layer are empty: the file holds only NoData pixels. */
export function hasNoValidPixels(stats: Array<{ valid_percent: number }>): boolean {
  return stats.length > 0 && stats.every((stat) => stat.valid_percent <= 0);
}
