import { readFile } from 'node:fs/promises';
import { transaction, type Pool } from './db.ts';
import { addDispatcher } from './dispatchers.ts';

async function readSeed<T>(name: string): Promise<T> {
  return JSON.parse(await readFile(new URL(`../seed/${name}`, import.meta.url), 'utf8')) as T;
}

/** Adds the zones and demo dispatchers to an empty database. Drivers and orders come from the simulator. */
export async function seed(pool: Pool): Promise<void> {
  await transaction(pool, async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(4712)');
    if ((await tx.query('SELECT 1 FROM zones LIMIT 1')).rowCount) return;

    for (const dispatcher of await readSeed<{ username: string; name: string; password: string }[]>('dispatchers.json')) {
      await addDispatcher(tx, dispatcher);
    }
    for (const zone of await readSeed<{ name: string; west: number; south: number; east: number; north: number }[]>('zones.json')) {
      await tx.query(
        'INSERT INTO zones (name, area) VALUES ($1, ST_MakeEnvelope($2, $3, $4, $5, 4326)::geography)',
        [zone.name, zone.west, zone.south, zone.east, zone.north],
      );
    }
  });
}
