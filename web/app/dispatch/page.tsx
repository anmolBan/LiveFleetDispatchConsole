'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, errorMessage, type Dispatcher, type Driver, type Order } from '@/lib/api';

type Data = { me: Dispatcher; orders: Order[]; drivers: Driver[] };

function statusText(order: Order): string {
  if (order.status === 'assigned' && order.assignmentStatus === 'offered') return 'Waiting for driver';
  return { created: 'New', assigned: 'Assigned', picked_up: 'Picked up', delivered: 'Delivered', cancelled: 'Cancelled' }[order.status];
}

export default function DispatchPage() {
  const router = useRouter();
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState('');

  const handleError = useCallback(
    (failure: unknown) => {
      if (failure instanceof ApiError && failure.status === 401) router.replace('/login');
      else setError(errorMessage(failure));
    },
    [router],
  );

  const load = useCallback(async () => {
    try {
      const [me, orders, drivers] = await Promise.all([
        api<Dispatcher>('/auth/me'),
        api<Order[]>('/orders'),
        api<Driver[]>('/drivers'),
      ]);
      setData({ me, orders, drivers });
    } catch (failure) {
      handleError(failure);
    }
  }, [handleError]);

  useEffect(() => void load(), [load]);

  async function assign(orderId: number, driverId: number) {
    setError('');
    try {
      await api(`/orders/${orderId}/assign`, { driverId });
    } catch (failure) {
      handleError(failure);
    }
    // Also after a failure: it usually means another dispatcher changed something first
    await load();
  }

  async function logout() {
    try {
      await api('/auth/logout', {});
      router.replace('/login');
    } catch (failure) {
      handleError(failure);
    }
  }

  if (!data) return <main className="p-6 text-slate-600">{error || 'Loading…'}</main>;
  const freeDrivers = data.drivers.filter((driver) => !driver.busy);

  return (
    <>
      <header className="flex items-center justify-between border-b border-slate-200 bg-white px-6 py-3">
        <h1 className="font-semibold">Fleet Dispatch</h1>
        <div className="flex items-center gap-4 text-sm">
          <span>{data.me.name}</span>
          <button onClick={logout} className="rounded-md border border-slate-300 px-3 py-1 hover:bg-slate-100">Log out</button>
        </div>
      </header>
      <main className="mx-auto max-w-6xl p-6">
        <div className="mb-3 flex items-baseline justify-between">
          <h2 className="text-lg font-semibold">Orders</h2>
          <p className="text-sm text-slate-600">{freeDrivers.length} of {data.drivers.length} drivers free</p>
        </div>
        {error && <p role="alert" className="mb-3 rounded-md bg-red-50 px-3 py-2 text-sm text-red-800">{error}</p>}
        <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
          <table className="w-full text-left text-sm">
            <thead className="bg-slate-100 text-slate-600">
              <tr>
                {['Order', 'From', 'To', 'Zone', 'Deadline', 'Status', 'Driver'].map((title) => (
                  <th key={title} className="px-4 py-2 font-medium">{title}</th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {data.orders.map((order) => (
                <tr key={order.id}>
                  <td className="px-4 py-2 font-medium">{order.code}</td>
                  <td className="px-4 py-2">{order.pickupName}</td>
                  <td className="px-4 py-2">{order.dropoffName}</td>
                  <td className="px-4 py-2">{order.zoneName ?? 'Outside zones'}</td>
                  <td className="px-4 py-2 tabular-nums">
                    {new Date(order.deadline).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                  </td>
                  <td className="px-4 py-2">{statusText(order)}</td>
                  <td className="px-4 py-2">
                    {order.status === 'created' ? (
                      <select
                        aria-label={`Assign a driver to ${order.code}`}
                        value=""
                        onChange={(event) => void assign(order.id, Number(event.target.value))}
                        className="rounded-md border border-slate-300 bg-white px-2 py-1"
                      >
                        <option value="" disabled>Assign…</option>
                        {freeDrivers.map((driver) => (
                          <option key={driver.id} value={driver.id}>{driver.name} ({driver.vehicle})</option>
                        ))}
                      </select>
                    ) : (
                      order.driverName ?? '-'
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </main>
    </>
  );
}
