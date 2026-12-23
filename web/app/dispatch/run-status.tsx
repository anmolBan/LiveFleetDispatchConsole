'use client';

import { useEffect, useState } from 'react';
import { formatClock } from '@/lib/format';
import { glideTime } from '@/lib/glide';
import type { LiveFeed, LiveState } from '@/lib/live-feed';

const STALLED_AFTER_MS = 5000;

/** The simulated clock, and the time from a GPS reading being sent to its marker arriving there. */
export function RunStatus({ feed, state }: { feed: LiveFeed; state: LiveState }) {
  const [live, setLive] = useState<{ now: number; delay: number } | null>(null);
  const [stalled, setStalled] = useState(false);

  useEffect(() => {
    let lastShown = 0;
    let previous = performance.now();
    let previousNow = 0;
    let timer: ReturnType<typeof setTimeout>;
    const unsubscribe = feed.onPositions(({ now, ageMs }) => {
      clearTimeout(timer);
      timer = setTimeout(() => setStalled(true), STALLED_AFTER_MS);
      setStalled(false);
      if (now === previousNow) return; // more readings of the same second
      previousNow = now;
      const received = performance.now();
      const delay = Math.max(0, ageMs) + feed.networkMs + glideTime(received - previous);
      previous = received;
      if (received - lastShown < 500) return;
      lastShown = received;
      setLive({ now, delay });
    });
    return () => {
      clearTimeout(timer);
      unsubscribe();
    };
  }, [feed]);

  const { run } = state;
  if (!run) return <span>No shift yet. Start the simulator.</span>;
  const clock = live && !stalled ? live.now : null;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-slate-600">
      <span className="font-medium tabular-nums text-slate-900">{formatClock(clock ?? live?.now ?? run.now)}</span>
      <span>{run.scenario} at {run.speed}x</span>
      {!state.connected ? (
        <span className="text-red-700">Reconnecting…</span>
      ) : run.status === 'finished' ? (
        <span>Shift finished</span>
      ) : clock === null ? (
        <span className="text-amber-700">Waiting for GPS…</span>
      ) : (
        <span className="tabular-nums">Map delay {(live!.delay / 1000).toFixed(1)} s</span>
      )}
    </div>
  );
}
