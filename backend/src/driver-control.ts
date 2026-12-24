import type { Control, DriverListItem, Job, LonLat, OrderView, Work } from '@fleet/shared';
import { SECONDS_TO_ACCEPT } from './assign.ts';
import { transaction, type Pool } from './db.ts';
import { route, saveRoute } from './driver-actions.ts';
import { AppError } from './errors.ts';

export type Handover = { epoch: number; position: LonLat; odometerM: number; work: Work | null; job: Job | null };

/** Gives a driver to a person or back to the simulator, with everything needed to carry on. */
export async function changeControl(
  pool: Pool,
  osrmUrl: string,
  runId: number,
  driverId: number,
  controller: 'human' | 'simulator',
): Promise<Handover> {
  const { rows } = await pool.query<{ position: LonLat; odometer_m: number }>(
    `SELECT json_build_array(ST_X(position::geometry), ST_Y(position::geometry)) AS position, odometer_m
     FROM driver_state WHERE run_id = $1 AND driver_id = $2`,
    [runId, driverId],
  );
  const state = rows[0];
  if (!state) throw new AppError(404, 'DRIVER_NOT_FOUND', 'This driver is not on this shift');
  const accepted = await readWork(pool, runId, driverId);
  const job = accepted && !accepted.offer ? await planJob(osrmUrl, state.position, accepted.order) : null;

  const epoch = await transaction(pool, async (tx) => {
    if (controller === 'human') {
      // An offer made to the simulated driver may have only a moment left. Opening the app again adds no time.
      await tx.query(
        `UPDATE assignments a SET expires_at = r.sim_now + make_interval(secs => $3 * r.speed)
         FROM runs r JOIN driver_state s ON s.run_id = r.id
         WHERE r.id = $1 AND s.driver_id = $2 AND s.controlled_by = 'simulator'
           AND a.run_id = r.id AND a.driver_id = s.driver_id AND a.status = 'offered'`,
        [runId, driverId, SECONDS_TO_ACCEPT],
      );
    }
    const updated = await tx.query<{ control_epoch: number }>(
      `UPDATE driver_state SET controlled_by = $2, control_epoch = control_epoch + 1, route = NULL
       WHERE driver_id = $1 AND run_id = $3 RETURNING control_epoch`,
      [driverId, controller, runId],
    );
    if (!updated.rows[0]) throw new AppError(404, 'DRIVER_NOT_FOUND', 'This driver is not on this shift');
    if (job) await saveRoute(tx, runId, driverId, job.legs);
    return updated.rows[0].control_epoch;
  });
  return { epoch, position: state.position, odometerM: state.odometer_m, work: await readWork(pool, runId, driverId), job };
}

/** Whether nobody took over this driver since the given takeover. */
export async function stillInControl(pool: Pool, driverId: number, control: Control): Promise<boolean> {
  const { rowCount } = await pool.query(
    `SELECT 1 FROM driver_state WHERE driver_id = $1 AND run_id = $2 AND control_epoch = $3 AND controlled_by = 'human'`,
    [driverId, control.runId, control.epoch],
  );
  return rowCount === 1;
}

/** The order this driver is asked to take, or is working on. */
export async function readWork(pool: Pool, runId: number, driverId: number): Promise<Work | null> {
  const { rows } = await pool.query<{ id: number; status: string; expires_at: Date; view: OrderView }>(
    `SELECT a.id, a.status, a.expires_at, v.view
     FROM assignments a JOIN order_view v ON v.id = a.order_id
     WHERE a.run_id = $1 AND a.driver_id = $2 AND a.status IN ('offered', 'accepted')`,
    [runId, driverId],
  );
  const row = rows[0];
  if (!row) return null;
  return { order: row.view, offer: row.status === 'offered' ? { assignmentId: row.id, expiresAt: row.expires_at.getTime() } : null };
}

/** The drivers of the running shift, for choosing which one to be. */
export async function listDrivers(pool: Pool): Promise<DriverListItem[]> {
  const { rows } = await pool.query<DriverListItem>(
    `SELECT d.id, d.name, d.vehicle, s.controlled_by = 'human' AS "drivenByPerson",
            EXISTS (SELECT 1 FROM assignments a
                    WHERE a.run_id = r.id AND a.driver_id = d.id AND a.status IN ('offered', 'accepted')) AS busy
     FROM driver_state s JOIN drivers d ON d.id = s.driver_id JOIN current_run r ON r.id = s.run_id AND r.status = 'active'
     ORDER BY d.id`,
  );
  return rows;
}

async function planJob(osrmUrl: string, position: LonLat, order: OrderView): Promise<Job> {
  const nextStop = order.status === 'picked_up' ? 'dropoff' : 'pickup';
  const stops = nextStop === 'pickup' ? [position, order.pickup, order.dropoff] : [position, order.dropoff];
  return { orderId: order.id, nextStop, legs: await route(osrmUrl, stops) };
}
