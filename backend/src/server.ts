import { buildApp } from './app.ts';
import { config } from './config.ts';
import { createPool } from './db.ts';
import { migrate } from './migrate.ts';
import { seed } from './seed.ts';

const pool = createPool(config.databaseUrl);
await migrate(pool);
await seed(pool);

const app = await buildApp({ pool, ...config, logger: true });
await app.listen({ host: '0.0.0.0', port: config.port });
console.log(`Backend is ready on port ${config.port}`);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    await app.close();
    await pool.end();
  });
}
