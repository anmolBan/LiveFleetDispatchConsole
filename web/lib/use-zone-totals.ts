import type { ZoneTotals } from '@fleet/shared';
import { useEffect, useState } from 'react';
import { api } from './api';
import type { LiveState } from './live-feed';

const REFRESH_EVERY_MS = 2000;

/** Totals per zone. Drivers cross borders all the time, so they are read again every few seconds and after every order change. */
export function useZoneTotals(orders: LiveState['orders'] | undefined): ZoneTotals[] {
  const [totals, setTotals] = useState<ZoneTotals[]>([]);

  useEffect(() => {
    if (!orders) return;
    let cancelled = false;
    const load = () =>
      api<ZoneTotals[]>('/zones/totals').then(
        (latest) => !cancelled && setTotals(latest),
        () => {}, // tried again shortly
      );
    // A short wait, so a burst of order changes asks only once
    const soon = setTimeout(load, 100);
    const timer = setInterval(load, REFRESH_EVERY_MS);
    return () => {
      cancelled = true;
      clearTimeout(soon);
      clearInterval(timer);
    };
  }, [orders]);

  return totals;
}
