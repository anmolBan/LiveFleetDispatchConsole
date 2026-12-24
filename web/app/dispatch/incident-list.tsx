'use client';

import { INCIDENT_NAMES, type Incident, type OrderView } from '@fleet/shared';
import { useState } from 'react';
import { formatTime, isActive, willBeLate } from '@/lib/format';
import type { LiveState } from '@/lib/live-feed';

type Props = {
  incidents: Incident[];
  orders: OrderView[];
  drivers: LiveState['drivers'];
  onResolve: (incidentId: number) => Promise<void>;
  onSelectDriver: (driverId: number) => void;
};

/** What drivers reported, newest first, and which orders arrive later because of it. */
export function IncidentList({ incidents, orders, drivers, onResolve, onSelectDriver }: Props) {
  const [resolving, setResolving] = useState<number | null>(null);
  if (incidents.length === 0) return null;

  async function resolve(id: number) {
    setResolving(id);
    await onResolve(id);
    setResolving(null);
  }

  return (
    <section className="border-b border-slate-200 bg-amber-50 px-4 py-3 text-sm">
      <h2 className="text-base font-semibold">Incidents ({incidents.length})</h2>
      <ul className="divide-y divide-amber-200">
        {incidents.toReversed().map((incident) => {
          const affected = orders.filter((order) => isActive(order) && order.incidentIds.includes(incident.id));
          return (
            <li key={incident.id} className="space-y-1 py-2">
              <div className="flex items-baseline justify-between gap-2">
                <span className="font-medium">{INCIDENT_NAMES[incident.type]}, {incident.place.replace(/^Near/, 'near')}</span>
                <button
                  onClick={() => void resolve(incident.id)}
                  disabled={resolving === incident.id}
                  className="shrink-0 text-blue-700 hover:underline disabled:opacity-60"
                >
                  Solved
                </button>
              </div>
              <p>{incident.delayMinutes} min delay{incident.delayEstimated && ' (usual for this problem, the driver gave no time)'}</p>
              <p className="text-slate-700">
                “{incident.transcript}”{' '}
                <button onClick={() => onSelectDriver(incident.driverId)} className="text-blue-700 hover:underline">
                  {drivers.find(({ id }) => id === incident.driverId)?.name ?? `Driver ${incident.driverId}`}
                </button>
                , {formatTime(incident.createdAt)}{incident.source === 'voice' && ', voice note'}
              </p>
              {affected.length === 0 ? <p className="text-slate-700">No order is delayed by it now.</p> : (
                <ul>
                  {affected.map((order) => (
                    <li key={order.id} className={willBeLate(order) ? 'font-medium text-red-700' : ''}>
                      {order.code}: now {formatTime(order.eta!)}, {order.delayMinutes} min later{willBeLate(order) && ' (late)'}
                    </li>
                  ))}
                </ul>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
