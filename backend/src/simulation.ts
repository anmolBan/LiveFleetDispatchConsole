import {
  DRIVER_CLOSED, type ActionResult, type BackendTook, type Control, type DriverAction, type DriverUpdate, type Fix, type FromSimulator,
  type Incident, type LivePosition, type Offer, type RunSummary, type StartMessage, type TickMessage, type ToDriver, type ToSimulator,
} from '@fleet/shared';
import type { WebSocket } from 'ws';
import { AiUnavailable, type Ai } from './ai.ts';
import { assignAutomatically } from './auto-dispatch.ts';
import { transaction, type Pool } from './db.ts';
import type { DispatcherHub } from './dispatcher-hub.ts';
import { applyDriverAction, saveRoute } from './driver-actions.ts';
import { changeControl, readWork, stillInControl } from './driver-control.ts';
import { AppError } from './errors.ts';
import { appendEvent } from './events.ts';
import { GpsFilter } from './gps-filter.ts';
import { incidentFacts, readNote, SPEECH_HINT } from './incident-notes.ts';
import { createIncident, driverPosition, findIncident, resolveIncident, updateDelays } from './incidents.ts';
import { saveFixes } from './location-history.ts';
import { fromDriver, fromSimulator } from './messages.ts';
import { insertOrder } from './orders.ts';

const UPDATE_DELAYS_EVERY_MS = 10_000; // on the simulated clock

/** What a driver said or typed. The action ID makes a repeated request harmless. */
export type DriverNote = { actionId: string } & ({ text: string } | { audio: Buffer; contentType: string });

type Run = {
  id: number;
  /** Not always the newest simulator: another one can connect while this run finishes its last second. */
  simulator: WebSocket;
  policy: StartMessage['policy'];
  speed: number;
  allowDriverApps: boolean;
  now: number;
  sentAt: number;
  gps: GpsFilter;
  hasIncidents: boolean;
  delaysUpdatedAt: number;
  /**
   * Drivers whose simulator messages are ignored. "returning" lasts one more tick after a release,
   * because the simulator may have written that tick before it heard about the release.
   */
  notSimulated: Map<number, 'human' | 'returning'>;
};

/**
 * Plays the messages of the one connected simulator, and of any drivers controlled by a person,
 * into the database and the live view.
 */
export class Simulation {
  private readonly pool: Pool;
  private readonly hub: DispatcherHub;
  private readonly osrmUrl: string;
  private readonly ai: Ai;
  private socket: WebSocket | null = null;
  private run: Run | null = null;
  private readonly driverApps = new Map<number, WebSocket>();
  private queue: Promise<void> = Promise.resolve();

  constructor(pool: Pool, hub: DispatcherHub, osrmUrl: string, ai: Ai) {
    this.pool = pool;
    this.hub = hub;
    this.osrmUrl = osrmUrl;
    this.ai = ai;
  }

