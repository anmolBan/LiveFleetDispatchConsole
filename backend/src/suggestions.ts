import { travelTable, type DriverSuggestion, type LonLat, type Suggestions } from '@fleet/shared';
import { z } from 'zod';
import { AiUnavailable, type Ai } from './ai.ts';
import type { Pool } from './db.ts';
import { PICKUP_STOP_S } from './driver-actions.ts';
import { AppError } from './errors.ts';
import { freeDrivers } from './free-drivers.ts';

const SUGGESTED = 3;
const SHOWN_TO_AI = 6;
const MAX_DRIVERS = 60; // compared by road
const MAX_OTHER_ORDERS = 10;
/** One minute late weighs as much as this many minutes of driving to the pickup. */
const LATE_WEIGHT = 3;

type Order = { id: number; code: string; pickup: LonLat; dropoff: LonLat; deadline: Date; now: Date };

/** A free driver with the figures that every reason is based on. Minutes are rounded, as people read them. */
type Candidate = {
  driverId: number;
  minutesToPickup: number;
  kmToPickup: number;
  /** Negative when the driver would be late. */
  minutesBeforeDeadline: number;
  eta: Date;
  /** Another waiting order for which this is the quickest driver, and how much longer it would wait for the next one. */
  alsoQuickestFor: { order: string; extraMinutes: number } | null;
  /** Lower is better. */
  cost: number;
};

/**
 * The best three free drivers for a waiting order. The AI ranks them; without it the formula does.
 * A patient caller waits when the AI's limit per minute is used up.
 */
export async function suggestDrivers(pool: Pool, osrmUrl: string, ai: Ai | null, orderId: number, patient = false): Promise<Suggestions> {
  const order = await readWaitingOrder(pool, orderId);
  const candidates = await rankByScore(pool, osrmUrl, order);
  const ranked = ai && candidates.length > 1 ? await rankByAi(ai, order, candidates.slice(0, SHOWN_TO_AI), patient) : null;
  const best = ranked ?? candidates.slice(0, SUGGESTED).map((candidate) => ({ candidate, comment: null }));

  const quickest = Math.min(...candidates.map((candidate) => candidate.minutesToPickup));
  const suggestions: Suggestions = {
    source: ranked ? 'ai' : 'score',
    drivers: best.map(({ candidate, comment }): DriverSuggestion => ({
      driverId: candidate.driverId,
      eta: candidate.eta.toISOString(),
      reasons: reasons(candidate, candidate.minutesToPickup === quickest),
      comment,
    })),
  };
  if (best.length === 0) return suggestions;
  await pool.query('INSERT INTO suggestions (order_id, source, candidates, created_at) VALUES ($1, $2, $3, $4)', [
    orderId, suggestions.source, JSON.stringify(suggestions.drivers), order.now,
  ]);
  return suggestions;
}

async function readWaitingOrder(pool: Pool, orderId: number): Promise<Order> {
  const { rows } = await pool.query<Order & { status: string }>(
    `SELECT o.id, o.code, o.deadline, r.sim_now AS now, CASE r.status WHEN 'active' THEN o.status END AS status,
            json_build_array(ST_X(o.pickup::geometry), ST_Y(o.pickup::geometry)) AS pickup,
            json_build_array(ST_X(o.dropoff::geometry), ST_Y(o.dropoff::geometry)) AS dropoff
     FROM orders o JOIN runs r ON r.id = o.run_id WHERE o.id = $1`,
    [orderId],
  );
  const order = rows[0];
  if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'This order does not exist');
  if (order.status !== 'created') throw new AppError(409, 'ORDER_NOT_AVAILABLE', 'This order is already assigned or closed');
  return order;
}

/** Every free driver with real road times, best first. */
async function rankByScore(pool: Pool, osrmUrl: string, order: Order): Promise<Candidate[]> {
  const drivers = await freeDrivers(pool, order.id, MAX_DRIVERS);
  if (drivers.length === 0) return [];
  const others = await pool.query<{ code: string; pickup: LonLat }>(
    `SELECT o.code, json_build_array(ST_X(o.pickup::geometry), ST_Y(o.pickup::geometry)) AS pickup
     FROM orders o JOIN orders this ON this.run_id = o.run_id
     WHERE this.id = $1 AND o.id <> this.id AND o.status = 'created'
     ORDER BY o.deadline, o.id LIMIT $2`,
    [order.id, MAX_OTHER_ORDERS],
  );

  // Rows: the drivers, then this pickup. Columns: this pickup, this drop-off, then the other pickups.
  const table = await travelTable(
    osrmUrl,
    [...drivers.map((driver) => driver.position), order.pickup],
    [order.pickup, order.dropoff, ...others.rows.map((other) => other.pickup)],
  ).catch((error) => {
    console.error('Travel times failed:', error);
    throw new AppError(503, 'NO_ROUTE', 'The routing service is not available');
  });
  const tripSeconds = table.seconds[drivers.length]![1];
  if (tripSeconds == null) throw new AppError(422, 'NO_ROUTE', 'No road leads from the pickup to the drop-off');

  // For each other order: its quickest free driver, and what it loses if that driver goes elsewhere
  const quickestFor = new Map<number, { order: string; extra: number }>(); // extra minutes, not rounded
  others.rows.forEach((other, i) => {
    const [first, second] = drivers
      .map((_, row) => ({ row, seconds: table.seconds[row]![2 + i] ?? Infinity }))
      .sort((a, b) => a.seconds - b.seconds);
    if (!first || !second || second.seconds === Infinity) return;
    const extra = (second.seconds - first.seconds) / 60;
    if (extra > (quickestFor.get(first.row)?.extra ?? 0)) quickestFor.set(first.row, { order: other.code, extra });
  });

  return drivers
    .flatMap((driver, row): Candidate[] => {
      const seconds = table.seconds[row]![0];
      const metres = table.metres[row]![0];
      if (seconds == null || metres == null) return [];
      const eta = new Date(order.now.getTime() + (seconds + PICKUP_STOP_S + tripSeconds) * 1000);
      const spareMinutes = (order.deadline.getTime() - eta.getTime()) / 60_000;
      const needed = quickestFor.get(row);
      const extraMinutes = Math.round(needed?.extra ?? 0);
      const cost = seconds / 60 + LATE_WEIGHT * Math.max(0, -spareMinutes) + (needed?.extra ?? 0);
      return [{
        driverId: driver.id,
        minutesToPickup: Math.round(seconds / 60),
        kmToPickup: Math.round(metres / 100) / 10,
        minutesBeforeDeadline: Math.round(spareMinutes),
        eta,
        alsoQuickestFor: needed && extraMinutes ? { order: needed.order, extraMinutes } : null,
        cost: Math.round(cost * 10) / 10,
      }];
    })
    .sort((a, b) => a.cost - b.cost || a.minutesToPickup - b.minutesToPickup || a.driverId - b.driverId);
}

