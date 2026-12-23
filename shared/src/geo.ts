/** [longitude, latitude], the order used by GeoJSON, OSRM and MapLibre. */
export type LonLat = [number, number];

const METRES_PER_DEGREE = 111_195;
const radians = (degrees: number) => (degrees * Math.PI) / 180;

/** East and north distance in metres. Accurate enough within one city. */
function offsetBetween(from: LonLat, to: LonLat): { east: number; north: number } {
  return {
    east: (to[0] - from[0]) * METRES_PER_DEGREE * Math.cos(radians((from[1] + to[1]) / 2)),
    north: (to[1] - from[1]) * METRES_PER_DEGREE,
  };
}

export function distanceM(from: LonLat, to: LonLat): number {
  const { east, north } = offsetBetween(from, to);
  return Math.hypot(east, north);
}

/** Compass direction in degrees: 0 is north, 90 is east. */
export function bearing(from: LonLat, to: LonLat): number {
  const { east, north } = offsetBetween(from, to);
  return ((Math.atan2(east, north) * 180) / Math.PI + 360) % 360;
}

export function moveBy(from: LonLat, east: number, north: number): LonLat {
  return [
    from[0] + east / (METRES_PER_DEGREE * Math.cos(radians(from[1]))),
    from[1] + north / METRES_PER_DEGREE,
  ];
}
