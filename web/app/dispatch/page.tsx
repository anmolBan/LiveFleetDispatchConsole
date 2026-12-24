'use client';

import type { DriverTrack, LonLat, OrderView } from '@fleet/shared';
import dynamic from 'next/dynamic';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, ApiError, errorMessage, type Dispatcher } from '@/lib/api';
import { formatTime, isActive, statusText } from '@/lib/format';
import { LiveFeed, type LiveState } from '@/lib/live-feed';
import { useZoneTotals } from '@/lib/use-zone-totals';
import { Copilot } from './copilot';
import { IncidentList } from './incident-list';
import { OrderForm, type Draft, type Stop } from './order-form';
import { OrderList } from './order-list';
import { RunStatus } from './run-status';
import { ZoneTable } from './zone-table';

const TRACK_EVERY_MS = 3000;

// The map library needs a real browser, so it is never rendered on the server
const LiveMap = dynamic(() => import('./live-map'), {
  ssr: false,
  loading: () => <p className="p-6 text-slate-600">Loading map…</p>,
});

const NO_STOPS: Draft = { pickup: null, dropoff: null };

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
  const [zoneName, setZoneName] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [picking, setPicking] = useState<Stop | null>(null);
  const [createdCode, setCreatedCode] = useState<string | null>(null);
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

  const totals = useZoneTotals(state?.orders);
  const highlighted = useMemo(() => {
    const zone = totals.find(({ name }) => name === zoneName);
    return zone ? new Set(zone.drivers.map(({ id }) => id)) : null;
  }, [totals, zoneName]);

  const setStop = useCallback((stop: Stop, point: LonLat) => {
    setDraft((current) => ({ ...(current ?? NO_STOPS), [stop]: point }));
    setPicking(null);
  }, []);
  const pickPoint = useMemo(() => (picking ? (point: LonLat) => setStop(picking, point) : null), [picking, setStop]);
  const closeForm = () => {
    setDraft(null);
    setPicking(null);
  };

  const orders = state?.orders;
  const drivers = state?.drivers;
  // The order just created by hand comes first, then others that need a driver, then the rest
  const open = useMemo(() => {
    const rank = (order: OrderView) => (order.status !== 'created' ? 2 : order.code === createdCode ? 0 : 1);
    return (orders ?? []).filter((order) => order.status === 'created' || isActive(order)).sort((a, b) => rank(a) - rank(b));
  }, [orders, createdCode]);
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

  async function cancelOrder(orderId: number) {
    setError('');
    try {
      await api(`/orders/${orderId}/cancel`, {});
    } catch (failure) {
      handleError(failure);
    }
  }

  async function resolveIncident(incidentId: number) {
    setError('');
    try {
      await api(`/incidents/${incidentId}/resolve`, {});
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
  const listed = zoneName ? open.filter((order) => (order.zoneName ?? 'Outside zones') === zoneName) : open;
  const selectedOrder = open.find((order) => order.driverId === selectedId);
  const delivered = state.orders.filter((order) => order.status === 'delivered').length;
  const cancelled = state.orders.filter((order) => order.status === 'cancelled').length;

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
            highlighted={highlighted}
            draft={draft}
            onPickPoint={pickPoint}
          />
          {picking && (
            <p role="status" className="absolute top-3 left-1/2 -translate-x-1/2 rounded-md bg-slate-900 px-3 py-2 text-sm font-medium text-white shadow">
              Click on the map to set the {picking === 'pickup' ? 'pickup' : 'drop-off'}
            </p>
          )}
          <ul className="absolute bottom-8 left-2 space-y-1 rounded-md bg-white/90 px-3 py-2 text-xs shadow">
            {LEGEND.map(([colour, label]) => (
              <li key={label} className="flex items-center gap-2">
                <span className={`size-2.5 rounded-full ${colour}`} />
                {label}
              </li>
            ))}
          </ul>
        </div>

        <aside className="min-h-0 flex-1 overflow-y-auto border-l border-slate-200 bg-white md:w-80 md:flex-none">
          {draft && (
            <OrderForm
              draft={draft}
              picking={picking}
              onChange={setStop}
              onPick={setPicking}
              onClose={closeForm}
              onCreated={(code) => {
                closeForm();
                setZoneName(null);
                setCreatedCode(code);
              }}
            />
          )}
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
          <IncidentList
            incidents={state.incidents}
            orders={state.orders}
            drivers={state.drivers}
            onResolve={resolveIncident}
            onSelectDriver={setSelectedId}
          />
          <Copilot onSelectDriver={setSelectedId} />
          <ZoneTable
            totals={totals}
            drivers={state.drivers}
            selected={zoneName}
            onSelect={setZoneName}
            onSelectDriver={setSelectedId}
          />
          <div className="flex items-center justify-between gap-2 border-b border-slate-200 px-4 py-2">
            <div>
              <h2 className="font-semibold">{zoneName ? `Orders to ${zoneName}` : 'Open orders'} ({listed.length})</h2>
              <p className="text-xs text-slate-600">{delivered} delivered{cancelled > 0 && `, ${cancelled} cancelled`} this shift</p>
            </div>
            {!draft && (
              <button
                onClick={() => setDraft(NO_STOPS)}
                className="rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700"
              >
                New order
              </button>
            )}
          </div>
          {listed[0]?.status === 'created' && listed[0].code === createdCode && (
            <p role="status" className="bg-green-50 px-4 py-2 text-sm text-green-900">{createdCode} created. Choose a driver for it.</p>
          )}
          <OrderList
            orders={listed}
            drivers={state.drivers}
            freeDrivers={freeDrivers}
            onAssign={(orderId, driverId) => void assign(orderId, driverId)}
            onCancel={cancelOrder}
            onSelectDriver={setSelectedId}
          />
        </aside>
      </main>
    </div>
  );
}
