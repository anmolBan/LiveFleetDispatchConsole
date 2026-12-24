import { setTimeout as sleep } from 'node:timers/promises';
import { findRoute, type BackendTook, type DriverAction, type Fix, type RunSummary, type TickMessage } from '@fleet/shared';
import { Connection } from './connection.ts';
import { SimulatedDriver } from './driver.ts';
import { createRandom, type Random } from './random.ts';
import { createDrivers, createOrders, randomPoint, type Scenario } from './scenario.ts';

const MAX_STARTS_PER_SECOND = 25;

export type RunOptions = {
  backendUrl: string;
  osrmUrl: string;
  key: string;
  /** Run as fast as the backend can keep up, ignoring the scenario's speed. */
  unlimited?: boolean;
  /** End as soon as every order is delivered. */
  stopWhenDelivered?: boolean;
  /** Let no person drive, because that would spoil a measurement. */
  simulatedOnly?: boolean;
  onProgress?: (minutes: number, actualSpeed: number) => void;
  /** Called after every simulated second with the real time it took. Return false to end the run. */
  onSecond?: (tick: number, took: SecondTook) => boolean;
};

/** Real milliseconds: moving the drivers, finding routes for those who set off, each part of the backend, and sending messages. */
export type SecondTook = BackendTook & { simulator: number; routes: number; sending: number };

/**
 * Plays a scenario. The next second only starts after the backend confirms the last one,
 * so the outcome does not depend on how fast either program happens to run.
 */
export async function runScenario(scenario: Scenario, options: RunOptions): Promise<RunSummary> {
  const start = Date.parse(scenario.startsAt);
  const newDrivers = createDrivers(scenario);
  const drivers = new Map(newDrivers.map((d) => [d.id, new SimulatedDriver(d.id, d.position, scenario)]));
  const destinations = new Map<number, Random>(newDrivers.map((d) => [d.id, createRandom(scenario.seed, `roam-${d.id}`)]));
  const orders = createOrders(scenario);

  const connection = await Connection.open(options.backendUrl, options.key);
  try {
    connection.send({
      type: 'start',
      scenario: scenario.name,
      policy: scenario.policy,
      seed: scenario.seed,
      speed: scenario.speed,
      now: start,
      drivers: newDrivers,
      allowDriverApps: !options.simulatedOnly,
    });
    const reply = await connection.receive();
    if (reply.type !== 'started') throw new Error(`Expected "started" but got "${reply.type}"`);

    const totalSeconds = Math.round(scenario.durationMinutes * 60);
    const interval = 1000 / scenario.speed;
    const startedAt = performance.now();
    let due = startedAt;
    let undelivered = orders.length;

    for (let tick = 1; tick <= totalSeconds; tick++) {
      const now = start + tick * 1000;
      const begun = performance.now();
      const actions: DriverAction[] = [];
      const fixes: Fix[] = [];
      for (const driver of drivers.values()) {
        const action = driver.step(now);
        if (action) actions.push(action);
        const fix = driver.readGps(now);
        if (fix) fixes.push(fix);
      }
      const moved = performance.now();
      const routes = await startRoaming(drivers, destinations, now, options.osrmUrl);
      const routed = performance.now();

      const message: TickMessage = { type: 'tick', tick, now, sentAt: Date.now(), fixes, actions, routes, orders: [] };
      while (orders[0] && orders[0].second <= tick) message.orders.push(orders.shift()!.order);
      connection.send(message);
      const sent = performance.now();

      let took: BackendTook;
      for (;;) {
        const answer = await connection.receive();
        if (answer.type === 'offer') drivers.get(answer.offer.driverId)?.receiveOffer(answer.offer, now);
        if (answer.type === 'order_cancelled') drivers.get(answer.driverId)?.orderCancelled(answer.orderId, now);
        if (answer.type === 'taken_over') drivers.get(answer.driverId)?.takenOver();
        if (answer.type === 'released') drivers.get(answer.driverId)?.released(answer.position, answer.odometerM, answer.job, now);
        if (answer.type === 'ack') {
          for (const result of answer.results) {
            drivers.get(result.driverId)?.receiveResult(result, now);
            const action = actions.find(({ actionId }) => actionId === result.actionId);
            if (result.ok && action?.type === 'delivered') undelivered -= 1;
          }
          took = answer.took;
          break;
        }
      }

      const sending = performance.now() - sent - took.reading - took.gps - took.orders;
      const goOn = options.onSecond?.(tick, { ...took, sending, simulator: moved - begun + (sent - routed), routes: routed - moved });
      if (goOn === false) break;
      if (options.stopWhenDelivered && undelivered === 0) break;
      if (tick % 300 === 0) options.onProgress?.(tick / 60, (tick * 1000) / (performance.now() - startedAt));
      if (!options.unlimited) {
        // After a delay, carry on at normal pace instead of rushing to catch up
        due = Math.max(due + interval, performance.now() - interval);
        const wait = due - performance.now();
        if (wait > 1) await sleep(wait);
      }
    }

    connection.send({ type: 'finish' });
    for (;;) {
      const answer = await connection.receive();
      if (answer.type === 'finished') return answer.summary;
    }
  } finally {
    connection.close();
  }
}

/** Drivers with nothing to do set off, a few each second, so a large fleet does not ask for every route at once. */
async function startRoaming(
  drivers: Map<number, SimulatedDriver>,
  destinations: Map<number, Random>,
  now: number,
  osrmUrl: string,
): Promise<TickMessage['routes']> {
  const starting = [...drivers.values()].flatMap((driver) => {
    const from = driver.roamFrom(now);
    return from ? [{ driver, from }] : [];
  });
  return Promise.all(
    starting.slice(0, MAX_STARTS_PER_SECOND).map(async ({ driver, from }) => {
      const [leg] = await findRoute(osrmUrl, [from, randomPoint(destinations.get(driver.id)!)]);
      driver.roam(leg!);
      return { driverId: driver.id, points: leg!.points };
    }),
  );
}
