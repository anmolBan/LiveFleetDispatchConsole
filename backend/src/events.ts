import type { PoolClient } from 'pg';

type NewEvent = {
  runId: number;
  type: string;
  orderId?: number;
  driverId?: number;
  payload?: object;
  occurredAt: Date;
};

/**
 * Records an event in the caller's transaction and returns its number.
 * This locks the counter until commit, so call it last to keep that lock short.
 */
export async function appendEvent(tx: PoolClient, event: NewEvent): Promise<number> {
  const { rows } = await tx.query<{ seq: number }>(
    `WITH next AS (UPDATE event_counter SET last_seq = last_seq + 1 RETURNING last_seq)
     INSERT INTO events (seq, run_id, type, order_id, driver_id, payload, occurred_at)
     SELECT last_seq, $1, $2, $3, $4, $5, $6 FROM next
     RETURNING seq`,
    [event.runId, event.type, event.orderId ?? null, event.driverId ?? null, event.payload ?? {}, event.occurredAt],
  );
  return rows[0]!.seq;
}
