import { readFile } from 'node:fs/promises';
import { transaction, type Pool } from './db.ts';
import { addDispatcher } from './dispatchers.ts';

const DRIVERS = 50;
const ORDERS = 12;
const NAMES = ['Aarav', 'Diya', 'Kabir', 'Meera', 'Rohan', 'Isha', 'Vikram', 'Neha', 'Arjun', 'Priya'];
const SURNAMES = ['Rao', 'Shetty', 'Gowda', 'Iyer', 'Khan'];
const VEHICLES = ['bike', 'scooter', 'van'];
const PLACES = [
  { name: 'MG Road', lon: 77.6063, lat: 12.9756 },
  { name: 'Indiranagar', lon: 77.6408, lat: 12.9784 },
  { name: 'Koramangala', lon: 77.6245, lat: 12.9352 },
  { name: 'Malleshwaram', lon: 77.5713, lat: 13.0031 },
  { name: 'Jayanagar', lon: 77.5838, lat: 12.9299 },
  { name: 'Rajajinagar', lon: 77.5547, lat: 12.9882 },
  { name: 'Hebbal', lon: 77.597, lat: 13.0354 },
  { name: 'Majestic', lon: 77.5713, lat: 12.9767 },
];

async function readSeed<T>(name: string): Promise<T> {
  return JSON.parse(await readFile(new URL(`../seed/${name}`, import.meta.url), 'utf8')) as T;
}

/** Fills an empty database with demo data. Does nothing if a run already exists. */
export async function seed(pool: Pool): Promise<void> {
  await transaction(pool, async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(4712)');
    if ((await tx.query('SELECT 1 FROM runs LIMIT 1')).rowCount) return;

    for (const dispatcher of await readSeed<{ username: string; name: string; password: string }[]>('dispatchers.json')) {
      await addDispatcher(tx, dispatcher);
    }

    for (const zone of await readSeed<{ name: string; west: number; south: number; east: number; north: number }[]>('zones.json')) {
      await tx.query(
        'INSERT INTO zones (name, area) VALUES ($1, ST_MakeEnvelope($2, $3, $4, $5, 4326)::geography)',
        [zone.name, zone.west, zone.south, zone.east, zone.north],
      );
    }

    const run = await tx.query<{ id: number }>(
      `INSERT INTO runs (scenario, policy, seed, sim_now) VALUES ('demo', 'manual', 1, now()) RETURNING id`,
    );
    const runId = run.rows[0]!.id;

    for (let id = 1; id <= DRIVERS; id++) {
      const place = PLACES[id % PLACES.length]!;
      const name = `${NAMES[(id - 1) % NAMES.length]} ${SURNAMES[Math.floor((id - 1) / NAMES.length)]}`;
      await tx.query('INSERT INTO drivers (id, name, vehicle) VALUES ($1, $2, $3)', [id, name, VEHICLES[id % VEHICLES.length]]);
      await tx.query(
        `INSERT INTO driver_state (driver_id, run_id, position, recorded_at)
         SELECT $1, id, ST_Point($2, $3, 4326)::geography, sim_now FROM runs WHERE id = $4`,
        [id, place.lon + ((id % 7) - 3) * 0.002, place.lat + ((id % 5) - 2) * 0.002, runId],
      );
    }

    for (let n = 1; n <= ORDERS; n++) {
      const pickup = PLACES[n % PLACES.length]!;
      const dropoff = PLACES[(n * 3 + 1) % PLACES.length]!;
      await tx.query(
        `INSERT INTO orders (run_id, code, pickup, pickup_name, dropoff, dropoff_name, zone_id, deadline, created_at)
         SELECT r.id, $2, ST_Point($3, $4, 4326)::geography, $5, d.point, $8,
                (SELECT z.id FROM zones z WHERE ST_Covers(z.area, d.point) ORDER BY z.id LIMIT 1),
                r.sim_now + make_interval(mins => $9), r.sim_now
         FROM runs r, (SELECT ST_Point($6, $7, 4326)::geography AS point) d
         WHERE r.id = $1`,
        [runId, `ORD-${String(n).padStart(3, '0')}`, pickup.lon, pickup.lat, pickup.name,
          dropoff.lon, dropoff.lat, dropoff.name, 30 + n * 5],
      );
    }
  });
}
