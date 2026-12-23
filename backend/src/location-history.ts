import type { Fix } from '@fleet/shared';
import type { Pool } from './db.ts';

/** Keeps every reading in the history, but only the newest believable one moves the driver. */
export async function saveFixes(pool: Pool, runId: number, fixes: (Fix & { isValid: boolean })[]): Promise<void> {
  await pool.query(
    `WITH fix AS (
       SELECT f.*, ST_Point(f.lon, f.lat, 4326)::geography AS position, to_timestamp(f.at_ms / 1000) AS recorded_at
       FROM unnest($2::int[], $3::float8[], $4::float8[], $5::float8[], $6::real[], $7::real[], $8::real[], $9::float8[], $10::bool[])
            AS f(driver_id, at_ms, lon, lat, accuracy_m, heading, speed_mps, odometer_m, is_valid)
     ), history AS (
       INSERT INTO location_history (run_id, driver_id, recorded_at, position, accuracy_m, odometer_m, is_valid)
       SELECT $1, driver_id, recorded_at, position, accuracy_m, odometer_m, is_valid FROM fix
       ON CONFLICT DO NOTHING
     ), newest AS (
       SELECT DISTINCT ON (driver_id) * FROM fix WHERE is_valid ORDER BY driver_id, recorded_at DESC
     )
     UPDATE driver_state s
     SET position = newest.position, heading = newest.heading, speed_mps = newest.speed_mps, odometer_m = newest.odometer_m,
         recorded_at = newest.recorded_at, received_at = now()
     FROM newest
     WHERE s.driver_id = newest.driver_id AND s.run_id = $1 AND newest.recorded_at > s.recorded_at`,
    [
      runId,
      fixes.map((f) => f.driverId),
      fixes.map((f) => f.at),
      fixes.map((f) => f.position[0]),
      fixes.map((f) => f.position[1]),
      fixes.map((f) => f.accuracyM),
      fixes.map((f) => f.heading),
      fixes.map((f) => f.speedMps),
      fixes.map((f) => f.odometerM),
      fixes.map((f) => f.isValid),
    ],
  );
}
