import { findRoute, legSeconds, type DriverAction, type Job, type Leg, type LonLat } from '@fleet/shared';
import type { PoolClient } from 'pg';
import { transaction, type Pool } from './db.ts';
import { AppError } from './errors.ts';
import { appendEvent } from './events.ts';

export const PICKUP_STOP_S = 60; // expected time spent collecting the parcel

type Current = { order_id: number; run_id: number; sim_now: Date; pickup: LonLat; dropoff: LonLat };

/**
 * Applies something a driver did and returns where to drive next, if anywhere.
 * Repeating an action that already succeeded changes nothing.
 */
export async function applyDriverAction(pool: Pool, osrmUrl: string, action: DriverAction): Promise<Job | null> {
  const current = await findCurrentOrder(pool, action);
  const at = new Date(action.at);
  const event = { runId: current.run_id, orderId: current.order_id, driverId: action.driverId, actionId: action.actionId, occurredAt: at };

  switch (action.type) {
    case 'accept': {
      // Routed before the transaction, so a slow routing service never holds locks
      const legs = await route(osrmUrl, [action.position, current.pickup, current.dropoff]);
      const seconds = legs.reduce((sum, leg) => sum + legSeconds(leg), PICKUP_STOP_S);
      await once(pool, action, current.order_id, async (tx) => {
        const accepted = await tx.query(
          `UPDATE assignments SET status = 'accepted', responded_at = $3
           WHERE id = $1 AND driver_id = $2 AND status = 'offered' AND expires_at > $4`,
          [action.assignmentId, action.driverId, at, current.sim_now],
        );
        if (!accepted.rowCount) throw new AppError(409, 'OFFER_CLOSED', 'This offer has expired or was withdrawn');
        await tx.query('UPDATE orders SET eta = $2, delay_s = 0 WHERE id = $1', [current.order_id, new Date(action.at + seconds * 1000)]);
        await saveRoute(tx, current.run_id, action.driverId, legs);
        await appendEvent(tx, { ...event, name: 'offer_accepted' });
      });
      return { orderId: current.order_id, nextStop: 'pickup', legs };
    }

    case 'reject':
      await once(pool, action, current.order_id, async (tx) => {
        const rejected = await tx.query(
          `UPDATE assignments SET status = 'rejected', responded_at = $3, closed_at = $3
           WHERE id = $1 AND driver_id = $2 AND status = 'offered'`,
          [action.assignmentId, action.driverId, at],
        );
        if (!rejected.rowCount) throw new AppError(409, 'OFFER_CLOSED', 'This offer has expired or was withdrawn');
        await tx.query(`UPDATE orders SET status = 'created' WHERE id = $1`, [current.order_id]);
        await appendEvent(tx, { ...event, name: 'offer_rejected' });
      });
      return null;

    case 'picked_up': {
      const legs = await route(osrmUrl, [action.position, current.dropoff]);
      await once(pool, action, current.order_id, async (tx) => {
        const updated = await tx.query(
          `UPDATE orders SET status = 'picked_up', picked_up_at = $2, eta = $3, delay_s = 0 WHERE id = $1 AND status = 'assigned'`,
          [current.order_id, at, new Date(action.at + legSeconds(legs[0]!) * 1000)],
        );
        if (!updated.rowCount) throw new AppError(409, 'WRONG_STATUS', 'This order cannot be picked up now');
        await saveRoute(tx, current.run_id, action.driverId, legs);
        await appendEvent(tx, { ...event, name: 'order_picked_up' });
      });
      return { orderId: current.order_id, nextStop: 'dropoff', legs };
    }

    case 'give_back':
      await once(pool, action, current.order_id, async (tx) => {
        const returned = await tx.query(`UPDATE orders SET status = 'created', eta = NULL, delay_s = 0 WHERE id = $1 AND status = 'assigned'`, [
          current.order_id,
        ]);
        if (!returned.rowCount) throw new AppError(409, 'WRONG_STATUS', 'This order cannot be given back now');
        await endAssignment(tx, current.order_id, at);
        await appendEvent(tx, { ...event, name: 'order_given_back' });
      });
      return null;

    case 'delivered':
      await once(pool, action, current.order_id, async (tx) => {
        const updated = await tx.query(
          `UPDATE orders SET status = 'delivered', delivered_at = $2 WHERE id = $1 AND status = 'picked_up'`,
          [current.order_id, at],
        );
        if (!updated.rowCount) throw new AppError(409, 'WRONG_STATUS', 'This order cannot be delivered now');
        await tx.query(
          `UPDATE assignments SET status = 'completed', closed_at = $2 WHERE order_id = $1 AND status = 'accepted'`,
          [current.order_id, at],
        );
        await tx.query('UPDATE driver_state SET route = NULL WHERE driver_id = $1', [action.driverId]);
        await appendEvent(tx, { ...event, name: 'order_delivered' });
      });
      return null;
  }
}

