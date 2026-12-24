'use client';

import { INCIDENT_NAMES, type DriverTrack, type LonLat, type OrderView } from '@fleet/shared';
import * as maplibregl from 'maplibre-gl';
import type { GeoJSONSource } from 'maplibre-gl';
import { useEffect, useRef, useState } from 'react';
import { isActive } from '@/lib/format';
import { GlidingPoint } from '@/lib/glide';
import type { LiveFeed, LiveState } from '@/lib/live-feed';
import type { Draft } from './order-form';
import { circle, collection, line, loadStyle, STOP_COLOURS, stopsLayer } from '@/lib/map';

const CENTRE: LonLat = [77.6, 12.97];
const NO_SIGNAL_AFTER_MS = 10_000;

export const DRIVER_COLOURS = { free: '#15803d', offered: '#d97706', busy: '#2563eb', noSignal: '#94a3b8' };

type Marker = { point: GlidingPoint; seenAt: number };

type Props = {
  feed: LiveFeed;
  state: LiveState;
  selectedId: number | null;
  track: DriverTrack | null;
  onSelect: (driverId: number | null) => void;
  /** Only these drivers are drawn in full colour. Null means all. */
  highlighted: Set<number> | null;
  /** The stops of an order that is being created. */
  draft: Draft | null;
  /** When set, a click chooses a point instead of a driver. */
  onPickPoint: ((point: LonLat) => void) | null;
};

function addLayers(map: maplibregl.Map): void {
  for (const id of ['zones', 'incidents', 'trail', 'route', 'stops', 'drivers']) map.addSource(id, { type: 'geojson', data: collection([]) });
  map.addLayer({ id: 'zones', type: 'fill', source: 'zones', paint: { 'fill-color': ['get', 'colour'], 'fill-opacity': 0.08 } });
  map.addLayer({ id: 'zone-borders', type: 'line', source: 'zones', paint: { 'line-color': ['get', 'colour'], 'line-width': 1.5 } });
  map.addLayer({ id: 'incidents', type: 'fill', source: 'incidents', paint: { 'fill-color': '#dc2626', 'fill-opacity': 0.25 } });
  map.addLayer({ id: 'trail', type: 'line', source: 'trail', paint: { 'line-color': '#64748b', 'line-width': 3, 'line-dasharray': [1, 1] } });
  map.addLayer({ id: 'route', type: 'line', source: 'route', paint: { 'line-color': '#7c3aed', 'line-width': 5, 'line-opacity': 0.7 } });
  map.addLayer(stopsLayer);
  map.addLayer({
    id: 'drivers', type: 'circle', source: 'drivers',
    paint: {
      'circle-radius': ['case', ['get', 'selected'], 10, 6.5],
      'circle-color': ['get', 'colour'],
      'circle-opacity': ['get', 'opacity'],
      'circle-stroke-opacity': ['get', 'opacity'],
      'circle-stroke-width': ['case', ['get', 'selected'], 3, 1.5],
      'circle-stroke-color': ['case', ['get', 'selected'], '#0f172a', '#ffffff'],
    },
  });
}

const ZONE_COLOURS = ['#0369a1', '#b45309', '#be185d', '#4d7c0f', '#6d28d9'];

