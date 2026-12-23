import { distanceM, placeName, type NewOrder, type OrderRequest } from '@fleet/shared';
import type { PoolClient } from 'pg';
import { transaction, type Pool } from './db.ts';
import { AppError } from './errors.ts';
import { appendEvent } from './events.ts';

const MIN_DISTANCE_M = 100;

export async function insertOrder(tx: PoolClient, runId: number, order: NewOrder, now: Date, createdBy?: number): Promise<number> {
  const { rows } = await tx.query<{ id: number }>(
    `INSERT INTO orders (run_id, code, pickup, pickup_name, dropoff, dropoff_name, zone_id, deadline, created_at, created_by)
     SELECT $1, $2, ST_Point($3, $4, 4326)::geography, $5, d.point, $8,
            (SELECT z.id FROM zones z WHERE ST_Covers(z.area, d.point) ORDER BY z.id LIMIT 1), $9, $10, $11
     FROM (SELECT ST_Point($6, $7, 4326)::geography AS point) d
     RETURNING id`,
    [
      runId, order.code, ...order.pickup, order.pickupName, ...order.dropoff, order.dropoffName, new Date(order.deadline), now,
      createdBy ?? null,
    ],
  );
  const id = rows[0]!.id;
  await appendEvent(tx, { runId, name: 'order_created', orderId: id, occurredAt: now, payload: createdBy ? { dispatcherId: createdBy } : {} });
  return id;
}

/** Creates an order for a dispatcher in the running shift. */
export async function createOrder(pool: Pool, request: OrderRequest, dispatcherId: number): Promise<{ id: number; code: string }> {
  const { pickup, dropoff, minutes } = request;
  if (distanceM(pickup, dropoff) < MIN_DISTANCE_M) {
    throw new AppError(400, 'SAME_PLACE', 'The pickup and drop-off are the same place');
  }
  return transaction(pool, async (tx) => {
    // Locking the shift makes simultaneous requests take turns, so each order gets its own code
    const { rows } = await tx.query<{ id: number; sim_now: Date }>(
      `SELECT id, sim_now FROM runs WHERE status = 'active' FOR NO KEY UPDATE`,
    );
    const run = rows[0];
    if (!run) throw new AppError(409, 'NO_SHIFT', 'No shift is running');

    const inside = await tx.query<{ both: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM zones WHERE ST_Covers(area, ST_Point($1, $2, 4326)::geography))
          AND EXISTS (SELECT 1 FROM zones WHERE ST_Covers(area, ST_Point($3, $4, 4326)::geography)) AS both`,
      [...pickup, ...dropoff],
    );
    if (!inside.rows[0]!.both) throw new AppError(400, 'OUTSIDE_ZONES', 'The pickup and drop-off must be inside a zone');

    const existing = await tx.query<{ count: number }>(
      'SELECT count(*) FROM orders WHERE run_id = $1 AND created_by IS NOT NULL',
      [run.id],
    );
    const code = `MAN-${String(existing.rows[0]!.count + 1).padStart(3, '0')}`;
    const order: NewOrder = {
      code, pickup, pickupName: placeName(pickup), dropoff, dropoffName: placeName(dropoff),
      deadline: run.sim_now.getTime() + minutes * 60_000,
    };
    return { id: await insertOrder(tx, run.id, order, run.sim_now, dispatcherId), code };
  });
}
