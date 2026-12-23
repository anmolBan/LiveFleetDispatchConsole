'use client';

import { placeName, PLACES, type LonLat, type OrderRequest } from '@fleet/shared';
import { useState, type FormEvent } from 'react';
import { api, errorMessage } from '@/lib/api';

export type Stop = 'pickup' | 'dropoff';
export type Draft = Record<Stop, LonLat | null>;

type Props = {
  draft: Draft;
  /** The stop that the next click on the map sets. */
  picking: Stop | null;
  onChange: (stop: Stop, point: LonLat) => void;
  onPick: (stop: Stop) => void;
  onClose: () => void;
  onCreated: (code: string) => void;
};

const ON_MAP = 'map';
const LABELS: Record<Stop, string> = { pickup: 'Pickup', dropoff: 'Drop-off' };
const field = 'mt-1 block w-full rounded-md border border-slate-300 bg-white px-2 py-1.5';

/** Creates an order between two places from the list, or two points on the map. */
export function OrderForm({ draft, picking, onChange, onPick, onClose, onCreated }: Props) {
  const [minutes, setMinutes] = useState('45');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const { pickup, dropoff } = draft;
    if (!pickup || !dropoff) return setError('Choose a pickup and a drop-off');
    setBusy(true);
    setError('');
    try {
      const request: OrderRequest = { pickup, dropoff, minutes: Number(minutes) };
      onCreated((await api<{ code: string }>('/orders', request)).code);
    } catch (failure) {
      setError(errorMessage(failure));
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-3 border-b border-slate-200 bg-slate-50 px-4 py-3 text-sm">
      <div className="flex items-baseline justify-between">
        <h2 className="font-semibold">New order</h2>
        <button type="button" onClick={onClose} className="text-blue-700 hover:underline">Cancel</button>
      </div>
      {(['pickup', 'dropoff'] as const).map((stop) => {
        const point = draft[stop];
        const place = point && PLACES.find(({ at }) => at[0] === point[0] && at[1] === point[1]);
        return (
          <label key={stop} className="block font-medium">
            {LABELS[stop]}
            <select
              value={picking === stop ? ON_MAP : (place?.name ?? (point ? 'point' : ''))}
              onChange={({ target }) => {
                const chosen = PLACES.find(({ name }) => name === target.value);
                if (chosen) onChange(stop, chosen.at);
                else if (target.value === 'point' && point) onChange(stop, point);
                else onPick(stop);
              }}
              className={`${field} font-normal`}
            >
              <option value="" disabled>Choose…</option>
              {point && !place && <option value="point">{placeName(point)}</option>}
              <option value={ON_MAP}>{picking === stop ? 'Click on the map…' : 'Choose on the map'}</option>
              {PLACES.map(({ name }) => (
                <option key={name} value={name}>{name}</option>
              ))}
            </select>
          </label>
        );
      })}
      <label className="block font-medium">
        Deliver within (minutes)
        <input
          type="number" min={5} max={480} required value={minutes}
          onChange={({ target }) => setMinutes(target.value)}
          className={`${field} font-normal`}
        />
      </label>
      {error && <p role="alert" className="text-red-700">{error}</p>}
      <button disabled={busy} className="w-full rounded-md bg-blue-600 px-3 py-2 font-medium text-white hover:bg-blue-700 disabled:opacity-60">
        {busy ? 'Creating…' : 'Create order'}
      </button>
    </form>
  );
}