  /** The newest simulator wins, so starting another scenario replaces the running one. */
  connect(socket: WebSocket): void {
    this.socket?.close(4000, 'Another simulation was started');
    this.socket = socket;
    socket.on('error', () => socket.terminate());
    socket.on('close', () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.enqueue(async () => {
        if (this.socket) return; // a new shift is already on its way
        this.run = null;
        this.closeDriverApps('No shift is running');
      });
    });
    socket.on('message', (data) => {
      this.enqueue(async () => {
        if (this.socket !== socket) return;
        try {
          const begun = performance.now();
          const message = fromSimulator.parse(JSON.parse(String(data)));
          await this.handle(socket, message, performance.now() - begun);
        } catch (error) {
          console.error('Simulation stopped:', error);
          this.send(socket, { type: 'error', message: 'The backend could not process this message; see its log' });
          socket.close();
        }
      });
    });
  }

  /**
   * A person opens the driver app. Without "previous" they take over the driver.
   * With it, an app that lost its connection carries on, unless someone else took over meanwhile.
   */
  connectDriverApp(socket: WebSocket, driverId: number, previous: Control | null): void {
    const guarded = (work: () => Promise<void>) =>
      this.enqueue(async () => {
        if (socket.readyState !== socket.OPEN) return;
        try {
          await work();
        } catch (error) {
          if (!(error instanceof AppError)) console.error(`Driver app ${driverId} failed:`, error);
          const missing = error instanceof AppError && error.status === 404;
          if (missing) socket.close(DRIVER_CLOSED.unavailable, error.message);
          else socket.close(1011, 'Something went wrong');
        }
      });

    socket.on('error', () => socket.terminate());
    // The driver stays with this person, so a lost connection or a closed tab does not hand it back
    socket.on('close', () => {
      if (this.driverApps.get(driverId) === socket) this.driverApps.delete(driverId);
    });
    guarded(() => (previous ? this.resume(socket, driverId, previous) : this.takeOver(socket, driverId)));
    socket.on('message', (data) => {
      guarded(async () => {
        if (!this.run || this.driverApps.get(driverId) !== socket) return;
        const message = fromDriver.parse(JSON.parse(String(data)));
        if (message.type === 'update') await this.updateFromDriverApp(this.run, socket, driverId, message);
        else await this.release(this.run, socket, driverId);
      });
    });
  }

  /** Tells the simulator about an offer. A driver app hears about it in the answer to its next update. */
  offer(offer: Offer): void {
    if (this.run && this.run.notSimulated.get(offer.driverId) !== 'human') this.send(this.run.simulator, { type: 'offer', offer });
  }

  /** Turns a driver's note into an incident, and changes the ETA of every order it delays. */
  async report(driverId: number, control: Control, note: DriverNote): Promise<Incident> {
    const { run } = this;
    if (run?.id !== control.runId || !(await stillInControl(this.pool, driverId, control))) {
      throw new AppError(409, 'NOT_IN_CONTROL', 'You are not driving as this driver any more');
    }
    const repeated = await findIncident(this.pool, note.actionId);
    if (repeated) return repeated;

    // Time and place of the report, not of the moment the AI has finished reading it
    const at = new Date(run.now);
    const position = await driverPosition(this.pool, run.id, driverId);
    const transcript = 'text' in note ? note.text : await this.listen(note.audio, note.contentType);
    const read = await readNote(this.ai, transcript);
    if (!read) throw new AppError(422, 'NOT_UNDERSTOOD', 'No problem was understood. Please say or type what is wrong.');
    const facts = incidentFacts(read, position);

    return this.inTurn(async () => {
      if (this.run !== run) throw new AppError(409, 'NO_SHIFT', 'That shift is over');
      const source = 'text' in note ? 'text' : 'voice';
      const incident = (await findIncident(this.pool, note.actionId))
        ?? (await createIncident(this.pool, { ...facts, runId: run.id, driverId, actionId: note.actionId, source, transcript, at }));
      await this.updateDelays(run);
      this.hub.eventsChanged();
      return incident;
    });
  }

  async resolve(incidentId: number, dispatcherId: number): Promise<void> {
    await this.inTurn(async () => {
      const { run } = this;
      if (!run) throw new AppError(409, 'NO_SHIFT', 'No shift is running');
      await resolveIncident(this.pool, run.id, incidentId, new Date(run.now), dispatcherId);
      await this.updateDelays(run);
      this.hub.eventsChanged();
    });
  }

  close(): void {
    this.socket?.terminate();
    for (const socket of this.driverApps.values()) socket.terminate();
  }

  /** One at a time: each simulated second or driver update is finished before the next one starts. */
  private enqueue(work: () => Promise<void>): void {
    this.queue = this.queue.then(work).catch((error) => console.error('Simulation step failed:', error));
  }

  /** Like enqueue, for a caller who waits for the result. */
  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => this.enqueue(() => work().then(resolve, reject)));
  }

  private async listen(audio: Buffer, contentType: string): Promise<string> {
    let text: string;
    try {
      text = await this.ai.transcribe(audio, contentType, SPEECH_HINT);
    } catch (error) {
      if (!(error instanceof AiUnavailable)) throw error;
      throw new AppError(503, 'NO_SPEECH_TO_TEXT', 'Voice notes do not work right now. Please type your message.');
    }
    if (!text) throw new AppError(422, 'NOTHING_HEARD', 'Nothing was heard. Please try again or type your message.');
    return text;
  }

  private async updateDelays(run: Run): Promise<void> {
    run.delaysUpdatedAt = run.now;
    run.hasIncidents = await updateDelays(this.pool, run.id, new Date(run.now));
  }

  private async takeOver(socket: WebSocket, driverId: number): Promise<void> {
    const { run } = this;
    if (!run) return socket.close(DRIVER_CLOSED.unavailable, 'No shift is running');
    if (!run.allowDriverApps) return socket.close(DRIVER_CLOSED.unavailable, 'A measurement is running, so nobody can drive now');
    const { rows } = await this.pool.query<{ name: string; vehicle: string }>('SELECT name, vehicle FROM drivers WHERE id = $1', [driverId]);
    const { epoch, position, odometerM, work, job } = await changeControl(this.pool, this.osrmUrl, run.id, driverId, 'human');
    if (run.notSimulated.get(driverId) !== 'human') this.send(run.simulator, { type: 'taken_over', driverId });
    run.notSimulated.set(driverId, 'human');

    this.useDriverApp(socket, driverId);
    const { speed, now } = run;
    this.sendToDriver(socket, {
      type: 'taken_over', control: { runId: run.id, epoch }, ...rows[0]!, speed, now, position, odometerM, work, job,
    });
  }

  private async resume(socket: WebSocket, driverId: number, previous: Control): Promise<void> {
    if (this.run?.id !== previous.runId) return socket.close(DRIVER_CLOSED.unavailable, 'That shift is over');
    if (!(await stillInControl(this.pool, driverId, previous))) {
      return socket.close(DRIVER_CLOSED.openedElsewhere, 'This driver was opened somewhere else');
    }
    this.useDriverApp(socket, driverId);
  }

  private useDriverApp(socket: WebSocket, driverId: number): void {
    this.driverApps.get(driverId)?.close(DRIVER_CLOSED.openedElsewhere, 'This driver was opened somewhere else');
    this.driverApps.set(driverId, socket);
  }

  private async updateFromDriverApp(run: Run, socket: WebSocket, driverId: number, update: DriverUpdate): Promise<void> {
    // The app guesses the simulated time while it has no connection, so it can be slightly ahead
    const own = <T extends Fix | DriverAction>(item: T): T => ({ ...item, driverId, at: Math.min(item.at, run.now) });
    if (update.fixes.length) await this.receiveFixes(run, update.fixes.map(own));

    const results: ActionResult[] = [];
    for (const action of update.actions.map(own)) {
      const result = await this.apply(action);
      if (!result.ok && result.retry) break; // the actions after this one depend on it
      results.push(result);
    }
    if (results.length && run.hasIncidents) await this.updateDelays(run);
    if (results.length) this.hub.eventsChanged();
    this.sendToDriver(socket, { type: 'ack', results, work: await readWork(this.pool, run.id, driverId) });
  }

  /** Hands the driver back to the simulator, which carries on from the same place. */
  private async release(run: Run, socket: WebSocket, driverId: number): Promise<void> {
    const { position, odometerM, work, job } = await changeControl(this.pool, this.osrmUrl, run.id, driverId, 'simulator');
    run.notSimulated.set(driverId, 'returning');
    this.send(run.simulator, { type: 'released', driverId, position, odometerM, job });
    if (work?.offer) this.offer({ ...work.offer, orderId: work.order.id, driverId });
    socket.close(DRIVER_CLOSED.released, 'Released');
  }

  private closeDriverApps(reason: string): void {
    for (const socket of this.driverApps.values()) socket.close(DRIVER_CLOSED.unavailable, reason);
    this.driverApps.clear();
  }

  private sendToDriver(socket: WebSocket, message: ToDriver): void {
    socket.send(JSON.stringify(message));
  }

  private send(simulator: WebSocket, message: ToSimulator): void {
    simulator.send(JSON.stringify(message));
  }

  private async handle(simulator: WebSocket, message: FromSimulator, reading: number): Promise<void> {
    if (message.type === 'start') {
      this.run = await this.start(simulator, message);
      this.send(simulator, { type: 'started', runId: this.run.id });
      return;
    }
    if (!this.run) throw new Error('The first message must be "start"');
    if (message.type === 'tick') {
      const { results, ...took } = await this.tick(this.run, message);
      this.send(simulator, { type: 'ack', tick: message.tick, results, took: { reading, ...took } });
    } else {
      const summary = await this.finish(this.run);
      this.run = null;
      this.closeDriverApps('The shift is over');
      this.send(simulator, { type: 'finished', summary });
    }
  }

  private async start(simulator: WebSocket, message: StartMessage): Promise<Run> {
    const now = new Date(message.now);
    const runId = await transaction(this.pool, async (tx) => {
      await tx.query(`UPDATE runs SET status = 'finished' WHERE status = 'active'`);
      const { rows } = await tx.query<{ id: number }>(
        'INSERT INTO runs (scenario, policy, seed, speed, sim_now) VALUES ($1, $2, $3, $4, $5) RETURNING id',
        [message.scenario, message.policy, message.seed, message.speed, now],
      );
      const id = rows[0]!.id;
      const drivers = JSON.stringify(message.drivers);
      await tx.query(
        `INSERT INTO drivers (id, name, vehicle)
         SELECT id, name, vehicle FROM jsonb_to_recordset($1) AS d(id int, name text, vehicle text)
         ON CONFLICT (id) DO UPDATE SET name = excluded.name, vehicle = excluded.vehicle`,
        [drivers],
      );
      await tx.query('DELETE FROM driver_state');
      await tx.query(
        `INSERT INTO driver_state (driver_id, run_id, position, recorded_at)
         SELECT id, $2, ST_Point((position->>0)::float8, (position->>1)::float8, 4326)::geography, $3
         FROM jsonb_to_recordset($1) AS d(id int, position jsonb)`,
        [drivers, id, now],
      );
      // Otherwise PostgreSQL still thinks the table is small, and the first GPS save took 22 seconds with 8000 drivers
      await tx.query('ANALYZE driver_state');
      await appendEvent(tx, { runId: id, name: 'run_started', occurredAt: now });
      return id;
    });
    this.hub.forgetPositions();
    this.hub.eventsChanged();
    this.closeDriverApps('A new shift is starting');
    const { policy, speed, allowDriverApps, now: startsAt } = message;
    return {
      id: runId, simulator, policy, speed, allowDriverApps, now: startsAt, sentAt: Date.now(), gps: new GpsFilter(), hasIncidents: false, delaysUpdatedAt: 0,
      notSimulated: new Map(),
    };
  }

  private async tick(run: Run, message: TickMessage): Promise<{ results: ActionResult[] } & Omit<BackendTook, 'reading'>> {
    const begun = performance.now();
    const now = new Date(message.now);
    run.now = message.now;
    run.sentAt = message.sentAt;
    const simulated = (item: { driverId: number }) => !run.notSimulated.has(item.driverId);
    const actions = message.actions.filter(simulated);
    const routes = message.routes.filter(simulated);

    await this.receiveFixes(run, message.fixes.filter(simulated));
    const saved = performance.now();
    await this.pool.query('UPDATE runs SET sim_now = $2 WHERE id = $1', [run.id, now]);

    const results: ActionResult[] = [];
    for (const action of actions) results.push(await this.apply(action));

    if (routes.length || message.orders.length) {
      await transaction(this.pool, async (tx) => {
        for (const { driverId, points } of routes) await saveRoute(tx, driverId, [{ points }]);
        for (const order of message.orders) await insertOrder(tx, run.id, order, now);
      });
    }

    const expired = await this.expireOffers(run.id, now);
    const offers = await assignAutomatically(this.pool, this.osrmUrl, this.ai, run.id, run.policy);
    for (const offer of offers) this.offer(offer);

    const checkIncidents = run.hasIncidents && (actions.length > 0 || run.now - run.delaysUpdatedAt >= UPDATE_DELAYS_EVERY_MS);
    if (checkIncidents) await this.updateDelays(run);

    if (actions.length || message.orders.length || expired || offers.length || checkIncidents) this.hub.eventsChanged();
    for (const [driverId, state] of run.notSimulated) if (state === 'returning') run.notSimulated.delete(driverId);
    for (const socket of this.driverApps.values()) this.sendToDriver(socket, { type: 'clock', now: message.now });
    return { results, gps: saved - begun, orders: performance.now() - saved };
  }

  private async receiveFixes(run: Run, fixes: Fix[]): Promise<void> {
    const checked = fixes.map((fix) => ({ ...fix, ...run.gps.check(fix) }));
    const live: LivePosition[] = checked
      .filter((fix) => fix.isLatest)
      .map(({ driverId, at, position, heading }) => ({ id: driverId, at, position, heading }));
    // Shown before saving, so a busy database does not slow down the map
    this.hub.positionsChanged(run.now, run.sentAt, live);
    if (checked.length) await saveFixes(this.pool, run.id, checked);
  }

  private async apply(action: DriverAction): Promise<ActionResult> {
    const { actionId, driverId } = action;
    try {
      return { actionId, driverId, ok: true, job: await applyDriverAction(this.pool, this.osrmUrl, action) };
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      return { actionId, driverId, ok: false, code: error.code, retry: error.status >= 500 };
    }
  }

  /** Takes back offers that nobody answered in time. Returns whether there were any. */
  private async expireOffers(runId: number, now: Date): Promise<boolean> {
    const due = await this.pool.query<{ id: number }>(
      `SELECT id FROM assignments WHERE run_id = $1 AND status = 'offered' AND expires_at <= $2 ORDER BY id`,
      [runId, now],
    );
    for (const { id } of due.rows) {
      await transaction(this.pool, async (tx) => {
        const { rows } = await tx.query<{ order_id: number; driver_id: number }>(
          `UPDATE assignments SET status = 'expired', closed_at = $2 WHERE id = $1 AND status = 'offered'
           RETURNING order_id, driver_id`,
          [id, now],
        );
        const offer = rows[0];
        if (!offer) return; // answered a moment ago
        await tx.query(`UPDATE orders SET status = 'created' WHERE id = $1`, [offer.order_id]);
        await appendEvent(tx, { runId, name: 'offer_expired', orderId: offer.order_id, driverId: offer.driver_id, occurredAt: now });
      });
    }
    return due.rows.length > 0;
  }

  private async finish(run: Run): Promise<RunSummary> {
    const summary = await transaction(this.pool, async (tx) => {
      const { rows: runs } = await tx.query<{ sim_now: Date }>(
        `UPDATE runs SET status = 'finished' WHERE id = $1 RETURNING sim_now`,
        [run.id],
      );
      const { rows } = await tx.query<RunSummary>(
        `SELECT count(*) AS orders,
                count(*) FILTER (WHERE status = 'delivered') AS delivered,
                count(*) FILTER (WHERE status = 'delivered' AND delivered_at <= deadline) AS "onTime",
                coalesce(sum(greatest(0, extract(epoch FROM delivered_at - deadline))) / 60, 0)::float8 AS "lateMinutes",
                coalesce(avg(extract(epoch FROM delivered_at - created_at)) / 60, 0)::float8 AS "averageMinutes",
                -- Added up in a fixed order, because decimals added in another order can differ in the last digit
                (SELECT coalesce(sum(odometer_m ORDER BY driver_id), 0) / 1000 FROM driver_state WHERE run_id = $1) AS "distanceKm",
                (SELECT json_build_object(
                          'ai', count(*) FILTER (WHERE s.source = 'ai'),
                          'formula', count(*) FILTER (WHERE s.source = 'score' AND jsonb_array_length(s.candidates) > 1),
                          'noChoice', count(*) FILTER (WHERE jsonb_array_length(s.candidates) = 1))
                 FROM suggestions s JOIN orders o ON o.id = s.order_id
                 WHERE o.run_id = $1 AND o.created_by IS NULL) AS choices
         FROM orders WHERE run_id = $1`,
        [run.id],
      );
      await appendEvent(tx, { runId: run.id, name: 'run_finished', payload: rows[0], occurredAt: runs[0]!.sim_now });
      return rows[0]!;
    });
    this.hub.eventsChanged();
    return summary;
  }
}
