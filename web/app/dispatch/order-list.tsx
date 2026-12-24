'use client';

import type { OrderView } from '@fleet/shared';
import { useState } from 'react';
import { formatTime, isActive, statusText, willBeLate } from '@/lib/format';
import type { LiveState } from '@/lib/live-feed';
import { DriverSuggestions } from './driver-suggestions';

type Props = {
  orders: OrderView[];
  drivers: LiveState['drivers'];
  freeDrivers: LiveState['drivers'];
  onAssign: (orderId: number, driverId: number) => void;
  onCancel: (orderId: number) => Promise<void>;
  onSelectDriver: (driverId: number) => void;
};

export function OrderList({ orders, drivers, freeDrivers, onAssign, onCancel, onSelectDriver }: Props) {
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
          {/* With the parcel already in the vehicle it is too late */}
          {order.status !== 'picked_up' && <CancelButton code={order.code} onCancel={() => onCancel(order.id)} />}
        </li>
      ))}
    </ul>
  );
}

/** Asks once more before cancelling, because a cancelled order does not come back. */
function CancelButton({ code, onCancel }: { code: string; onCancel: () => Promise<void> }) {
  const [step, setStep] = useState<'closed' | 'asking' | 'sending'>('closed');
  if (step === 'closed') {
    return (
      <button onClick={() => setStep('asking')} aria-label={`Cancel ${code}`} className="block text-red-700 hover:underline">
        Cancel order
      </button>
    );
  }
  return (
    <div role="group" aria-label={`Cancel ${code}`} className="flex flex-wrap items-center gap-2 rounded-md bg-red-50 px-2 py-1.5 text-red-900">
      <span>Cancel {code} for good?</span>
      <button
        onClick={async () => {
          setStep('sending');
          await onCancel();
          setStep('closed');
        }}
        disabled={step === 'sending'}
        className="rounded-md bg-red-700 px-2 py-1 font-medium text-white hover:bg-red-800 disabled:opacity-60"
      >
        Yes, cancel it
      </button>
      <button onClick={() => setStep('closed')} disabled={step === 'sending'} className="rounded-md border border-red-300 bg-white px-2 py-1 hover:bg-red-100">
        Keep it
      </button>
    </div>
  );
}
