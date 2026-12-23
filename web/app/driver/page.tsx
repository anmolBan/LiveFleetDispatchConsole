'use client';

import type { DriverListItem } from '@fleet/shared';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { api, errorMessage } from '@/lib/api';

const REFRESH_EVERY_MS = 3000;

export default function ChooseDriverPage() {
  const [drivers, setDrivers] = useState<DriverListItem[] | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    const load = () =>
      api<DriverListItem[]>('/driver-app/drivers').then(
        (list) => {
          if (cancelled) return;
          setDrivers(list);
          setError('');
        },
        (failure) => !cancelled && setError(errorMessage(failure)),
      );
    void load();
    const timer = setInterval(load, REFRESH_EVERY_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  return (
    <main className="mx-auto min-h-dvh max-w-md bg-white shadow">
      <header className="px-4 pt-6 pb-3">
        <h1 className="text-2xl font-semibold">Which driver are you?</h1>
        <p className="mt-1 text-slate-600">You take over from the simulator until you stop driving.</p>
      </header>
      {error && <p role="alert" className="bg-red-50 px-4 py-2 text-red-800">{error}</p>}
      {!drivers && !error && <p className="px-4 py-3 text-slate-600">Loading…</p>}
      {drivers?.length === 0 && <p className="px-4 py-3 text-slate-600">No shift is running. Start the simulator.</p>}
      <ul className="divide-y divide-slate-100">
        {drivers?.map((driver) => (
          <li key={driver.id}>
            <Link href={`/driver/${driver.id}`} className="flex min-h-14 items-center justify-between gap-3 px-4 py-2 hover:bg-slate-50">
              <span>
                <span className="font-medium">{driver.name}</span>
                <span className="block text-sm text-slate-600">Driver {driver.id}, {driver.vehicle}</span>
              </span>
              <span className="text-sm text-slate-600">
                {driver.drivenByPerson ? 'Driven by a person' : driver.busy ? 'On an order' : 'Free'}
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </main>
  );
}
