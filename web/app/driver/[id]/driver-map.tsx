'use client';

import type { LonLat, OrderView } from '@fleet/shared';
import * as maplibregl from 'maplibre-gl';
import type { GeoJSONSource } from 'maplibre-gl';
import { useEffect, useRef, useState } from 'react';
import { GlidingPoint } from '@/lib/glide';
import { collection, line, loadStyle, STOP_COLOURS, stopsLayer } from '@/lib/map';

type Props = { position: LonLat; route: LonLat[]; order: OrderView | null };

/** The way to the next stop. The map follows the driver until it is moved by hand. */
export default function DriverMap({ position, route, order }: Props) {
  const container = useRef<HTMLDivElement>(null);
  const start = useRef(position);
  const driver = useRef<GlidingPoint | null>(null);
  const [map, setMap] = useState<maplibregl.Map | null>(null);
  const [following, setFollowing] = useState(true);

  useEffect(() => {
    let created: maplibregl.Map | null = null;
    let cancelled = false;
    void loadStyle().then((style) => {
      if (cancelled) return;
      const view = new maplibregl.Map({ container: container.current!, style, center: start.current, zoom: 14.5 });
      created = view;
      view.on('dragstart', () => setFollowing(false));
      view.on('load', () => {
        for (const id of ['route', 'stops']) view.addSource(id, { type: 'geojson', data: collection([]) });
        view.addLayer({ id: 'route', type: 'line', source: 'route', paint: { 'line-color': '#7c3aed', 'line-width': 6, 'line-opacity': 0.7 } });
        view.addLayer(stopsLayer);
        setMap(view);
      });
    });
    return () => {
      cancelled = true;
      created?.remove();
    };
  }, []);

  useEffect(() => {
    if (driver.current) driver.current.moveTo(position);
    else driver.current = new GlidingPoint(position);
  }, [position]);

  useEffect(() => {
    if (!map) return;
    const element = document.createElement('div');
    element.className = 'size-5 rounded-full border-3 border-white bg-blue-600 shadow-md';
    const marker = new maplibregl.Marker({ element }).setLngLat(driver.current!.at(performance.now())).addTo(map);
    let frame = requestAnimationFrame(function draw(time) {
      const place = driver.current!.at(time);
      marker.setLngLat(place);
      if (following) map.setCenter(place);
      frame = requestAnimationFrame(draw);
    });
    return () => {
      cancelAnimationFrame(frame);
      marker.remove();
    };
  }, [map, following]);

  useEffect(() => {
    map?.getSource<GeoJSONSource>('route')?.setData(line(route));
  }, [map, route]);

  useEffect(() => {
    map?.getSource<GeoJSONSource>('stops')?.setData(
      collection(
        order
          ? (['pickup', 'dropoff'] as const).map((stop) => ({
              type: 'Feature',
              properties: { colour: STOP_COLOURS[stop] },
              geometry: { type: 'Point', coordinates: order[stop] },
            }))
          : [],
      ),
    );
  }, [map, order]);

  return (
    <div className="relative h-full">
      <div ref={container} className="h-full w-full" aria-label="Map of your route" />
      {!following && (
        <button
          onClick={() => setFollowing(true)}
          className="absolute right-3 bottom-8 min-h-11 rounded-full bg-white px-4 font-medium shadow-md hover:bg-slate-50"
        >
          Centre on me
        </button>
      )}
    </div>
  );
}