function reasons(candidate: Candidate, isQuickest: boolean): string[] {
  const { minutesToPickup, kmToPickup, minutesBeforeDeadline: spare, alsoQuickestFor } = candidate;
  const time = minutesToPickup === 0 ? 'Less than a minute' : `${minutesToPickup} min`;
  const list = [`${time} from the pickup (${kmToPickup} km)${isQuickest ? ', the quickest free driver' : ''}`];
  if (spare > 0) list.push(`Arrives ${spare} min before the deadline`);
  else list.push(spare === 0 ? 'Arrives right at the deadline' : `Would be ${-spare} min late`);
  if (alsoQuickestFor) {
    list.push(`Also the quickest for ${alsoQuickestFor.order}, which would wait ${alsoQuickestFor.extraMinutes} min longer`);
  }
  return list;
}

const INSTRUCTIONS = `You help a delivery dispatcher choose a driver for one order.
Rank the best drivers, best first, using only the facts given.
- Arriving before the deadline matters most. A few spare minutes more or less do not matter.
- Then prefer less driving to the pickup.
- "alsoQuickestFor" means that another waiting order would wait extraMinutes longer if this driver is used here. Avoid that when a similar driver exists.
For each driver write one plain sentence of at most 20 words for the dispatcher: the main advantage or drawback of this driver.
The dispatcher sees the order of your ranking, so do not repeat it. Write "another order", never the names of the facts.
Never mention driver IDs. Do not calculate or invent numbers; use only numbers from the facts.`;

const aiAnswer = z.object({ drivers: z.array(z.object({ driverId: z.int(), reason: z.string() })) });

/** Lets the AI choose among the given candidates. Null when it is not available or its answer cannot be trusted. */
async function rankByAi(ai: Ai, order: Order, candidates: Candidate[], patient: boolean) {
  const wanted = Math.min(SUGGESTED, candidates.length);
  const facts = {
    order: order.code,
    driversToRank: wanted,
    freeDrivers: candidates.map(({ eta, cost, ...figures }) => figures),
  };
  const byId = new Map(candidates.map((candidate) => [candidate.driverId, candidate]));
  try {
    const { drivers } = await ai.ask({
      purpose: 'suggest_drivers',
      instructions: INSTRUCTIONS,
      facts,
      answer: aiAnswer,
      patient,
      check: (answer) => {
        const ids = new Set(answer.drivers.map((driver) => driver.driverId));
        if (ids.size !== answer.drivers.length || ids.size < wanted) throw new Error('Too few or repeated drivers');
        if (![...ids].every((id) => byId.has(id))) throw new Error('A driver that was not offered');
      },
    });
    return drivers.slice(0, wanted).map(({ driverId, reason }) => ({
      candidate: byId.get(driverId)!,
      comment: isTrustworthy(reason, candidates) ? reason.trim() : null,
    }));
  } catch (error) {
    if (error instanceof AiUnavailable) return null;
    throw error;
  }
}

/** A sentence with a made-up number is not shown, nor one that names drivers by ID, which dispatchers never see. */
function isTrustworthy(sentence: string, candidates: Candidate[]): boolean {
  if (/drivers? *#?\d/i.test(sentence)) return false;
  const known = new Set<number>();
  let text = sentence;
  for (const { minutesToPickup, kmToPickup, minutesBeforeDeadline, alsoQuickestFor } of candidates) {
    known.add(minutesToPickup).add(kmToPickup).add(Math.abs(minutesBeforeDeadline));
    if (alsoQuickestFor) {
      known.add(alsoQuickestFor.extraMinutes);
      text = text.replaceAll(alsoQuickestFor.order, '');
    }
  }
  return (text.match(/\d+(\.\d+)?/g) ?? []).every((number) => known.has(Number(number)));
}
