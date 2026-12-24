import { writeFile } from 'node:fs/promises';
import { config } from './config.ts';
import { createPool } from './db.ts';

// Writes the AI's driver suggestions to the seed folder. A fresh database starts with them, so the comparison can be
// repeated without an AI key. What people said or asked is left out, because it must not end up in the repository.
const pool = createPool(config.databaseUrl, 1);
const { rows } = await pool.query(
  `SELECT request_hash, purpose, provider, model, response, latency_ms FROM ai_calls WHERE purpose = 'suggest_drivers' ORDER BY request_hash`,
);
await writeFile(new URL('../seed/ai-answers.json', import.meta.url), `[\n${rows.map((row) => JSON.stringify(row)).join(',\n')}\n]\n`);
await pool.end();
console.log(`Saved ${rows.length} AI answers`);
