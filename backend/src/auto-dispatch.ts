import type { Offer, Policy } from '@fleet/shared';
import type { Ai } from './ai.ts';
import { assignOrder } from './assign.ts';
import type { Pool } from './db.ts';
import { AppError } from './errors.ts';
import { freeDrivers } from './free-drivers.ts';
import { suggestDrivers } from './suggestions.ts';

/**
 * Gives waiting orders to free drivers, oldest order first. The policies differ only in which driver they choose:
 * the closest one, or the first suggestion of the formula or the AI. Orders created by hand are left for the dispatcher.
 */
export async function assignAutomatically(pool: Pool, osrmUrl: string, ai: Ai, runId: number, policy: Policy): Promise<Offer[]> {
  if (policy === 'manual') return [];
  const waiting = await pool.query<{ id: number }>(
    `SELECT id FROM orders WHERE run_id = $1 AND status = 'created' AND created_by IS NULL ORDER BY created_at, id`,
    [runId],
  );
  const offers: Offer[] = [];
  for (const { id: orderId } of waiting.rows) {
    try {
      const driverId =
        policy === 'nearest'
          ? (await freeDrivers(pool, orderId, 1))[0]?.id
          : (await suggestDrivers(pool, osrmUrl, policy === 'ai' ? ai : null, orderId, true)).drivers[0]?.driverId;
      if (driverId !== undefined) offers.push(await assignOrder(pool, { orderId, driverId, source: policy }));
    } catch (error) {
      // A dispatcher took this order or driver a moment earlier, or no route was found. It is tried again next second.
      if (!(error instanceof AppError)) throw error;
    }
  }
  return offers;
}
