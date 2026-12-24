import {
  DRIVER_CLOSED, type ActionResult, type BackendTook, type Control, type DriverAction, type DriverUpdate, type Fix, type FromSimulator,
  type Job, type LivePosition, type Offer, type RunSummary, type StartMessage, type TickMessage, type ToSimulator,
} from '@fleet/shared';
import type { WebSocket } from 'ws';
import type { Ai } from './ai.ts';
import { updateArrivals } from './arrivals.ts';
import { assignAutomatically } from './auto-dispatch.ts';
import type { Bus } from './bus.ts';
import { transaction, type Pool } from './db.ts';
import type { DispatcherHub } from './dispatcher-hub.ts';
import { applyDriverAction, saveRoute } from './driver-actions.ts';
import { changeControl, readWork, stillInControl } from './driver-control.ts';
import { closeDriver, sendToDriver } from './driver-gateway.ts';
import { AppError } from './errors.ts';
import { appendEvent } from './events.ts';
import { GpsFilter } from './gps-filter.ts';
import { createIncident, findIncident, resolveIncident } from './incidents.ts';
import { saveFixes } from './location-history.ts';
import { fromSimulator } from './messages.ts';
import { insertOrder } from './orders.ts';
import type { DriverLink, ShiftQueue, ShiftTask } from './shift-queue.ts';
import { Trip } from './trip.ts';

const UPDATE_ARRIVALS_EVERY_MS = 10_000; // on the simulated clock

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
  /** Drivers on the way with an order. */
  trips: Map<number, Trip>;
  arrivalsUpdatedAt: number;
  /**
   * Drivers whose simulator messages are ignored. "returning" lasts one more tick after a release,
   * because the simulator may have written that tick before it heard about the release.
   */
  notSimulated: Map<number, 'human' | 'returning'>;
  /** Stops taking tasks from the queue, and tells the other backends that this shift is over. */
  stop: () => Promise<void>;
};

const REPLACED = 4000;

/**
 * Plays the messages of the one connected simulator, and the tasks that all backends leave in the queue, into the
 * database and the live view. Every backend has one of these, but only the one that the simulator reached plays a shift.
 */
export class Simulation {
  private readonly pool: Pool;
  private readonly bus: Bus;
  private readonly tasks: ShiftQueue;
  private readonly hub: DispatcherHub;
  private readonly osrmUrl: string;
  private readonly ai: Ai;
  private socket: WebSocket | null = null;
  /** The number of the newest simulator on any backend. */
  private newest = 0;
  private run: Run | null = null;
  private readonly driverApps = new Map<number, DriverLink>();
  private queue: Promise<void> = Promise.resolve();

  constructor(pool: Pool, bus: Bus, tasks: ShiftQueue, hub: DispatcherHub, osrmUrl: string, ai: Ai) {
    this.pool = pool;
    this.bus = bus;
    this.tasks = tasks;
    this.hub = hub;
    this.osrmUrl = osrmUrl;
    this.ai = ai;
    bus.onGap(() => (this.newest = 0)); // Redis starts counting again after a restart
  }

  async listen(): Promise<void> {
    await this.bus.subscribe('simulators', (text) => {
      const number = Number(text);
      if (number <= this.newest) return;
      this.newest = number;
      this.socket?.close(REPLACED, 'Another simulation was started');
    });
  }

