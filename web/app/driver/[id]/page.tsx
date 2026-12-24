'use client';

import dynamic from 'next/dynamic';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { DriverSession, type DriverView } from '@/lib/driver-session';
import { formatClock } from '@/lib/format';
import { Report } from './report';
import { Task } from './task';

// The map library needs a real browser, so it is never rendered on the server
const DriverMap = dynamic(() => import('./driver-map'), {
  ssr: false,
  loading: () => <p className="p-6 text-slate-600">Loading map…</p>,
});

export default function DriverPage() {
  const router = useRouter();
  const { id } = useParams<{ id: string }>();
  const [session, setSession] = useState<DriverSession | null>(null);
  const [view, setView] = useState<DriverView | null>(null);

  useEffect(() => {
    const address = new URL(`/api/driver-app/drivers/${id}/live`, window.location.href);
    address.protocol = address.protocol.replace('http', 'ws');
    const created = new DriverSession(address.href, Number(id), setView);
    setSession(created);
    return () => created.stop();
  }, [id]);

  const released = view?.connection === 'released';
  useEffect(() => {
    if (released) router.replace('/driver');
  }, [released, router]);

  return (
    <main className="mx-auto flex h-dvh max-w-md flex-col bg-white shadow">
      {session && view ? <App view={view} session={session} /> : <p className="p-6 text-slate-600">Connecting…</p>}
    </main>
  );
}

function App({ view, session }: { view: DriverView; session: DriverSession }) {
  const [reporting, setReporting] = useState(false);
  if (view.connection === 'elsewhere') {
    return (
      <Message title={`${view.name} is open somewhere else`} text="Only one tab can drive at a time.">
        <button onClick={() => session.takeOver()} className="min-h-14 w-full rounded-xl bg-blue-600 px-4 text-lg font-semibold text-white hover:bg-blue-700">
          Drive here instead
        </button>
      </Message>
    );
  }
  if (view.connection === 'waiting') {
    return <Message title={view.reason} text="This page connects by itself as soon as it can." />;
  }
  if (!view.position) return <p className="p-6 text-slate-600">Connecting…</p>;

  const online = view.connection === 'online';
  return (
    <>
      <header className="flex items-center justify-between gap-3 px-4 py-3">
        <div>
          <h1 className="text-lg leading-tight font-semibold">{view.name}</h1>
          <p className="text-sm text-slate-600 tabular-nums first-letter:uppercase">
            {view.vehicle}, {formatClock(view.now)}{view.speed !== 1 && ` (${view.speed}x)`}
          </p>
        </div>
        <button
          onClick={() => session.release()}
          disabled={!online || view.answering}
          className="min-h-11 rounded-lg border border-slate-300 px-3 font-medium hover:bg-slate-50 disabled:opacity-50"
        >
          Stop driving
        </button>
      </header>
      {!online && <p role="status" className="bg-amber-100 px-4 py-2 text-amber-900">No connection. Your updates are sent when it is back.</p>}
      <div className="min-h-0 flex-1">
        <DriverMap position={view.position} route={view.route} order={view.work?.order ?? null} />
      </div>
      <section className="border-t border-slate-200 p-4 pb-6">
        {view.notice && <p role="status" className="mb-3 font-medium text-slate-900">{view.notice}</p>}
        {/* An offer lasts only seconds, so it comes before an unfinished report */}
        <div hidden={reporting && !view.work?.offer}>
          <Task view={view} session={session} />
          {!view.work?.offer && (
            <button onClick={() => setReporting(true)} className="mt-3 min-h-11 w-full font-medium text-blue-700 hover:underline">
              Report a problem
            </button>
          )}
        </div>
        {reporting && (
          <div hidden={!!view.work?.offer}>
            <Report session={session} online={online} onClose={() => setReporting(false)} />
          </div>
        )}
      </section>
    </>
  );
}

function Message({ title, text, children }: { title: string; text: string; children?: React.ReactNode }) {
  return (
    <div className="flex flex-1 flex-col justify-center gap-4 p-6">
      <h1 className="text-2xl font-semibold">{title}</h1>
      <p className="text-slate-600">{text}</p>
      {children}
      <Link href="/driver" className="min-h-11 content-center text-center font-medium text-blue-700 hover:underline">
        Choose another driver
      </Link>
    </div>
  );
}