export default function LiveMap({ feed, state, selectedId, track, onSelect, highlighted, draft, onPickPoint }: Props) {
  const container = useRef<HTMLDivElement>(null);
  const [map, setMap] = useState<maplibregl.Map | null>(null);
  const markers = useRef(new Map<number, Marker>());
  const click = useRef({ onSelect, onPickPoint });
  const appearance = useRef({ selectedId, highlighted, status: new Map<number, 'offered' | 'busy'>() });

  useEffect(() => {
    click.current = { onSelect, onPickPoint };
    const status = new Map<number, 'offered' | 'busy'>();
    for (const order of state.orders) {
      if (order.driverId !== null && isActive(order)) status.set(order.driverId, order.assignmentStatus === 'offered' ? 'offered' : 'busy');
    }
    appearance.current = { selectedId, highlighted, status };
  }, [onSelect, onPickPoint, selectedId, highlighted, state.orders]);

  useEffect(() => {
    if (map) map.getCanvas().style.cursor = onPickPoint ? 'crosshair' : '';
  }, [map, onPickPoint]);

  // Create the map once
  useEffect(() => {
    let created: maplibregl.Map | null = null;
    let cancelled = false;
    void loadStyle().then((style) => {
      if (cancelled) return;
      const view = new maplibregl.Map({ container: container.current!, style, center: CENTRE, zoom: 11.6 });
      created = view;
      view.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-left');
      view.on('load', () => {
        addLayers(view);
        setMap(view);
      });
      view.on('click', (event) => {
        const { onSelect: select, onPickPoint: pick } = click.current;
        if (pick) return pick([event.lngLat.lng, event.lngLat.lat]);
        if (!view.getLayer('drivers')) return;
        const { x, y } = event.point;
        const [hit] = view.queryRenderedFeatures([[x - 8, y - 8], [x + 8, y + 8]], { layers: ['drivers'] });
        select(hit ? Number(hit.properties.id) : null);
      });
    });
    return () => {
      cancelled = true;
      created?.remove();
    };
  }, []);

  // Start from the snapshot; live updates take over from there
  useEffect(() => {
    const latest = Math.max(0, ...state.drivers.map((driver) => driver.at));
    markers.current = new Map(
      state.drivers.map((driver) => [driver.id, { point: new GlidingPoint(driver.position), seenAt: driver.at || latest }]),
    );
  }, [state.drivers]);

  // Glide every driver from where it is drawn now to its newest position
  useEffect(() => {
    if (!map) return;
    let clock = 0;
    const unsubscribe = feed.onPositions((message) => {
      clock = message.now;
      for (const { id, at, position } of message.drivers) {
        const marker = markers.current.get(id);
        if (!marker) continue;
        marker.point.moveTo(position);
        marker.seenAt = at;
      }
    });

    let frame = requestAnimationFrame(function draw(time) {
      const { selectedId: selected, highlighted: full, status } = appearance.current;
      map.getSource<GeoJSONSource>('drivers')?.setData(
        collection(
          [...markers.current].map(([id, marker]) => {
            const hasSignal = clock - marker.seenAt < NO_SIGNAL_AFTER_MS;
            return {
              type: 'Feature',
              properties: { id, selected: id === selected, opacity: !full || full.has(id) || id === selected ? 1 : 0.2, colour: DRIVER_COLOURS[hasSignal ? (status.get(id) ?? 'free') : 'noSignal'] },
              geometry: { type: 'Point', coordinates: marker.point.at(time) },
            };
          }),
        ),
      );
      frame = requestAnimationFrame(draw);
    });
    return () => {
      unsubscribe();
      cancelAnimationFrame(frame);
    };
  }, [map, feed]);

  useEffect(() => {
    if (!map) return;
    map.getSource<GeoJSONSource>('zones')?.setData(
      collection(
        state.zones.map((zone, index) => ({
          type: 'Feature',
          properties: { colour: ZONE_COLOURS[index % ZONE_COLOURS.length] },
          geometry: zone.area,
        })),
      ),
    );
    const labels = state.zones.map((zone, index) => {
      const element = document.createElement('div');
      element.textContent = zone.name;
      element.className = 'pointer-events-none rounded bg-white/80 px-1.5 text-xs font-semibold';
      element.style.color = ZONE_COLOURS[index % ZONE_COLOURS.length]!;
      const corners = zone.area.coordinates[0]!;
      const west = Math.min(...corners.map((corner) => corner[0]));
      const north = Math.max(...corners.map((corner) => corner[1]));
      return new maplibregl.Marker({ element, anchor: 'top-left', offset: [4, 4] }).setLngLat([west, north]).addTo(map);
    });
    return () => labels.forEach((label) => label.remove());
  }, [map, state.zones]);

  useEffect(() => {
    if (!map) return;
    map.getSource<GeoJSONSource>('incidents')?.setData(
      collection(
        state.incidents.filter(({ radiusM }) => radiusM > 0).map(({ position, radiusM }) => ({
          type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [circle(position, radiusM)] },
        })),
      ),
    );
    const labels = state.incidents.map((incident) => {
      const element = document.createElement('div');
      element.textContent = INCIDENT_NAMES[incident.type];
      element.className = 'pointer-events-none rounded bg-red-700 px-1.5 py-0.5 text-xs font-semibold text-white shadow';
      return new maplibregl.Marker({ element, anchor: 'bottom', offset: [0, -10] }).setLngLat(incident.position).addTo(map);
    });
    return () => labels.forEach((label) => label.remove());
  }, [map, state.incidents]);

  useEffect(() => {
    const order = state.orders.find((candidate: OrderView) => isActive(candidate) && candidate.driverId === selectedId);
    map?.getSource<GeoJSONSource>('route')?.setData(line(track?.route ?? []));
    map?.getSource<GeoJSONSource>('trail')?.setData(line(track?.trail ?? []));
    const shown = draft ?? order;
    map?.getSource<GeoJSONSource>('stops')?.setData(
      collection(
        (['pickup', 'dropoff'] as const).flatMap((stop) =>
          shown?.[stop]
            ? [{ type: 'Feature', properties: { colour: STOP_COLOURS[stop] }, geometry: { type: 'Point', coordinates: shown[stop] } }]
            : [],
        ),
      ),
    );
  }, [map, track, selectedId, state.orders, draft]);

  return <div ref={container} className="h-full w-full" aria-label="Live map of all drivers" />;
}
