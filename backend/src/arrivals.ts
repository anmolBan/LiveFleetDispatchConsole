import { transaction, type Pool } from './db.ts';
import { appendEvent } from './events.ts';
import type { Estimate } from './trip.ts';

/** Smaller changes are left out: the dispatcher sees minutes, and every change is an event for every open page. */
const WORTH_SHOWING_MS = 30_000;

type Delay = { id: number; delay: number };
type Row = { id: number; delay_s: number; known: Date; expected: Date; before: Delay[]; after: Delay[] };

/**
 * Brings the arrival time of every order on the way up to date: from how far its driver has come, and from the incidents
 * that delay it. Called every few seconds, and when an incident starts or ends. Returns whether any incident is active.
 *
 * An order is delayed if its driver reported the incident on the spot, or if the rest of its route passes close to it.
 * With several incidents the longest delay counts, because two reports about the same jam must not add up.
 */
export async function updateArrivals(pool: Pool, runId: number, now: Date, estimates: Estimate[]): Promise<boolean> {
  return transaction(pool, async (tx) => {
    const ended = await tx.query<{ id: number }>(
      `UPDATE incidents SET status = 'resolved' WHERE run_id = $1 AND status = 'active' AND expires_at <= $2 RETURNING id`,
      [runId, now],
    );

    const { rows: orders } = await tx.query<Row>(
      `WITH moving AS (
         SELECT o.id, o.delay_s, a.driver_id, o.eta - make_interval(secs => o.delay_s) AS known,
                to_timestamp(e.at_ms / 1000) AS estimate, e.arrived,
                ST_LineSubstring(s.route::geometry, ST_LineLocatePoint(s.route::geometry, s.position::geometry), 1)::geography AS way
         FROM orders o
         JOIN assignments a ON a.order_id = o.id AND a.status = 'accepted'
         JOIN driver_state s ON s.driver_id = a.driver_id AND s.run_id = o.run_id
         LEFT JOIN unnest($3::int[], $4::float8[], $5::bool[]) AS e(order_id, at_ms, arrived) ON e.order_id = o.id
         WHERE o.run_id = $1 AND o.status IN ('assigned', 'picked_up')
       ), affected AS (
         SELECT m.id AS order_id, i.id AS incident_id,
                -- The arrival time already contains the time that the driver on the spot has lost until now
                CASE WHEN i.on_spot AND i.driver_id = m.driver_id
                     THEN least(i.delay_s, i.delay_s - extract(epoch FROM $2 - i.created_at))::int
                     ELSE i.delay_s END AS delay_s
         FROM moving m JOIN incidents i ON i.run_id = $1 AND i.status = 'active'
          AND ((i.on_spot AND i.driver_id = m.driver_id) OR (i.radius_m > 0 AND ST_DWithin(m.way, i.position, i.radius_m)))
       )
       SELECT m.id, m.delay_s, m.known,
              -- While the driver stands at a stop, the time planned for it still holds until it is used up
              coalesce(CASE WHEN m.arrived THEN greatest(m.known, m.estimate) ELSE m.estimate END, m.known) AS expected,
              (SELECT coalesce(json_agg(json_build_object('id', x.incident_id, 'delay', x.delay_s) ORDER BY x.incident_id), '[]')
               FROM incident_orders x WHERE x.order_id = m.id) AS before,
              (SELECT coalesce(json_agg(json_build_object('id', x.incident_id, 'delay', x.delay_s) ORDER BY x.incident_id), '[]')
               FROM affected x WHERE x.order_id = m.id AND x.delay_s > 0) AS after
       FROM moving m ORDER BY m.id`,
      [runId, now, estimates.map((e) => e.orderId), estimates.map((e) => e.at), estimates.map((e) => e.arrived)],
    );

    const changed: number[] = [];
    for (const { id, delay_s, known, expected, before, after } of orders) {
      const delay = Math.max(0, ...after.map((incident) => incident.delay));
      const moved = Math.abs(expected.getTime() - known.getTime()) >= WORTH_SHOWING_MS;
      const sameIncidents = before.map((incident) => incident.id).join() === after.map((incident) => incident.id).join();
      if (!moved && sameIncidents && Math.abs(delay - delay_s) * 1000 < WORTH_SHOWING_MS) continue;

      const updated = await tx.query(`UPDATE orders SET eta = $2, delay_s = $3 WHERE id = $1 AND status IN ('assigned', 'picked_up')`, [
        id, new Date((moved ? expected : known).getTime() + delay * 1000), delay,
      ]);
      if (!updated.rowCount) continue; // cancelled a moment ago
      await tx.query('DELETE FROM incident_orders WHERE order_id = $1', [id]);
      await tx.query(
        `INSERT INTO incident_orders (incident_id, order_id, delay_s)
         SELECT id, $1, delay FROM jsonb_to_recordset($2) AS d(id int, delay int)`,
        [id, JSON.stringify(after)],
      );
      changed.push(id);
    }

    // Last, because the first event locks the counter, and someone who cancels one of these orders needs it as well
    for (const orderId of changed) await appendEvent(tx, { runId, name: 'eta_changed', orderId, occurredAt: now });
    for (const { id } of ended.rows) {
      await appendEvent(tx, { runId, name: 'incident_resolved', payload: { incidentId: id }, occurredAt: now });
    }
    const active = await tx.query(`SELECT 1 FROM incidents WHERE run_id = $1 AND status = 'active' LIMIT 1`, [runId]);
    return active.rowCount === 1;
  });
}
