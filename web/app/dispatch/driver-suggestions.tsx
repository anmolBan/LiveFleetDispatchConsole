'use client';

import type { Suggestions } from '@fleet/shared';
import { useState } from 'react';
import { api, errorMessage } from '@/lib/api';

type Props = {
  orderId: number;
  names: Map<number, string>;
  freeIds: Set<number>;
  onAssign: (driverId: number) => void;
  onSelectDriver: (driverId: number) => void;
};

/** The best three drivers for one order, each with the reasons. Asked for on demand, because AI requests are limited. */
export function DriverSuggestions({ orderId, names, freeIds, onAssign, onSelectDriver }: Props) {
  const [suggestions, setSuggestions] = useState<Suggestions | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function load() {
    setBusy(true);
    setError('');
    try {
      setSuggestions(await api<Suggestions>(`/orders/${orderId}/suggestions`, {}));
    } catch (failure) {
      setError(errorMessage(failure));
    }
    setBusy(false);
  }

  return (
    <div className="space-y-2">
      <button onClick={load} disabled={busy} className="text-blue-700 hover:underline disabled:text-slate-600 disabled:no-underline">
        {busy ? 'Comparing drivers…' : suggestions ? 'Suggest again' : 'Suggest drivers'}
      </button>
      {error && <p role="alert" className="text-red-700">{error}</p>}
      {suggestions && (
        <div className={`rounded-md border border-slate-200 bg-slate-50 px-3 py-2 ${busy ? 'opacity-60' : ''}`}>
          {suggestions.drivers.length === 0 ? (
            <p>No free driver can take this order right now.</p>
          ) : (
            <p className="text-xs text-slate-600">
              {suggestions.source === 'ai' ? 'Ranked by AI' : 'Ranked by travel time and deadline, without AI'}
            </p>
          )}
          <ol className="divide-y divide-slate-200">
            {suggestions.drivers.map(({ driverId, reasons, comment }, index) => {
              const free = freeIds.has(driverId);
              const name = names.get(driverId) ?? `Driver ${driverId}`;
              return (
                <li key={driverId} className="space-y-1 py-2 last:pb-0">
                  <div className="flex items-center justify-between gap-2">
                    <button onClick={() => onSelectDriver(driverId)} className="text-left font-medium hover:underline">
                      {index + 1}. {name}
                    </button>
                    <button
                      onClick={() => onAssign(driverId)}
                      disabled={!free}
                      aria-label={`Assign ${name}`}
                      className="rounded-md bg-blue-600 px-2 py-1 font-medium text-white hover:bg-blue-700 disabled:bg-slate-300 disabled:text-slate-700"
                    >
                      {free ? 'Assign' : 'Busy now'}
                    </button>
                  </div>
                  {comment && <p>{comment}</p>}
                  <ul className="list-disc pl-4 text-slate-600">
                    {reasons.map((reason) => <li key={reason}>{reason}</li>)}
                  </ul>
                </li>
              );
            })}
          </ol>
        </div>
      )}
    </div>
  );
}
