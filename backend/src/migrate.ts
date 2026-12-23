import { readdir, readFile } from 'node:fs/promises';
import { transaction, type Pool } from './db.ts';

const folder = new URL('../migrations/', import.meta.url);

/** Runs every migration file that has not been applied yet, in name order. */
export async function migrate(pool: Pool): Promise<void> {
  await transaction(pool, async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(4711)'); // one migrator at a time
    await tx.query('CREATE TABLE IF NOT EXISTS migrations (name text PRIMARY KEY)');
    const { rows } = await tx.query<{ name: string }>('SELECT name FROM migrations');
    const applied = new Set(rows.map((row) => row.name));

    for (const name of (await readdir(folder)).filter((file) => file.endsWith('.sql')).sort()) {
      if (applied.has(name)) continue;
      await tx.query(await readFile(new URL(name, folder), 'utf8'));
      await tx.query('INSERT INTO migrations (name) VALUES ($1)', [name]);
    }
  });
}
