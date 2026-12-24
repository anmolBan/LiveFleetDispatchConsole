'use client';

import type { OrderView } from '@fleet/shared';
import { formatTime, isActive, statusText, willBeLate } from '@/lib/format';
import type { LiveState } from '@/lib/live-feed';
import { DriverSuggestions } from './driver-suggestions';

type Props = {
  orders: OrderView[];
  drivers: LiveState['drivers'];
  freeDrivers: LiveState['drivers'];
  onAssign: (orderId: number, driverId: number) => void;
  onSelectDriver: (driverId: number) => void;
};

export function OrderList({ orders, drivers, freeDrivers, onAssign, onSelectDriver }: Props) {
  const names = new Map(drivers.map((driver) => [driver.id, driver.name]));
  const freeIds = new Set(freeDrivers.map((driver) => driver.id));
  if (orders.length === 0) return <p className="p-4 text-sm text-slate-600">No open orders right now.</p>;
  return (
    <ul className="divide-y divide-slate-100">
      {orders.map((order) => (
        <li key={order.id} className="space-y-1 px-4 py-3 text-sm">
          <div className="flex items-baseline justify-between gap-2">
            <span className="font-medium">{order.code}</span>
            <span className="text-slate-600">{statusText(order)}</span>
          </div>
          <p>{order.pickupName} → {order.dropoffName}</p>
          <p className="text-slate-600">
            {order.zoneName ?? 'Outside zones'}, due {formatTime(order.deadline)}
            {order.eta && (
              <span className={willBeLate(order) ? 'font-medium text-red-700' : ''}>
                , ETA {formatTime(order.eta)}{willBeLate(order) && ' (late)'}
                {isActive(order) && order.delayMinutes > 0 && `, ${order.delayMinutes} min from incidents`}
              </span>
            )}
          </p>
          {order.status === 'created' ? (
            <>
              <select
                aria-label={`Assign a driver to ${order.code}`}
                value=""
                onChange={(event) => onAssign(order.id, Number(event.target.value))}
                className="w-full rounded-md border border-slate-300 bg-white px-2 py-1"
              >
                <option value="" disabled>Assign a driver…</option>
                {freeDrivers.map((driver) => (
                  <option key={driver.id} value={driver.id}>{driver.name} ({driver.vehicle})</option>
                ))}
              </select>
              <DriverSuggestions
                orderId={order.id}
                names={names}
                freeIds={freeIds}
                onAssign={(driverId) => onAssign(order.id, driverId)}
                onSelectDriver={onSelectDriver}
              />
            </>
          ) : (
            order.driverId !== null && (
              <button onClick={() => onSelectDriver(order.driverId!)} className="text-blue-700 hover:underline">
                {names.get(order.driverId) ?? `Driver ${order.driverId}`}
              </button>
            )
          )}
        </li>
      ))}
    </ul>
  );
}