/** The order this action is about. Refuses drivers acting on someone else's order. */
async function findCurrentOrder(pool: Pool, action: DriverAction): Promise<Current> {
  const byOffer = 'assignmentId' in action;
  const { rows } = await pool.query<Current>(
    `SELECT o.id AS order_id, r.id AS run_id, r.sim_now,
            json_build_array(ST_X(o.pickup::geometry), ST_Y(o.pickup::geometry)) AS pickup,
            json_build_array(ST_X(o.dropoff::geometry), ST_Y(o.dropoff::geometry)) AS dropoff
     FROM assignments a JOIN orders o ON o.id = a.order_id JOIN runs r ON r.id = o.run_id AND r.status = 'active'
     WHERE a.driver_id = $1 AND ${byOffer ? 'a.id = $2' : 'o.id = $2 AND a.status = ANY($3)'}
     ORDER BY a.id DESC LIMIT 1`,
    byOffer
      ? [action.driverId, action.assignmentId]
      : [action.driverId, action.orderId, action.type === 'give_back' ? ['accepted', 'cancelled'] : ['accepted', 'completed']],
  );
  if (!rows[0]) throw new AppError(404, 'NOT_YOUR_ORDER', 'This order is not assigned to this driver');
  return rows[0];
}

/** Runs the work unless the same action was already recorded. */
async function once(pool: Pool, action: DriverAction, orderId: number, work: (tx: PoolClient) => Promise<void>): Promise<void> {
  await transaction(pool, async (tx) => {
    // Everything that changes an order locks the order first. Otherwise a dispatcher who cancels it at the same moment
    // could hold one lock and wait for the other, and so could we.
    await tx.query('SELECT 1 FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    const done = await tx.query('SELECT 1 FROM events WHERE action_id = $1', [action.actionId]);
    if (!done.rowCount) await work(tx);
  });
}

/** Frees the driver of an order that was offered or accepted. Returns the driver, if there was one. */
export async function endAssignment(tx: PoolClient, orderId: number, at: Date): Promise<number | null> {
  const { rows } = await tx.query<{ driver_id: number }>(
    `UPDATE assignments SET status = 'cancelled', closed_at = $2 WHERE order_id = $1 AND status IN ('offered', 'accepted') RETURNING driver_id`,
    [orderId, at],
  );
  const driverId = rows[0]?.driver_id ?? null;
  if (driverId !== null) await tx.query('UPDATE driver_state SET route = NULL WHERE driver_id = $1', [driverId]);
  await tx.query('DELETE FROM incident_orders WHERE order_id = $1', [orderId]);
  return driverId;
}

export async function route(osrmUrl: string, stops: LonLat[]): Promise<Leg[]> {
  try {
    return await findRoute(osrmUrl, stops);
  } catch (error) {
    console.error('Routing failed:', error);
    throw new AppError(503, 'NO_ROUTE', 'The routing service is not available');
  }
}

export async function saveRoute(tx: PoolClient, runId: number, driverId: number, legs: Pick<Leg, 'points'>[]): Promise<void> {
  await tx.query('UPDATE driver_state SET route = ST_GeomFromGeoJSON($3)::geography WHERE run_id = $1 AND driver_id = $2', [
    runId,
    driverId,
    JSON.stringify({ type: 'LineString', coordinates: legs.flatMap((leg) => leg.points) }),
  ]);
}
