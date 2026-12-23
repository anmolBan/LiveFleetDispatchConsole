import {
  DRIVER_CLOSED, type ActionResult, type Control, type DriverAction, type DriverUpdate, type Fix, type FromSimulator, type LivePosition,
  type NewOrder, type Offer, type RunSummary, type StartMessage, type TickMessage, type ToDriver, type ToSimulator,
} from '@fleet/shared';
import type { WebSocket } from 'ws';
import { assignNearest } from './auto-dispatch.ts';
import { transaction, type Pool } from './db.ts';
import type { DispatcherHub } from './dispatcher-hub.ts';
import { applyDriverAction, saveRoute } from './driver-actions.ts';
import { changeControl, readWork, stillInControl } from './driver-control.ts';
import { AppError } from './errors.ts';
import { appendEvent } from './events.ts';
import { GpsFilter } from './gps-filter.ts';
import { saveFixes } from './location-history.ts';
import { fromDriver, fromSimulator } from './messages.ts';

type Run = {
  id: number;
  policy: StartMessage['policy'];
  speed: number;
  now: number;
  sentAt: number;
  gps: GpsFilter;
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
  private socket: WebSocket | null = null;
  private run: Run | null = null;
  private readonly driverApps = new Map<number, WebSocket>();
  private queue: Promise<void> = Promise.resolve();

  constructor(pool: Pool, hub: DispatcherHub, osrmUrl: string) {
    this.pool = pool;
    this.hub = hub;
    this.osrmUrl = osrmUrl;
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
          await this.handle(fromSimulator.parse(JSON.parse(String(data))));
        } catch (error) {
          console.error('Simulation stopped:', error);
          this.send({ type: 'error', message: 'The backend could not process this message; see its log' });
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
    if (this.run?.notSimulated.get(offer.driverId) !== 'human') this.send({ type: 'offer', offer });
  }

  close(): void {
    this.socket?.terminate();
    for (const socket of this.driverApps.values()) socket.terminate();
  }

  /** One at a time: each simulated second or driver update is finished before the next one starts. */
  private enqueue(work: () => Promise<void>): void {
    this.queue = this.queue.then(work).catch((error) => console.error('Simulation step failed:', error));
  }

  private async takeOver(socket: WebSocket, driverId: number): Promise<void> {
    const { run } = this;
    if (!run) return socket.close(DRIVER_CLOSED.unavailable, 'No shift is running');
    const { rows } = await this.pool.query<{ name: string; vehicle: string }>('SELECT name, vehicle FROM drivers WHERE id = $1', [driverId]);
    const { epoch, position, odometerM, work, job } = await changeControl(this.pool, this.osrmUrl, run.id, driverId, 'human');
    if (run.notSimulated.get(driverId) !== 'human') this.send({ type: 'taken_over', driverId });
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
    if (results.length) this.hub.eventsChanged();
    this.sendToDriver(socket, { type: 'ack', results, work: await readWork(this.pool, run.id, driverId) });
  }

  /** Hands the driver back to the simulator, which carries on from the same place. */
  private async release(run: Run, socket: WebSocket, driverId: number): Promise<void> {
    const { position, odometerM, work, job } = await changeControl(this.pool, this.osrmUrl, run.id, driverId, 'simulator');
    run.notSimulated.set(driverId, 'returning');
    this.send({ type: 'released', driverId, position, odometerM, job });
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

  private send(message: ToSimulator): void {
    this.socket?.send(JSON.stringify(message));
  }

  private async handle(message: FromSimulator): Promise<void> {
    if (message.type === 'start') {
      this.run = await this.start(message);
      this.send({ type: 'started', runId: this.run.id });
      return;
    }
    if (!this.run) throw new Error('The first message must be "start"');
    if (message.type === 'tick') {
      const results = await this.tick(this.run, message);
      this.send({ type: 'ack', tick: message.tick, results });
    } else {
      const summary = await this.finish(this.run);
      this.run = null;
      this.closeDriverApps('The shift is over');
      this.send({ type: 'finished', summary });
    }
  }

  private async start(message: StartMessage): Promise<Run> {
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
      await appendEvent(tx, { runId: id, name: 'run_started', occurredAt: now });
      return id;
    });
    this.hub.forgetPositions();
    this.hub.eventsChanged();
    this.closeDriverApps('A new shift is starting');
    const { policy, speed } = message;
    return { id: runId, policy, speed, now: message.now, sentAt: Date.now(), gps: new GpsFilter(), notSimulated: new Map() };
  }

  private async tick(run: Run, message: TickMessage): Promise<ActionResult[]> {
    const now = new Date(message.now);
    run.now = message.now;
    run.sentAt = message.sentAt;
    const simulated = (item: { driverId: number }) => !run.notSimulated.has(item.driverId);
    const actions = message.actions.filter(simulated);
    const routes = message.routes.filter(simulated);

    await this.receiveFixes(run, message.fixes.filter(simulated));
    await this.pool.query('UPDATE runs SET sim_now = $2 WHERE id = $1', [run.id, now]);

    const results: ActionResult[] = [];
    for (const action of actions) results.push(await this.apply(action));

    if (routes.length || message.orders.length) {
      await transaction(this.pool, async (tx) => {
        for (const { driverId, points } of routes) await saveRoute(tx, driverId, [{ points }]);
        for (const order of message.orders) await this.createOrder(tx, run.id, order, now);
      });
    }

    const expired = await this.expireOffers(run.id, now);
    const offers = run.policy === 'nearest' ? await assignNearest(this.pool, run.id) : [];
    for (const offer of offers) this.offer(offer);

    if (actions.length || message.orders.length || expired || offers.length) this.hub.eventsChanged();
    for (const [driverId, state] of run.notSimulated) if (state === 'returning') run.notSimulated.delete(driverId);
    for (const socket of this.driverApps.values()) this.sendToDriver(socket, { type: 'clock', now: message.now });
    return results;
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

  private async createOrder(tx: Parameters<typeof appendEvent>[0], runId: number, order: NewOrder, now: Date): Promise<void> {
    const { rows } = await tx.query<{ id: number }>(
      `INSERT INTO orders (run_id, code, pickup, pickup_name, dropoff, dropoff_name, zone_id, deadline, created_at)
       SELECT $1, $2, ST_Point($3, $4, 4326)::geography, $5, d.point, $8,
              (SELECT z.id FROM zones z WHERE ST_Covers(z.area, d.point) ORDER BY z.id LIMIT 1), $9, $10
       FROM (SELECT ST_Point($6, $7, 4326)::geography AS point) d
       RETURNING id`,
      [runId, order.code, ...order.pickup, order.pickupName, ...order.dropoff, order.dropoffName, new Date(order.deadline), now],
    );
    await appendEvent(tx, { runId, name: 'order_created', orderId: rows[0]!.id, occurredAt: now });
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
                (SELECT coalesce(sum(odometer_m), 0) / 1000 FROM driver_state WHERE run_id = $1) AS "distanceKm"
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
