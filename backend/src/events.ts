import type { LiveEvent } from '@fleet/shared';
import type { PoolClient } from 'pg';
import type { Queryable } from './db.ts';

export type EventName =
  | 'run_started'
  | 'run_finished'
  | 'order_created'
  | 'order_assigned'
  | 'offer_accepted'
  | 'offer_rejected'
  | 'offer_expired'
  | 'order_picked_up'
  | 'order_delivered'
  | 'order_given_back'
  | 'order_cancelled'
  | 'eta_changed'
  | 'incident_reported'
  | 'incident_resolved';

type NewEvent = {
  runId: number;
  name: EventName;
  orderId?: number;
  driverId?: number;
  payload?: object;
  actionId?: string;
  occurredAt: Date;
};

/**
 * Records an event in the caller's transaction.
 * This locks the counter until commit, so call it last to keep that lock short.
 */
export async function appendEvent(tx: PoolClient, event: NewEvent): Promise<void> {
  await tx.query(
    `WITH next AS (UPDATE event_counter SET last_seq = last_seq + 1 RETURNING last_seq)
     INSERT INTO events (seq, run_id, type, order_id, driver_id, payload, action_id, occurred_at)
     SELECT last_seq, $1, $2, $3, $4, $5, $6, $7 FROM next`,
    [event.runId, event.name, event.orderId ?? null, event.driverId ?? null, event.payload ?? {}, event.actionId ?? null, event.occurredAt],
  );
}

export async function lastEventNumber(db: Queryable): Promise<number> {
  const { rows } = await db.query<{ last_seq: number }>('SELECT last_seq FROM event_counter');
  return rows[0]!.last_seq;
}

/** Events after a number, in order. Each carries its order or incident as it is now, not as it was then. */
export async function eventsAfter(db: Queryable, seq: number): Promise<LiveEvent[]> {
  const { rows } = await db.query<LiveEvent>(
    `SELECT 'event' AS type, e.seq, e.run_id AS "runId", e.type AS name, e.occurred_at AS "occurredAt",
            e.driver_id AS "driverId", v.view AS "order", i.view AS incident
     FROM events e LEFT JOIN order_view v ON v.id = e.order_id
     LEFT JOIN incident_view i ON i.id = (e.payload->>'incidentId')::int
     WHERE e.seq > $1 ORDER BY e.seq`,
    [seq],
  );
  return rows;
}
