import type { Incident, LonLat } from '@fleet/shared';
import { transaction, type Pool } from './db.ts';
import { AppError } from './errors.ts';
import { appendEvent } from './events.ts';
import type { IncidentFacts } from './incident-notes.ts';

/** An incident ends by itself after this time, or after its own delay if that is longer. */
const LASTS_S = 3600;

export type NewIncident = IncidentFacts & {
  runId: number;
  driverId: number;
  actionId: string;
  source: 'voice' | 'text';
  transcript: string;
  /** On the simulated clock. */
  at: number;
};

/** The incident a repeated request already created, if any. */
export async function findIncident(pool: Pool, actionId: string): Promise<Incident | null> {
  const { rows } = await pool.query<{ view: Incident }>('SELECT view FROM incident_view WHERE action_id = $1', [actionId]);
  return rows[0]?.view ?? null;
}

export async function createIncident(pool: Pool, incident: NewIncident): Promise<Incident> {
  return transaction(pool, async (tx) => {
    const { runId, driverId } = incident;
    const at = new Date(incident.at);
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

export async function driverPosition(pool: Pool, runId: number, driverId: number): Promise<LonLat> {
  const { rows } = await pool.query<{ position: LonLat }>(
    `SELECT json_build_array(ST_X(position::geometry), ST_Y(position::geometry)) AS position FROM driver_state WHERE run_id = $1 AND driver_id = $2`,
    [runId, driverId],
  );
  if (!rows[0]) throw new AppError(404, 'DRIVER_NOT_FOUND', 'This driver is not on this shift');
  return rows[0].position;
}
