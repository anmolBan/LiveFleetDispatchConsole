'use client';

import type { DriverSession, DriverView } from '@/lib/driver-session';
import { useState } from 'react';
import { formatTime } from '@/lib/format';

const button = 'min-h-14 w-full rounded-xl px-4 text-lg font-semibold disabled:cursor-not-allowed disabled:opacity-50';
const primary = `${button} bg-blue-600 text-white hover:bg-blue-700`;

function duration(seconds: number): string {
  if (seconds < 60) return 'less than a minute';
  const minutes = Math.round(seconds / 60);
  return minutes === 1 ? '1 minute' : `${minutes} minutes`;
}

/** The one thing the driver has to do now. */
export function Task({ view, session }: { view: DriverView; session: DriverSession }) {
  const { work, now, speed, arrived, secondsLeft, connection, answering } = view;
  if (!work) {
    return (
      <div className="space-y-1">
        <h2 className="text-xl font-semibold">Waiting for an order</h2>
        <p className="text-slate-600">New orders appear here by themselves.</p>
      </div>
    );
  }

  const { order, offer } = work;
  if (offer) {
    // The offer ends on the simulated clock, but a person cares about real seconds
    const seconds = Math.max(0, Math.ceil((offer.expiresAt - now) / 1000 / speed));
    const blocked = connection !== 'online' || answering || seconds === 0;
    return (
      <div className="space-y-4">
        <div className="flex items-baseline justify-between gap-3">
          <h2 role="alert" className="text-xl font-semibold">New order {order.code}</h2>
          <p className="text-lg font-semibold tabular-nums text-amber-800" role="timer">{seconds} s</p>
        </div>
        <dl className="space-y-2">
          <Stop label="Pick up" name={order.pickupName} dot="border-amber-600" />
          <Stop label="Deliver" name={order.dropoffName} dot="border-red-600" />
        </dl>
        <p className="text-slate-600">Deliver by {formatTime(order.deadline)}</p>
        <div className="grid grid-cols-2 gap-3">
          <button onClick={() => session.reject()} disabled={blocked} className={`${button} border border-slate-300 bg-white hover:bg-slate-50`}>
            Reject
          </button>
          <button onClick={() => session.accept()} disabled={blocked} className={primary}>
            {answering ? 'Sending…' : 'Accept'}
          </button>
        </div>
      </div>
    );
  }

  const toPickup = order.status === 'assigned';
  return (
    <div className="space-y-4">
      <div>
        <p className="text-slate-600">{toPickup ? 'Pick up' : 'Deliver'} {order.code}</p>
        <h2 className="text-xl font-semibold">{toPickup ? order.pickupName : order.dropoffName}</h2>
        <p className="mt-1 text-slate-600">
          {arrived ? 'You have arrived.' : `Arriving in ${duration(secondsLeft)}.`} Deliver by {formatTime(order.deadline)}.
        </p>
      </div>
      <button onClick={() => (toPickup ? session.pickedUp() : session.delivered())} disabled={!arrived} className={primary}>
        {toPickup ? 'Picked up' : 'Delivered'}
      </button>
      {toPickup && <GiveBack key={order.id} code={order.code} online={connection === 'online'} onConfirm={() => session.giveBack()} />}
    </div>
  );
}

/** Before the pickup a driver can still say no. Asks once more, because someone else then has to drive there. */
function GiveBack({ code, online, onConfirm }: { code: string; online: boolean; onConfirm: () => void }) {
  const [asking, setAsking] = useState(false);
  if (!asking) {
    return (
      <button onClick={() => setAsking(true)} disabled={!online} className="min-h-11 w-full font-medium text-red-700 hover:underline disabled:opacity-50">
        Cancel this order
      </button>
    );
  }
  return (
    <div role="group" aria-label={`Cancel ${code}`} className="space-y-3 rounded-xl bg-red-50 p-3">
      <p className="text-red-900">You will not drive for {code} any more. Another driver will get it.</p>
      <div className="grid grid-cols-2 gap-3">
        <button onClick={() => setAsking(false)} className={`${button} border border-slate-300 bg-white hover:bg-slate-50`}>Keep it</button>
        <button onClick={onConfirm} disabled={!online} className={`${button} bg-red-700 text-white hover:bg-red-800`}>Cancel it</button>
      </div>
    </div>
  );
}

function Stop({ label, name, dot }: { label: string; name: string; dot: string }) {
  return (
    <div className="flex items-center gap-3">
      <span className={`size-3.5 shrink-0 rounded-full border-3 bg-white ${dot}`} />
      <dt className="w-16 text-slate-600">{label}</dt>
      <dd className="font-medium">{name}</dd>
    </div>
  );
}
