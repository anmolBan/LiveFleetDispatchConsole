import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import type { Pool } from './db.ts';

/** Tried in this order. Groq counts the free limit per model, so a used-up model leaves the others available. */
const MODELS = ['openai/gpt-oss-120b', 'qwen/qwen3.8-27b', 'openai/gpt-oss-20b'];
const SPEECH_MODELS = ['whisper-large-v3-turbo', 'whisper-large-v3'];
const TIMEOUT_MS = 6000;
const SPEECH_TIMEOUT_MS = 15_000;
/**
 * For silence, Whisper invents a sentence but is unsure of it. Measured: speech is above -0.25 even in loud noise, silence and
 * plain noise are below -0.79. Its own "no_speech_prob" does not help, because this service returns about 0 for silence too.
 */
const LEAST_SURE = -0.7;
const PATIENT_TIMEOUT_MS = 30_000;
const LONGEST_WAIT_MS = 90_000; // the limit per minute is over by then; the limit per day is not
const PAUSE_MS = 60_000; // when a model is used up but does not say for how long

type Transcription = { text: string; segments?: { avg_logprob: number }[] };

export type AiRequest<T> = {
  /** Short name such as "suggest_drivers", stored with the answer. */
  purpose: string;
  instructions: string;
  /** Everything the model may base its answer on. Must not contain anything that changes between identical runs. */
  facts: unknown;
  /** The exact shape of the answer. */
  answer: z.ZodType<T>;
  /** Throws when the answer has the right shape but cannot be true, such as naming a driver that does not exist. */
  check: (answer: T) => void;
  /** Rather wait for the first model than use another one or give up quickly. For comparisons, where the clock stands still. */
  patient?: boolean;
};

/** The AI gave no usable answer. Callers carry on without it. */
export class AiUnavailable extends Error {}

/** Asks a language model and keeps every good answer, so the same question never costs a second request. */
export class Ai {
  private readonly pool: Pool;
  private readonly key: string | null;
  private readonly url: string;
  private readonly pausedUntil = new Map<string, number>();

  constructor(pool: Pool, key: string | null, url: string) {
    this.pool = pool;
    this.key = key;
    this.url = url;
  }

  async ask<T>(request: AiRequest<T>): Promise<T> {
    const messages = [
      { role: 'system', content: request.instructions },
      { role: 'user', content: JSON.stringify(request.facts) },
    ];
    const schema = z.toJSONSchema(request.answer);
    const hash = createHash('sha256').update(JSON.stringify([request.purpose, messages, schema])).digest('hex');
    const read = (value: unknown): T => {
      const answer = request.answer.parse(value);
      request.check(answer);
      return answer;
    };

    const saved = await this.pool.query<{ response: unknown }>('SELECT response FROM ai_calls WHERE request_hash = $1', [hash]);
    if (saved.rows[0]) return read(saved.rows[0].response);
    if (!this.key) throw new AiUnavailable('No AI key is set');

    for (const model of MODELS) {
      while (await this.isReady(model, request.patient)) {
        const startedAt = performance.now();
        try {
          const response = await this.send(model, messages, schema, request.patient ? PATIENT_TIMEOUT_MS : TIMEOUT_MS);
          const answer = read(response);
          await this.pool.query(
            `INSERT INTO ai_calls (request_hash, purpose, provider, model, response, latency_ms)
             VALUES ($1, $2, 'groq', $3, $4, $5) ON CONFLICT DO NOTHING`,
            [hash, request.purpose, model, JSON.stringify(response), Math.round(performance.now() - startedAt)],
          );
          return answer;
        } catch (error) {
          console.error(`AI model ${model} gave no usable answer:`, error instanceof Error ? error.message : error);
          if (!this.pausedMs(model)) break;
        }
      }
    }
    throw new AiUnavailable('No AI model gave a usable answer');
  }

  private pausedMs(model: string): number {
    return Math.max(0, (this.pausedUntil.get(model) ?? 0) - performance.now());
  }

  /** Whether a model can be asked now, or, for a patient request, after a short wait. */
  private async isReady(model: string, patient = false): Promise<boolean> {
    const wait = this.pausedMs(model);
    if (wait && (!patient || wait > LONGEST_WAIT_MS)) return false;
    if (wait) await sleep(wait);
    return true;
  }

  /** Turns speech into text, in whatever language was spoken. An empty text means that nobody spoke. */
  async transcribe(audio: Buffer, contentType: string, hint: string): Promise<string> {
    if (!this.key) throw new AiUnavailable('No AI key is set');
    for (const model of SPEECH_MODELS) {
      if (this.pausedMs(model)) continue;
      const form = new FormData();
      form.set('model', model);
      form.set('response_format', 'verbose_json');
      form.set('temperature', '0');
      form.set('prompt', hint); // helps with the spelling of local names
      // The service recognises the format by the file name
      form.set('file', new Blob([new Uint8Array(audio)], { type: contentType }), `note.${contentType.match(/^audio\/(?:x-)?(\w+)/)?.[1] ?? 'webm'}`);
      try {
        const { text, segments } = (await this.post(model, 'audio/transcriptions', form, SPEECH_TIMEOUT_MS)) as Transcription;
        const heard = segments?.some((segment) => segment.avg_logprob > LEAST_SURE);
        return heard ? text.trim() : '';
      } catch (error) {
        console.error(`Speech model ${model} failed:`, error instanceof Error ? error.message : error);
      }
    }
    throw new AiUnavailable('No speech model answered');
  }

  private async send(model: string, messages: object[], schema: object, timeoutMs: number): Promise<unknown> {
    const body = JSON.stringify({
      model,
      messages,
      temperature: 0,
      seed: 1,
      reasoning_effort: 'low',
      max_completion_tokens: 2000,
      response_format: { type: 'json_schema', json_schema: { name: 'answer', strict: true, schema } },
    });
    const { choices } = (await this.post(model, 'chat/completions', body, timeoutMs)) as { choices?: { message: { content: string } }[] };
    const content = choices?.[0]?.message.content;
    if (!content) throw new Error('empty answer');
    return JSON.parse(content);
  }

  private async post(model: string, path: string, body: string | FormData, timeoutMs: number): Promise<unknown> {
    const response = await fetch(`${this.url}/${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${this.key}`, ...(typeof body === 'string' && { 'content-type': 'application/json' }) },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status === 429) {
      const seconds = Number(response.headers.get('retry-after'));
      this.pausedUntil.set(model, performance.now() + (seconds > 0 ? seconds * 1000 : PAUSE_MS));
    }
    const answer = (await response.json()) as { error?: { message: string } };
    if (!response.ok) throw new Error(`${response.status} ${answer.error?.message ?? ''}`);
    return answer;
  }
}
