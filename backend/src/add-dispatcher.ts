// Usage: npm run dispatcher:add -- <username> <name>     (the password is read from stdin)
import { text } from 'node:stream/consumers';
import { z } from 'zod';
import { config } from './config.ts';
import { createPool } from './db.ts';
import { addDispatcher } from './dispatchers.ts';

const [username = '', name = ''] = process.argv.slice(2);
if (process.stdin.isTTY) console.log('Type the password, press Enter, then end input (Ctrl+D, or Ctrl+Z and Enter on Windows):');
const password = (await text(process.stdin)).replace(/\r?\n$/, '');

const pool = createPool(config.databaseUrl, 1);
try {
  const added = await addDispatcher(pool, { username, name, password });
  console.log(added ? `Added dispatcher ${username}` : `Username ${username} is already taken`);
  if (!added) process.exitCode = 1;
} catch (error) {
  console.error(error instanceof z.ZodError ? z.prettifyError(error) : error);
  process.exitCode = 1;
} finally {
  await pool.end();
}
