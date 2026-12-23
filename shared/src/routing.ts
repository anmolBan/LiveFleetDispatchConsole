import type { LonLat } from './geo.ts';

/** One stretch between two stops. seconds[i] is the driving time from the start to points[i]. */
export type Leg = { points: LonLat[]; seconds: number[] };

type OsrmResponse = {
  code: string;
  routes?: {
    geometry: { coordinates: LonLat[] };
    legs: { duration: number; annotation: { duration: number[] } }[];
  }[];
};

/** Finds the fastest road route through the given stops: one leg per pair of stops. */
export async function findRoute(osrmUrl: string, stops: LonLat[]): Promise<Leg[]> {
  const path = stops.map(([lon, lat]) => `${lon.toFixed(6)},${lat.toFixed(6)}`).join(';');
  const response = await fetch(
    `${osrmUrl}/route/v1/driving/${path}?overview=full&geometries=geojson&annotations=duration`,
    { signal: AbortSignal.timeout(5000) },
  );
  const body = (await response.json()) as OsrmResponse;
  const route = body.routes?.[0];
  if (!route) throw new Error(`No route found: ${body.code}`);

  let start = 0;
  return route.legs.map((leg) => {
    const steps = leg.annotation.duration;
    const points = route.geometry.coordinates.slice(start, start + steps.length + 1);
    start += steps.length;

    // The leg's duration includes waiting at turns; spread that evenly over its steps.
    const driving = steps.reduce((sum, step) => sum + step, 0);
    const stretch = driving > 0 ? leg.duration / driving : 1;
    let elapsed = 0;
    return { points, seconds: [0, ...steps.map((step) => (elapsed += step * stretch))] };
  });
}

export const legSeconds = (leg: Leg): number => leg.seconds.at(-1) ?? 0;

/** Driving time and distance from every source to every destination. Null where no road leads there. */
export async function travelTable(
  osrmUrl: string,
  sources: LonLat[],
  destinations: LonLat[],
): Promise<{ seconds: (number | null)[][]; metres: (number | null)[][] }> {
  const path = [...sources, ...destinations].map(([lon, lat]) => `${lon.toFixed(6)},${lat.toFixed(6)}`).join(';');
  const from = sources.map((_, i) => i).join(';');
  const to = destinations.map((_, i) => sources.length + i).join(';');
  const response = await fetch(
    `${osrmUrl}/table/v1/driving/${path}?sources=${from}&destinations=${to}&annotations=duration,distance`,
    { signal: AbortSignal.timeout(5000) },
  );
  const body = (await response.json()) as { code: string; durations: (number | null)[][]; distances: (number | null)[][] };
  if (body.code !== 'Ok') throw new Error(`No travel times: ${body.code}`);
  return { seconds: body.durations, metres: body.distances };
}
