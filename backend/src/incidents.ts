import type { Incident, LonLat } from '@fleet/shared';
import type { PoolClient } from 'pg';
import { transaction, type Pool } from './db.ts';
import { AppError } from './errors.ts';
import { appendEvent } from './events.ts';
import type { IncidentFacts } from './incident-notes.ts';

/** An incident ends by itself after this time, or after its own delay if that is longer. */
const LASTS_S = 3600;

type NewIncident = IncidentFacts & {
  runId: number;
  driverId: number;
  actionId: string;
  source: 'voice' | 'text';
  transcript: string;
  at: Date;
};

/** The incident a repeated request already created, if any. */
export async function findIncident(pool: Pool, actionId: string): Promise<Incident | null> {
  const { rows } = await pool.query<{ view: Incident }>('SELECT view FROM incident_view WHERE action_id = $1', [actionId]);
  return rows[0]?.view ?? null;
}

export async function createIncident(pool: Pool, incident: NewIncident): Promise<Incident> {
  return transaction(pool, async (tx) => {
    const { runId, driverId, at } = incident;
    const { rows } = await tx.query<{ id: number }>(
      `INSERT INTO incidents (run_id, driver_id, source, transcript, type, position, place, on_spot, radius_m, delay_s, delay_estimated,
                              created_at, expires_at, action_id)
       VALUES ($1, $2, $3, $4, $5, ST_Point($6, $7, 4326)::geography, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING id`,
      [
        runId, driverId, incident.source, incident.transcript, incident.type, ...incident.position, incident.place, incident.onSpot,
        incident.radiusM, incident.delaySeconds, incident.delayEstimated, at,
        new Date(at.getTime() + Math.max(LASTS_S, incident.delaySeconds) * 1000), incident.actionId,
      ],
    );
    const { id } = rows[0]!;
    await appendEvent(tx, { runId, name: 'incident_reported', driverId, payload: { incidentId: id }, occurredAt: at });
    const view = await tx.query<{ view: Incident }>('SELECT view FROM incident_view WHERE id = $1', [id]);
    return view.rows[0]!.view;
  });
}

/** The dispatcher says the problem is over. */
export async function resolveIncident(pool: Pool, runId: number, id: number, now: Date, dispatcherId: number): Promise<void> {
  await transaction(pool, async (tx) => {
    const { rowCount } = await tx.query(
      `UPDATE incidents SET status = 'resolved' WHERE id = $1 AND run_id = $2 AND status = 'active'`,
      [id, runId],
    );
    if (!rowCount) throw new AppError(409, 'INCIDENT_CLOSED', 'This incident is already over');
    await appendEvent(tx, { runId, name: 'incident_resolved', payload: { incidentId: id, dispatcherId }, occurredAt: now });
  });
}

/**
 * Works out again which orders are delayed, and changes their ETAs. Called when an incident starts or ends, when an
 * ETA is calculated anew, and every few seconds, because drivers move past incidents. Returns whether any incident is active.
 *
 * An order is delayed if its driver reported the incident on the spot, or if the rest of its route passes close to it.
 * With several incidents the longest delay counts, because two reports about the same jam must not add up.
 */
export async function updateDelays(pool: Pool, runId: number, now: Date): Promise<boolean> {
  return transaction(pool, async (tx) => {
    const ended = await tx.query<{ id: number }>(
      `UPDATE incidents SET status = 'resolved' WHERE run_id = $1 AND status = 'active' AND expires_at <= $2 RETURNING id`,
      [runId, now],
    );

    const { rows: orders } = await tx.query<{ id: number; delay_s: number; before: Delay[]; after: Delay[] }>(
      `WITH moving AS (
         SELECT o.id, o.delay_s, a.driver_id, coalesce(o.picked_up_at, a.responded_at) AS eta_from,
                ST_LineSubstring(s.route::geometry, ST_LineLocatePoint(s.route::geometry, s.position::geometry), 1)::geography AS way
         FROM orders o
         JOIN assignments a ON a.order_id = o.id AND a.status = 'accepted'
         JOIN driver_state s ON s.driver_id = a.driver_id AND s.run_id = o.run_id
         WHERE o.run_id = $1 AND o.status IN ('assigned', 'picked_up')
       ), affected AS (
         SELECT m.id AS order_id, i.id AS incident_id,
                -- An ETA calculated after the report already contains the time lost until then
                CASE WHEN i.on_spot AND i.driver_id = m.driver_id
                     THEN least(i.delay_s, i.delay_s - extract(epoch FROM m.eta_from - i.created_at))::int
                     ELSE i.delay_s END AS delay_s
         FROM moving m JOIN incidents i ON i.run_id = $1 AND i.status = 'active'
          AND ((i.on_spot AND i.driver_id = m.driver_id) OR (i.radius_m > 0 AND ST_DWithin(m.way, i.position, i.radius_m)))
       )
       SELECT m.id, m.delay_s,
              (SELECT coalesce(json_agg(json_build_object('id', x.incident_id, 'delay', x.delay_s) ORDER BY x.incident_id), '[]')
               FROM incident_orders x WHERE x.order_id = m.id) AS before,
              (SELECT coalesce(json_agg(json_build_object('id', x.incident_id, 'delay', x.delay_s) ORDER BY x.incident_id), '[]')
               FROM affected x WHERE x.order_id = m.id AND x.delay_s > 0) AS after
       FROM moving m ORDER BY m.id`,
      [runId],
    );
    for (const { id, delay_s, before, after } of orders) {
      // A newly calculated ETA starts without a delay, even if the incidents are still the same
      if (delay_s === longest(after) && JSON.stringify(before) === JSON.stringify(after)) continue;
      await setDelays(tx, id, after);
      await appendEvent(tx, { runId, name: 'eta_changed', orderId: id, occurredAt: now });
    }
    for (const { id } of ended.rows) {
      await appendEvent(tx, { runId, name: 'incident_resolved', payload: { incidentId: id }, occurredAt: now });
    }
    const active = await tx.query(`SELECT 1 FROM incidents WHERE run_id = $1 AND status = 'active' LIMIT 1`, [runId]);
    return active.rowCount === 1;
  });
}

type Delay = { id: number; delay: number };
const longest = (delays: Delay[]) => Math.max(0, ...delays.map(({ delay }) => delay));

async function setDelays(tx: PoolClient, orderId: number, delays: Delay[]): Promise<void> {
  await tx.query('DELETE FROM incident_orders WHERE order_id = $1', [orderId]);
  await tx.query(
    `INSERT INTO incident_orders (incident_id, order_id, delay_s)
     SELECT id, $1, delay FROM jsonb_to_recordset($2) AS d(id int, delay int)`,
    [orderId, JSON.stringify(delays)],
  );
  await tx.query('UPDATE orders SET eta = eta + make_interval(secs => $2 - delay_s), delay_s = $2 WHERE id = $1', [
    orderId, longest(delays),
  ]);
}

export async function driverPosition(pool: Pool, runId: number, driverId: number): Promise<LonLat> {
  const { rows } = await pool.query<{ position: LonLat }>(
    `SELECT json_build_array(ST_X(position::geometry), ST_Y(position::geometry)) AS position FROM driver_state WHERE run_id = $1 AND driver_id = $2`,
    [runId, driverId],
  );
  if (!rows[0]) throw new AppError(404, 'DRIVER_NOT_FOUND', 'This driver is not on this shift');
  return rows[0].position;
}
