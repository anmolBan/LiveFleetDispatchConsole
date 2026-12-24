import { randomUUID } from 'node:crypto';
import type { Control, FromDriver, Offer } from '@fleet/shared';
import type { Bus } from './bus.ts';
import { AppError } from './errors.ts';
import type { NewIncident } from './incidents.ts';

/** A driver app's connection, which may be held by another backend than the one that plays the shift. */
export type DriverLink = { backend: string; connection: string };

/** Work for the backend that plays the shift. Any backend may add it. */
export type ShiftTask =
  | { type: 'offer'; offer: Offer }
  | { type: 'order_cancelled'; driverId: number; orderId: number }
  | { type: 'report_incident'; incident: NewIncident }
  | { type: 'resolve_incident'; incidentId: number; dispatcherId: number }
  | { type: 'driver_opened'; link: DriverLink; driverId: number; previous: Control | null }
  | { type: 'driver_message'; link: DriverLink; driverId: number; message: FromDriver }
  | { type: 'driver_closed'; link: DriverLink; driverId: number };

type Item = { task: ShiftTask; replyTo?: { backend: string; question: string } };
type Reply = { question: string; result?: unknown; error?: { status: number; code: string; message: string } };

/** The running shift, as every backend can see it. */
export type Shift = { runId: number; backend: string; allowDriverApps: boolean };

const ANSWER_WITHIN_MS = 30_000;
/** If the backend that plays the shift dies, the others notice after this time. */
const SHIFT_KEPT_S = 15;
const RENEW_EVERY_MS = 5000;
const TASKS_KEPT_S = 3600;

/**
 * Only one backend plays the shift, because its steps must happen one after another. The others leave work for it in a
 * Redis list, which keeps the order in which the work came in.
 */
export class ShiftQueue {
  private readonly bus: Bus;
  private readonly waiting = new Map<string, (reply: Reply) => void>();

  constructor(bus: Bus) {
    this.bus = bus;
  }

  async listen(): Promise<void> {
    await this.bus.subscribe(`answers:${this.bus.backend}`, (text) => {
      const reply = JSON.parse(text) as Reply;
      this.waiting.get(reply.question)?.(reply);
    });
  }

  async current(): Promise<Shift | null> {
    const text = await this.bus.redis.get(this.bus.key('shift')).catch(unavailable);
    return text ? (JSON.parse(text) as Shift) : null;
  }

  /** Leaves a task without waiting for it. Returns false when no shift is running. */
  async add(task: ShiftTask, replyTo?: Item['replyTo']): Promise<boolean> {
    const shift = await this.current();
    if (!shift) return false;
    const key = this.tasksOf(shift.runId);
    const item: Item = { task, replyTo };
    await this.bus.redis.multi().rpush(key, JSON.stringify(item)).expire(key, TASKS_KEPT_S).exec().catch(unavailable);
    return true;
  }

  /** For news about something that is already saved. If it gets lost, the shift finds out later by itself. */
  tell(task: ShiftTask): void {
    this.add(task).catch((error: Error) => console.error(`Could not pass on "${task.type}":`, error.message));
  }

  /** Leaves a task and waits for its result, or throws the error it ended with. */
  async ask<T>(task: ShiftTask): Promise<T> {
    const question = randomUUID();
    let timer: NodeJS.Timeout | undefined;
    const answered = new Promise<Reply>((resolve, reject) => {
      this.waiting.set(question, resolve);
      timer = setTimeout(() => reject(new AppError(503, 'NO_ANSWER', 'The shift does not answer. Please try again.')), ANSWER_WITHIN_MS);
    });
    try {
      if (!(await this.add(task, { backend: this.bus.backend, question }))) throw new AppError(409, 'NO_SHIFT', 'No shift is running');
      const { result, error } = await answered;
      if (error) throw new AppError(error.status, error.code, error.message);
      return result as T;
    } finally {
      clearTimeout(timer);
      this.waiting.delete(question);
    }
  }

  /** Announces a shift that this backend plays, and handles its tasks one after another. Returns how to stop. */
  async play(runId: number, allowDriverApps: boolean, handle: (task: ShiftTask) => Promise<unknown>): Promise<() => Promise<void>> {
    const { redis } = this.bus;
    const shiftKey = this.bus.key('shift');
    const tasksKey = this.tasksOf(runId);
    const text = JSON.stringify({ runId, backend: this.bus.backend, allowDriverApps } satisfies Shift);
    await redis.set(shiftKey, text, 'EX', SHIFT_KEPT_S);

    const renew = async () => {
      // Missing after Redis itself was restarted. Another backend's shift is never overwritten.
      if (!(await redis.expire(shiftKey, SHIFT_KEPT_S))) await redis.set(shiftKey, text, 'EX', SHIFT_KEPT_S, 'NX');
    };
    const timer = setInterval(() => void renew().catch(() => {}), RENEW_EVERY_MS); // tried again shortly

    let playing = true;
    const worker = this.bus.waitingConnection();
    void (async () => {
      while (playing) {
        const next = await worker.blpop(tasksKey, 0).catch(() => null);
        if (next) await this.handleOne(next[1], handle);
      }
    })();

    return async () => {
      playing = false;
      clearInterval(timer);
      worker.disconnect();
      const removeOwn = `if redis.call('get', KEYS[1]) == ARGV[1] then redis.call('del', KEYS[1]) end return redis.call('del', KEYS[2])`;
      await redis.eval(removeOwn, 2, shiftKey, tasksKey, text).catch(() => {}); // both disappear by themselves as well
    };
  }

  private async handleOne(text: string, handle: (task: ShiftTask) => Promise<unknown>): Promise<void> {
    const { task, replyTo } = JSON.parse(text) as Item;
    const reply = (part: Omit<Reply, 'question'>) => {
      if (replyTo) this.bus.publish(`answers:${replyTo.backend}`, { question: replyTo.question, ...part } satisfies Reply);
    };
    try {
      reply({ result: await handle(task) });
    } catch (error) {
      if (!(error instanceof AppError)) console.error(`Task "${task.type}" failed:`, error);
      const { status, code, message } = error instanceof AppError ? error : new AppError(500, 'SERVER_ERROR', 'Something went wrong');
      reply({ error: { status, code, message } });
    }
  }

  private tasksOf(runId: number): string {
    return this.bus.key(`tasks:${runId}`);
  }
}

function unavailable(error: Error): never {
  console.error('Redis:', error.message);
  throw new AppError(503, 'NO_QUEUE', 'The system is reconnecting. Please try again.');
}
