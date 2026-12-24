'use client';

import { INCIDENT_NAMES, type Incident } from '@fleet/shared';
import { useState, type FormEvent } from 'react';
import { api, errorMessage } from '@/lib/api';
import type { DriverSession } from '@/lib/driver-session';
import { useRecorder } from '@/lib/use-recorder';

const button = 'min-h-14 w-full rounded-xl px-4 text-lg font-semibold disabled:cursor-not-allowed disabled:opacity-50';
const primary = `${button} bg-blue-600 text-white hover:bg-blue-700`;
const secondary = `${button} border border-slate-300 bg-white hover:bg-slate-50`;

type Note = { content: Blob | string; actionId: string };

/** Where the driver says or types what is wrong. */
export function Report({ session, online, onClose }: { session: DriverSession; online: boolean; onClose: () => void }) {
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [unsent, setUnsent] = useState<Note | null>(null);
  const [incident, setIncident] = useState<Incident | null>(null);
  const [error, setError] = useState('');
  const recorder = useRecorder((recording) => void send({ content: recording, actionId: crypto.randomUUID() }), setError);

  async function send(note: Note) {
    setSending(true);
    setError('');
    setUnsent(null);
    try {
      const body = typeof note.content === 'string' ? { text: note.content } : note.content;
      setIncident(await api<Incident>(session.notesPath(note.actionId), body));
    } catch (failure) {
      setError(errorMessage(failure));
      setUnsent(note);
    }
    setSending(false);
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const content = text.trim();
    // The same text sent again is the same report, not a second one
    void send(unsent?.content === content ? unsent : { content, actionId: crypto.randomUUID() });
  }

  if (incident) {
    return (
      <div role="status" className="space-y-3">
        <h2 className="text-xl font-semibold">The dispatcher has been told</h2>
        <p>
          {INCIDENT_NAMES[incident.type]}, {incident.place.replace(/^Near/, 'near')}.{' '}
          {incident.delayEstimated ? 'Usual' : 'Expected'} delay: {incident.delayMinutes} minutes.
        </p>
        <p className="text-slate-600">“{incident.transcript}”</p>
        <button onClick={onClose} className={primary}>Done</button>
      </div>
    );
  }
  if (recorder.seconds !== null) {
    return (
      <div className="space-y-4">
        <h2 role="status" className="text-xl font-semibold">Listening… <span className="tabular-nums">{recorder.seconds} s</span></h2>
        <p className="text-slate-600">Say what is wrong, where, and how long it will take.</p>
        <button onClick={recorder.stop} className={primary}>Stop and send</button>
      </div>
    );
  }
  return (
    <div className="space-y-3">
      <div className="flex items-baseline justify-between">
        <h2 className="text-xl font-semibold">What is wrong?</h2>
        <button onClick={onClose} disabled={sending} className="min-h-11 px-2 font-medium text-blue-700 hover:underline">Cancel</button>
      </div>
      {error && <p role="alert" className="text-red-700">{error}</p>}
      {unsent && unsent.content instanceof Blob && (
        <button onClick={() => void send(unsent)} disabled={!online} className={secondary}>Send the recording again</button>
      )}
      {recorder.supported && (
        <button onClick={() => void recorder.start()} disabled={sending || !online} className={primary}>
          {sending ? 'Sending…' : 'Record a voice note'}
        </button>
      )}
      <form onSubmit={submit} className="space-y-3">
        <textarea
          value={text}
          onChange={({ target }) => setText(target.value)}
          maxLength={1000}
          rows={2}
          aria-label="Type what is wrong"
          placeholder="Or type it, such as: accident on MG Road, 20 minutes"
          className="w-full rounded-xl border border-slate-300 px-3 py-2 text-base"
        />
        <button disabled={sending || !online || text.trim().length < 3} className={recorder.supported ? secondary : primary}>
          {sending ? 'Sending…' : 'Send text'}
        </button>
      </form>
    </div>
  );
}