  /** The newest simulator wins, whichever backend it reached, so starting another scenario replaces the running one. */
  connect(socket: WebSocket): void {
    const claimed = this.claim(socket);
    socket.on('error', () => socket.terminate());
    socket.on('close', () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.enqueue(async () => {
        if (this.socket) return; // a new shift is already on its way
        await this.endShift('No shift is running');
      });
    });
    socket.on('message', (data) => {
      this.enqueue(async () => {
        await claimed;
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

  async close(): Promise<void> {
    this.socket?.terminate();
    this.socket = null;
    await this.inTurn(() => this.endShift('No shift is running'));
  }

  /** Two simulators can connect to two backends at the same moment, so Redis numbers them. */
  private async claim(socket: WebSocket): Promise<void> {
    try {
      const number = await this.bus.redis.incr(this.bus.key('simulators'));
      if (number < this.newest) return socket.close(REPLACED, 'Another simulation was started');
      this.newest = number;
      this.socket?.close(REPLACED, 'Another simulation was started');
      this.socket = socket;
      this.bus.publish('simulators', number);
    } catch (error) {
      console.error('Redis:', error instanceof Error ? error.message : error);
      socket.close(1011, 'The backend has no connection to Redis');
    }
  }

  /** What another backend, or this one, left for the shift. */
  private async handleTask(runId: number, task: ShiftTask): Promise<unknown> {
    const { run } = this;
    if (run?.id !== runId) {
      if (task.type === 'driver_opened') closeDriver(this.bus, task.link, DRIVER_CLOSED.unavailable, 'That shift is over');
      throw new AppError(409, 'NO_SHIFT', 'That shift is over');
    }
    switch (task.type) {
      case 'offer':
        return this.offer(run, task.offer);
      case 'order_cancelled':
        return this.orderCancelled(run, task.driverId, task.orderId);
      case 'report_incident': {
        if (task.incident.runId !== run.id) throw new AppError(409, 'NO_SHIFT', 'That shift is over');
        const incident = (await findIncident(this.pool, task.incident.actionId)) ?? (await createIncident(this.pool, task.incident));
        await this.updateArrivals(run);
        this.hub.eventsChanged();
        return incident;
      }
      case 'resolve_incident':
        await resolveIncident(this.pool, run.id, task.incidentId, new Date(run.now), task.dispatcherId);
        await this.updateArrivals(run);
        this.hub.eventsChanged();
        return;
      case 'driver_closed':
        // The driver stays with this person, so a lost connection or a closed tab does not hand it back
        if (this.isCurrent(task.driverId, task.link)) this.driverApps.delete(task.driverId);
        return;
      default:
        return this.handleDriverTask(run, task);
    }
  }

  private async handleDriverTask(run: Run, task: Extract<ShiftTask, { type: 'driver_opened' | 'driver_message' }>): Promise<void> {
    const { link, driverId } = task;
    try {
      if (task.type === 'driver_opened') {
        if (task.previous) await this.resume(run, link, driverId, task.previous);
        else await this.takeOver(run, link, driverId);
      } else if (this.isCurrent(driverId, link)) {
        if (task.message.type === 'update') await this.updateFromDriverApp(run, link, driverId, task.message);
        else await this.release(run, link, driverId);
      }
    } catch (error) {
      if (!(error instanceof AppError)) console.error(`Driver app ${driverId} failed:`, error);
      const missing = error instanceof AppError && error.status === 404;
      if (missing) closeDriver(this.bus, link, DRIVER_CLOSED.unavailable, error.message);
      else closeDriver(this.bus, link, 1011, 'Something went wrong');
    }
  }

  /** Tells the simulator about an offer. A driver app hears about it in the answer to its next update. */
  private offer(run: Run, offer: Offer): void {
    if (run.notSimulated.get(offer.driverId) !== 'human') this.send(run.simulator, { type: 'offer', offer });
  }

  /** Stops a simulated driver. A driver app sees it in the answer to its next update. */
  private orderCancelled(run: Run, driverId: number, orderId: number): void {
    if (run.trips.get(driverId)?.orderId === orderId) run.trips.delete(driverId);
    if (run.notSimulated.get(driverId) !== 'human') this.send(run.simulator, { type: 'order_cancelled', driverId, orderId });
  }

  /** One at a time: each simulated second or driver update is finished before the next one starts. */
  private enqueue(work: () => Promise<void>): void {
    this.queue = this.queue.then(work).catch((error) => console.error('Simulation step failed:', error));
  }

  /** Like enqueue, for a caller who waits for the result. */
  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => this.enqueue(() => work().then(resolve, reject)));
  }

  private async updateArrivals(run: Run): Promise<void> {
    run.arrivalsUpdatedAt = run.now;
    const estimates = [...run.trips.values()].map((trip) => trip.estimate(run.now));
    run.hasIncidents = await updateArrivals(this.pool, run.id, new Date(run.now), estimates);
  }

  private follow(run: Run, driverId: number, job: Job | null, at: number, odometerM: number): void {
    if (job) run.trips.set(driverId, new Trip(job, { at, odometerM }));
    else run.trips.delete(driverId);
  }

  private async takeOver(run: Run, link: DriverLink, driverId: number): Promise<void> {
    const { rows } = await this.pool.query<{ name: string; vehicle: string }>('SELECT name, vehicle FROM drivers WHERE id = $1', [driverId]);
    const { epoch, position, odometerM, work, job } = await changeControl(this.pool, this.osrmUrl, run.id, driverId, 'human');
    this.follow(run, driverId, job, run.now, odometerM);
    if (run.notSimulated.get(driverId) !== 'human') this.send(run.simulator, { type: 'taken_over', driverId });
    run.notSimulated.set(driverId, 'human');

    this.useDriverApp(link, driverId);
    const { speed, now } = run;
    sendToDriver(this.bus, link, {
      type: 'taken_over', control: { runId: run.id, epoch }, ...rows[0]!, speed, now, position, odometerM, work, job,
    });
  }

  private async resume(run: Run, link: DriverLink, driverId: number, previous: Control): Promise<void> {
    if (run.id !== previous.runId) return closeDriver(this.bus, link, DRIVER_CLOSED.unavailable, 'That shift is over');
    if (!(await stillInControl(this.pool, driverId, previous))) {
      return closeDriver(this.bus, link, DRIVER_CLOSED.openedElsewhere, 'This driver was opened somewhere else');
    }
    this.useDriverApp(link, driverId);
  }

  private isCurrent(driverId: number, link: DriverLink): boolean {
    return this.driverApps.get(driverId)?.connection === link.connection;
  }

  private useDriverApp(link: DriverLink, driverId: number): void {
    const older = this.driverApps.get(driverId);
    if (older) closeDriver(this.bus, older, DRIVER_CLOSED.openedElsewhere, 'This driver was opened somewhere else');
    this.driverApps.set(driverId, link);
  }

  private async updateFromDriverApp(run: Run, link: DriverLink, driverId: number, update: DriverUpdate): Promise<void> {
    // The app guesses the simulated time while it has no connection, so it can be slightly ahead
    const own = <T extends Fix | DriverAction>(item: T): T => ({ ...item, driverId, at: Math.min(item.at, run.now) });
    if (update.fixes.length) await this.receiveFixes(run, update.fixes.map(own));

    const results: ActionResult[] = [];
    for (const action of update.actions.map(own)) {
      const result = await this.apply(run, action);
      if (!result.ok && result.retry) break; // the actions after this one depend on it
      results.push(result);
    }
    if (results.length && run.hasIncidents) await this.updateArrivals(run);
    if (results.length) this.hub.eventsChanged();
    sendToDriver(this.bus, link, { type: 'ack', results, work: await readWork(this.pool, run.id, driverId) });
  }

  /** Hands the driver back to the simulator, which carries on from the same place. */
  private async release(run: Run, link: DriverLink, driverId: number): Promise<void> {
    const { position, odometerM, work, job } = await changeControl(this.pool, this.osrmUrl, run.id, driverId, 'simulator');
    this.follow(run, driverId, job, run.now, odometerM);
    run.notSimulated.set(driverId, 'returning');
    this.send(run.simulator, { type: 'released', driverId, position, odometerM, job });
    if (work?.offer) this.offer(run, { ...work.offer, orderId: work.order.id, driverId });
    closeDriver(this.bus, link, DRIVER_CLOSED.released, 'Released');
  }

  private closeDriverApps(reason: string): void {
    for (const link of this.driverApps.values()) closeDriver(this.bus, link, DRIVER_CLOSED.unavailable, reason);
    this.driverApps.clear();
  }

  private async endShift(reason: string): Promise<void> {
    const { run } = this;
    this.run = null;
    this.closeDriverApps(reason);
    this.hub.forgetPositions();
    await run?.stop();
  }

  private send(simulator: WebSocket, message: ToSimulator): void {
    simulator.send(JSON.stringify(message));
  }

  private async handle(simulator: WebSocket, message: FromSimulator, reading: number): Promise<void> {
    if (message.type === 'start') {
      await this.endShift('A new shift is starting');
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
      await this.endShift('The shift is over');
      this.send(simulator, { type: 'finished', summary });
    }
  }

  private async start(simulator: WebSocket, message: StartMessage): Promise<Run> {
    const now = new Date(message.now);
    const runId = await transaction(this.pool, async (tx) => {
      // The backend of the last shift may still be saving its last second. Waiting for it first avoids blocking each other.
      await tx.query('LOCK TABLE driver_state IN SHARE ROW EXCLUSIVE MODE');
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
    this.hub.eventsChanged();
    const { policy, speed, allowDriverApps, now: startsAt } = message;
    return {
      id: runId, simulator, policy, speed, allowDriverApps, now: startsAt, sentAt: Date.now(), gps: new GpsFilter(), hasIncidents: false, arrivalsUpdatedAt: startsAt,
      trips: new Map(), notSimulated: new Map(),
      stop: await this.tasks.play(runId, allowDriverApps, (task) => this.inTurn(() => this.handleTask(runId, task))),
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
    for (const action of actions) results.push(await this.apply(run, action));

    if (routes.length || message.orders.length) {
      await transaction(this.pool, async (tx) => {
        for (const { driverId, points } of routes) await saveRoute(tx, run.id, driverId, [{ points }]);
        for (const order of message.orders) await insertOrder(tx, run.id, order, now);
      });
    }

    const expired = await this.expireOffers(run.id, now);
    const offers = await assignAutomatically(this.pool, this.osrmUrl, this.ai, run.id, run.policy);
    for (const offer of offers) this.offer(run, offer);

    const due = run.now - run.arrivalsUpdatedAt >= UPDATE_ARRIVALS_EVERY_MS;
    const updateArrivals = run.hasIncidents ? due || actions.length > 0 : due && run.trips.size > 0;
    if (updateArrivals) await this.updateArrivals(run);

    if (actions.length || message.orders.length || expired || offers.length || updateArrivals) this.hub.eventsChanged();
    for (const [driverId, state] of run.notSimulated) if (state === 'returning') run.notSimulated.delete(driverId);
    for (const link of this.driverApps.values()) sendToDriver(this.bus, link, { type: 'clock', now: message.now });
    return { results, gps: saved - begun, orders: performance.now() - saved };
  }

  private async receiveFixes(run: Run, fixes: Fix[]): Promise<void> {
    const checked = fixes.map((fix) => ({ ...fix, ...run.gps.check(fix) }));
    const live: LivePosition[] = checked
      .filter((fix) => fix.isLatest)
      .map(({ driverId, at, position, heading }) => ({ id: driverId, at, position, heading }));
    // Shown before saving, so a busy database does not slow down the map
    this.hub.positionsChanged(run.now, run.sentAt, live);
    for (const fix of checked) if (fix.isLatest) run.trips.get(fix.driverId)?.moved(fix);
    if (checked.length) await saveFixes(this.pool, run.id, checked);
  }

  private async apply(run: Run, action: DriverAction): Promise<ActionResult> {
    const { actionId, driverId } = action;
    try {
      const job = await applyDriverAction(this.pool, this.osrmUrl, action);
      this.follow(run, driverId, job, action.at, action.odometerM);
      return { actionId, driverId, ok: true, job };
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      return { actionId, driverId, ok: false, code: error.code, retry: error.status >= 500 };
    }
  }

  /** Takes back offers that nobody answered in time. Returns whether there were any. */
  private async expireOffers(runId: number, now: Date): Promise<boolean> {
    const due = await this.pool.query<{ id: number; orderId: number }>(
      `SELECT id, order_id AS "orderId" FROM assignments WHERE run_id = $1 AND status = 'offered' AND expires_at <= $2 ORDER BY id`,
      [runId, now],
    );
    for (const { id, orderId } of due.rows) {
      await transaction(this.pool, async (tx) => {
        await tx.query('SELECT 1 FROM orders WHERE id = $1 FOR UPDATE', [orderId]); // always before its offer, as everywhere
        const { rows } = await tx.query<{ driver_id: number }>(
          `UPDATE assignments SET status = 'expired', closed_at = $2 WHERE id = $1 AND status = 'offered'
           RETURNING driver_id`,
          [id, now],
        );
        const offer = rows[0];
        if (!offer) return; // answered or cancelled a moment ago
        await tx.query(`UPDATE orders SET status = 'created' WHERE id = $1`, [orderId]);
        await appendEvent(tx, { runId, name: 'offer_expired', orderId, driverId: offer.driver_id, occurredAt: now });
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
                count(*) FILTER (WHERE status = 'cancelled') AS cancelled,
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
