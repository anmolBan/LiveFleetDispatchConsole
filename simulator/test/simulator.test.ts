import { distanceM, PathFollower, type Leg } from '@fleet/shared';
import { expect, test } from 'vitest';
import { SIMULATOR_KEY, startServer } from '../../backend/test/helpers.ts';
import { config } from '../../backend/src/config.ts';
import { SimulatedDriver } from '../src/driver.ts';
import { runScenario } from '../src/run.ts';
import { createDrivers, createOrders, loadScenario } from '../src/scenario.ts';

/** Plays a scenario on a fresh server and returns a full record of what happened. */
async function play(database: string) {
  const server = await startServer(database);
  try {
    const summary = await runScenario(await loadScenario('quick-check'), {
      backendUrl: server.simulatorUrl, osrmUrl: config.osrmUrl, key: SIMULATOR_KEY, unlimited: true,
    });
    const events = await server.pool.query(
      `SELECT e.seq, e.type, e.occurred_at, e.driver_id, o.code FROM events e LEFT JOIN orders o ON o.id = e.order_id ORDER BY seq`,
    );
    const gps = await server.pool.query(
      `SELECT count(*) AS readings, count(*) FILTER (WHERE NOT is_valid) AS bad,
              md5(string_agg(concat(driver_id, recorded_at, ST_AsText(position), odometer_m, is_valid), ',' ORDER BY driver_id, recorded_at)) AS digest
       FROM location_history`,
    );
    return { summary, events: events.rows as { type: string }[], gps: gps.rows[0] as { readings: number; bad: number; digest: string } };
  } finally {
    await server.close();
  }
}

test('the same scenario always plays out the same way', { timeout: 120_000 }, async () => {
  const [first, second] = await Promise.all([play('replay_a'), play('replay_b')]);

  expect(second).toEqual(first);

  // The comparison only means something if plenty happened
  expect(first.summary.delivered).toBeGreaterThan(5);
  const types = new Set(first.events.map((event) => event.type));
  for (const type of ['offer_accepted', 'offer_rejected', 'offer_expired', 'order_delivered']) expect(types).toContain(type);
  expect(first.gps.bad).toBeGreaterThan(0);
  expect(first.gps.readings).toBeLessThan(8 * 32 * 60); // signal drops leave gaps
});

test('a different seed gives a different shift', async () => {
  const scenario = await loadScenario('quick-check');
  const other = { ...scenario, seed: scenario.seed + 1 };
  expect(createOrders(other)).not.toEqual(createOrders(scenario));
  expect(createDrivers(other)).not.toEqual(createDrivers(scenario));
});

test('following a path covers its full length, whatever the step size', () => {
  const leg: Leg = { points: [[77.6, 12.97], [77.601, 12.97], [77.601, 12.972], [77.601, 12.972]], seconds: [0, 10, 30, 30] };
  const length = distanceM(leg.points[0]!, leg.points[1]!) + distanceM(leg.points[1]!, leg.points[2]!);
  for (const step of [0.3, 1, 7, 100]) {
    const follower = new PathFollower(leg);
    let covered = 0;
    while (!follower.done) covered += follower.advance(step);
    expect(covered).toBeCloseTo(length, 3);
    expect(follower.position).toEqual([77.601, 12.972]);
  }
});

test('a driver answers an offer that arrives in the same second as the result of a delivery', async () => {
  const scenario = await loadScenario('comparison'); // drivers there answer after 5 seconds
  const driver = new SimulatedDriver(1, [77.6, 12.97], scenario);
  const leg: Leg = { points: [[77.6, 12.97], [77.601, 12.97]], seconds: [0, 10] };
  driver.released([77.6, 12.97], 0, { orderId: 7, nextStop: 'dropoff', legs: [leg] }, 0);
  let now = 0;
  const next = () => driver.step((now += 1000));
  let action = next();
  while (!action) action = next();
  expect(action).toMatchObject({ type: 'delivered', orderId: 7 });

  driver.receiveOffer({ assignmentId: 8, orderId: 9, driverId: 1, expiresAt: now + 30_000 }, now);
  driver.receiveResult({ actionId: action.actionId, driverId: 1, ok: true, job: null }, now);
  expect(Array.from({ length: 5 }, next).at(-1)).toMatchObject({ type: 'accept', assignmentId: 8 });
});
