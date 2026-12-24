'use client';

import { READY_QUESTIONS, type CopilotAnswer, type CopilotRequest } from '@fleet/shared';
import { useState, type FormEvent } from 'react';
import { api, errorMessage } from '@/lib/api';

type Entry = { question: string; answer: CopilotAnswer };

const REMEMBERED = 3; // earlier questions sent along, so "and in the South Zone?" makes sense

/** Answers questions about the shift, and always shows the data behind the answer. */
export function Copilot({ onSelectDriver }: { onSelectDriver: (driverId: number) => void }) {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [question, setQuestion] = useState('');
  const [asking, setAsking] = useState('');
  const [error, setError] = useState('');

  async function ask(text: string) {
    if (!text.trim() || asking) return;
    setAsking(text.trim());
    setError('');
    try {
      const request: CopilotRequest = { question: text.trim(), previous: entries.slice(-REMEMBERED).map((entry) => entry.question) };
      const answer = await api<CopilotAnswer>('/copilot', request);
      setEntries((current) => [...current, { question: request.question, answer }]);
      setQuestion('');
    } catch (failure) {
      setError(errorMessage(failure));
    }
    setAsking('');
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void ask(question);
  }

  const latest = entries.at(-1);
  return (
    <section className="space-y-2 border-b border-slate-200 px-4 py-3 text-sm">
      <div className="flex items-baseline justify-between">
        <h2 className="text-base font-semibold">Copilot</h2>
        {latest && !asking && <button onClick={() => setEntries([])} className="text-blue-700 hover:underline">Clear</button>}
      </div>
      <form onSubmit={submit} className="flex gap-2">
        <input
          value={question}
          onChange={({ target }) => setQuestion(target.value)}
          maxLength={300}
          aria-label="Ask about this shift"
          placeholder="Ask about this shift…"
          className="min-w-0 flex-1 rounded-md border border-slate-300 px-2 py-1.5"
        />
        <button disabled={!question.trim() || !!asking} className="rounded-md bg-blue-600 px-3 py-1.5 font-medium text-white hover:bg-blue-700 disabled:opacity-60">
          Ask
        </button>
      </form>
      {!latest && !asking && (
        <ul className="space-y-1">
          {READY_QUESTIONS.map((ready) => (
            <li key={ready}>
              <button onClick={() => void ask(ready)} className="text-left text-blue-700 hover:underline">{ready}</button>
            </li>
          ))}
        </ul>
      )}
      <div aria-live="polite" className="space-y-2">
        {asking ? <p className="text-slate-600">Looking up: {asking}</p> : latest && <Answer {...latest} onSelectDriver={onSelectDriver} />}
        {error && <p role="alert" className="text-red-700">{error}</p>}
      </div>
    </section>
  );
}

function Answer({ question, answer, onSelectDriver }: Entry & { onSelectDriver: (driverId: number) => void }) {
  return (
    <>
      <p className="font-medium">{question}</p>
      <p>
        {answer.parts.map(({ text, driverId }, index) =>
          driverId === undefined ? text : (
            <button key={index} onClick={() => onSelectDriver(driverId)} className="text-blue-700 hover:underline">{text}</button>
          ))}
      </p>
      {answer.evidence.map(({ title, total, rows }, index) => (
        <details key={index} open={answer.source === 'rules'} className="rounded-md border border-slate-200 bg-slate-50 px-3 py-2">
          <summary className="cursor-pointer">Data: {title} ({total})</summary>
          <ul className="mt-1 max-h-48 space-y-1 overflow-y-auto text-slate-700">
            {rows.map(({ driverId, text }) => (
              <li key={text}>
                {driverId === null ? text : <button onClick={() => onSelectDriver(driverId)} className="text-left hover:underline">{text}</button>}
              </li>
            ))}
          </ul>
          {rows.length < total && <p className="mt-1 text-xs text-slate-600">Only the first {rows.length} are shown.</p>}
        </details>
      ))}
      {answer.source === 'rules' && <p className="text-xs text-slate-600">Answered without AI.</p>}
    </>
  );
}
