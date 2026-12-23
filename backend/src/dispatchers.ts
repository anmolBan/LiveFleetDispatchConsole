import { z } from 'zod';
import type { Queryable } from './db.ts';
import { hashPassword } from './password.ts';

export const newDispatcher = z.object({
  username: z.string().trim().toLowerCase().regex(/^[a-z0-9._-]{3,30}$/, 'Use 3-30 letters, numbers, dots, dashes or underscores'),
  name: z.string().trim().min(1).max(60),
  password: z.string().min(10, 'Use at least 10 characters').max(200),
});

/** Returns false when the username is already taken. */
export async function addDispatcher(db: Queryable, input: z.input<typeof newDispatcher>): Promise<boolean> {
  const { username, name, password } = newDispatcher.parse(input);
  const result = await db.query(
    `INSERT INTO dispatchers (username, name, password_hash) VALUES ($1, $2, $3)
     ON CONFLICT (username) DO NOTHING`,
    [username, name, await hashPassword(password)],
  );
  return result.rowCount === 1;
}
