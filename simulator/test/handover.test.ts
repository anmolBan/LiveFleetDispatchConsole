import { expect, test } from 'vitest';
import { config } from '../../backend/src/config.ts';
import { SIMULATOR_KEY, startServer } from '../../backend/test/helpers.ts';
import { DriverSession, type DriverView } from '../../web/lib/driver-session.ts';
import { runScenario } from '../src/run.ts';
import { loadScenario } from '../src/scenario.ts';

test('a shift goes on when a person drives for a while and stops', { timeout: 120_000 }, async () => {
  const server = await startServer('handover');
  let app: DriverSession | undefined;
  try {
    const scenario = await loadScenario('quick-check');
    scenario.gps.badReadingChance = 0; // so that a bad reading can only be a jump
    scenario.behaviour.rejectChance = 0;
    const shift = runScenario(scenario, {
      backendUrl: server.simulatorUrl, osrmUrl: config.osrmUrl, key: SIMULATOR_KEY, unlimited: true,
    });
    const isDriving = `SELECT a.driver_id FROM assignments a JOIN runs r ON r.id = a.run_id
                       WHERE a.status = 'accepted' AND r.sim_now > a.responded_at + interval '30 seconds'`;
    const busy = () => server.pool.query<{ driver_id: number }>(isDriving);
    await expect.poll(async () => (await busy()).rowCount, { timeout: 20_000, interval: 20 }).toBeGreaterThan(0);
    const id = (await busy()).rows[0]!.driver_id;

    // Take over in the middle of an order, drive for two minutes, and hand back
    let view = {} as DriverView;
    const address = `${server.simulatorUrl.replace('/simulator', '')}/api/driver-app/drivers/${id}/live`;
    app = new DriverSession(address, id, (latest) => (view = latest));
    await expect.poll(() => view.connection, { interval: 5 }).toBe('online');
    const { now, work } = view;
    expect(work?.offer).toBe(null);
    await expect.poll(() => view.now, { timeout: 10_000, interval: 5 }).toBeGreaterThan(now + 120_000);
    app.release();
    await expect.poll(() => view.connection).toBe('released');

    const summary = await shift;
    expect(summary.delivered).toBeGreaterThan(5);
    const order = await server.pool.query<{ status: string }>('SELECT status FROM orders WHERE id = $1', [work!.order.id]);
    expect(order.rows[0]!.status).toBe('delivered');
    // The driver never jumps when changing hands
    const jumps = await server.pool.query(
      'SELECT recorded_at FROM location_history WHERE driver_id = $1 AND recorded_at > $2 AND NOT is_valid', [id, new Date(now)],
    );
    expect(jumps.rows).toEqual([]);
  } finally {
    app?.stop();
    await server.close();
  }
});
