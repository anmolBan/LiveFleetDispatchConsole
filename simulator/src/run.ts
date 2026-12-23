import { setTimeout as sleep } from 'node:timers/promises';
import { findRoute, type DriverAction, type Fix, type RunSummary, type TickMessage } from '@fleet/shared';
import { Connection } from './connection.ts';
import { SimulatedDriver } from './driver.ts';
import { createRandom, type Random } from './random.ts';
import { createDrivers, createOrders, randomPoint, type Scenario } from './scenario.ts';

export type RunOptions = {
  backendUrl: string;
  osrmUrl: string;
  key: string;
  /** Run as fast as the backend can keep up, ignoring the scenario's speed. */
  unlimited?: boolean;
  /** End as soon as every order is delivered, and let no person drive. */
  comparison?: boolean;
  onProgress?: (minutes: number, actualSpeed: number) => void;
};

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
      allowDriverApps: !options.comparison,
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
      const actions: DriverAction[] = [];
      const fixes: Fix[] = [];
      for (const driver of drivers.values()) {
        const action = driver.step(now);
        if (action) actions.push(action);
        const fix = driver.readGps(now);
        if (fix) fixes.push(fix);
      }
      const routes = await startRoaming(drivers, destinations, now, options.osrmUrl);

      const message: TickMessage = { type: 'tick', tick, now, sentAt: Date.now(), fixes, actions, routes, orders: [] };
      while (orders[0] && orders[0].second <= tick) message.orders.push(orders.shift()!.order);
      connection.send(message);

      for (;;) {
        const answer = await connection.receive();
        if (answer.type === 'offer') drivers.get(answer.offer.driverId)?.receiveOffer(answer.offer, now);
        if (answer.type === 'taken_over') drivers.get(answer.driverId)?.takenOver();
        if (answer.type === 'released') drivers.get(answer.driverId)?.released(answer.position, answer.odometerM, answer.job, now);
        if (answer.type === 'ack') {
          for (const result of answer.results) {
            drivers.get(result.driverId)?.receiveResult(result, now);
            const action = actions.find(({ actionId }) => actionId === result.actionId);
            if (result.ok && action?.type === 'delivered') undelivered -= 1;
          }
          break;
        }
      }

      if (options.comparison && undelivered === 0) break;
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

async function startRoaming(
  drivers: Map<number, SimulatedDriver>,
  destinations: Map<number, Random>,
  now: number,
  osrmUrl: string,
): Promise<TickMessage['routes']> {
  const starting = [...drivers.values()].flatMap((driver) => {
    const from = driver.roamFrom(now);
    return from ? [{ driver, from, to: randomPoint(destinations.get(driver.id)!) }] : [];
  });
  const routes: TickMessage['routes'] = [];
  // A few at a time, so a large fleet does not flood the routing service at the start
  for (let i = 0; i < starting.length; i += 25) {
    await Promise.all(
      starting.slice(i, i + 25).map(async ({ driver, from, to }) => {
        const [leg] = await findRoute(osrmUrl, [from, to]);
        driver.roam(leg!);
        routes.push({ driverId: driver.id, points: leg!.points });
      }),
    );
  }
  return routes;
}
