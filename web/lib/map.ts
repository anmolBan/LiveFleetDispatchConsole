import { moveBy, type LonLat } from '@fleet/shared';
import type { FeatureCollection } from 'geojson';
import * as maplibregl from 'maplibre-gl';
import type { CircleLayerSpecification, StyleSpecification } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';

const STYLE_URL = 'https://tiles.openfreemap.org/styles/positron';

// Bundling moves the map's background worker, so the map has to be told where it is
maplibregl.setWorkerUrl(new URL('maplibre-gl/dist/maplibre-gl-worker.mjs', import.meta.url).href);

export const STOP_COLOURS = { pickup: '#d97706', dropoff: '#dc2626' };

export const stopsLayer: CircleLayerSpecification = {
  id: 'stops', type: 'circle', source: 'stops',
  paint: { 'circle-radius': 5, 'circle-color': '#ffffff', 'circle-stroke-width': 3, 'circle-stroke-color': ['get', 'colour'] },
};

export const collection = (features: FeatureCollection['features']): FeatureCollection => ({ type: 'FeatureCollection', features });

export const line = (coordinates: LonLat[]) =>
  collection(coordinates.length > 1 ? [{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates } }] : []);

export const circle = (centre: LonLat, radiusM: number): LonLat[] =>
  Array.from({ length: 49 }, (_, i) => moveBy(centre, radiusM * Math.cos((i * Math.PI) / 24), radiusM * Math.sin((i * Math.PI) / 24)));

/** The street map, or a plain background if the map service cannot be reached. */
export async function loadStyle(): Promise<StyleSpecification> {
  try {
    const response = await fetch(STYLE_URL, { signal: AbortSignal.timeout(8000) });
    if (response.ok) return (await response.json()) as StyleSpecification;
  } catch {
    // handled below
  }
  return { version: 8, sources: {}, layers: [{ id: 'background', type: 'background', paint: { 'background-color': '#e2e8f0' } }] };
}
