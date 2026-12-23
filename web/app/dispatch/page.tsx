'use client';

import type { DriverTrack } from '@fleet/shared';
import dynamic from 'next/dynamic';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, ApiError, errorMessage, type Dispatcher } from '@/lib/api';
import { formatTime, isActive, statusText } from '@/lib/format';
import { LiveFeed, type LiveState } from '@/lib/live-feed';
import { OrderList } from './order-list';
import { RunStatus } from './run-status';

const TRACK_EVERY_MS = 3000;

// The map library needs a real browser, so it is never rendered on the server
const LiveMap = dynamic(() => import('./live-map'), {
  ssr: false,
  loading: () => <p className="p-6 text-slate-600">Loading map…</p>,
});

const LEGEND = [
  ['bg-green-700', 'Free'],
  ['bg-amber-600', 'Asked'],
  ['bg-blue-600', 'On an order'],
  ['bg-slate-400', 'No signal'],
] as const;

export default function DispatchPage() {
  const router = useRouter();
  const [me, setMe] = useState<Dispatcher | null>(null);
  const [feed, setFeed] = useState<LiveFeed | null>(null);
  const [state, setState] = useState<LiveState | null>(null);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [track, setTrack] = useState<{ driverId: number; data: DriverTrack } | null>(null);
  const [error, setError] = useState('');

  const handleError = useCallback(
    (failure: unknown) => {
      if (failure instanceof ApiError && failure.status === 401) router.replace('/login');
      else setError(errorMessage(failure));
    },
    [router],
  );

  useEffect(() => {
    const live = new LiveFeed({ onState: setState, onLoggedOut: () => router.replace('/login') });
    setFeed(live);
    api<Dispatcher>('/auth/me').then(setMe, handleError);
    return () => live.stop();
  }, [router, handleError]);

  const runId = state?.run?.id;
  useEffect(() => {
    if (selectedId === null) return;
    let cancelled = false;
    const load = () =>
      api<DriverTrack>(`/drivers/${selectedId}/track`).then(
        (data) => !cancelled && setTrack({ driverId: selectedId, data }),
        () => {}, // tried again shortly
      );
    void load();
    const timer = setInterval(load, TRACK_EVERY_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [selectedId, runId]);

  const orders = state?.orders;
  const drivers = state?.drivers;
  const open = useMemo(() => orders?.filter((o) => o.status === 'created' || isActive(o)) ?? [], [orders]);
  const freeDrivers = useMemo(() => {
    const busy = new Set(open.map((order) => order.driverId));
    return drivers?.filter((driver) => !busy.has(driver.id)) ?? [];
  }, [open, drivers]);

  async function assign(orderId: number, driverId: number) {
    setError('');
    try {
      await api(`/orders/${orderId}/assign`, { driverId });
    } catch (failure) {
      handleError(failure);
    }
  }

  async function logout() {
    try {
      await api('/auth/logout', {});
      router.replace('/login');
    } catch (failure) {
      handleError(failure);
    }
  }

  if (!feed || !state) return <main className="p-6 text-slate-600">{error || 'Loading…'}</main>;

  const selected = state.drivers.find((driver) => driver.id === selectedId);
  const selectedOrder = open.find((order) => order.driverId === selectedId);
  const delivered = state.orders.filter((order) => order.status === 'delivered').length;

  return (
    <div className="flex h-screen flex-col">
      <header className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-b border-slate-200 bg-white px-4 py-2 text-sm">
        <h1 className="text-base font-semibold">Fleet Dispatch</h1>
        <RunStatus feed={feed} state={state} />
        <div className="flex items-center gap-4">
          <span>{me?.name}</span>
          <button onClick={logout} className="rounded-md border border-slate-300 px-3 py-1 hover:bg-slate-100">Log out</button>
        </div>
      </header>

      <main className="flex min-h-0 flex-1 flex-col md:flex-row">
        <div className="relative min-h-0 flex-1">
          <LiveMap
            feed={feed}
            state={state}
            selectedId={selectedId}
            track={track && track.driverId === selectedId ? track.data : null}
            onSelect={setSelectedId}
          />
          <ul className="absolute bottom-8 left-2 space-y-1 rounded-md bg-white/90 px-3 py-2 text-xs shadow">
            {LEGEND.map(([colour, label]) => (
              <li key={label} className="flex items-center gap-2">
                <span className={`size-2.5 rounded-full ${colour}`} />
                {label}
              </li>
            ))}
          </ul>
        </div>

        <aside className="flex min-h-0 flex-1 flex-col border-l border-slate-200 bg-white md:w-80 md:flex-none">
          {selected && (
            <section className="space-y-1 border-b border-slate-200 bg-slate-50 px-4 py-3 text-sm">
              <div className="flex items-baseline justify-between">
                <h2 className="font-semibold">{selected.name}</h2>
                <button onClick={() => setSelectedId(null)} className="text-blue-700 hover:underline">Close</button>
              </div>
              <p className="text-slate-600">
                {selectedOrder
                  ? `${selectedOrder.code}: ${statusText(selectedOrder)}, due ${formatTime(selectedOrder.deadline)}`
                  : 'Free'}
              </p>
              <p className="text-slate-600">Purple line: current route. Dotted grey: last 30 minutes.</p>
              <a href={`/driver/${selected.id}`} target="_blank" className="text-blue-700 hover:underline">Open driver app</a>
            </section>
          )}
          {error && <p role="alert" className="bg-red-50 px-4 py-2 text-sm text-red-800">{error}</p>}
          <div className="flex items-baseline justify-between border-b border-slate-200 px-4 py-2">
            <h2 className="font-semibold">Open orders ({open.length})</h2>
            <p className="text-xs text-slate-600">{delivered} delivered, {freeDrivers.length} drivers free</p>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">
            <OrderList
              orders={open}
              drivers={state.drivers}
              freeDrivers={freeDrivers}
              onAssign={(orderId, driverId) => void assign(orderId, driverId)}
              onSelectDriver={setSelectedId}
            />
          </div>
        </aside>
      </main>
    </div>
  );
}
