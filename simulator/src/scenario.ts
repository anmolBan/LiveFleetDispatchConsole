import { readFile } from 'node:fs/promises';
import { distanceM, type LonLat, type NewDriver, type NewOrder } from '@fleet/shared';
import { z } from 'zod';
import { between, createRandom, pick, type Random } from './random.ts';

const range = z.tuple([z.number().nonnegative(), z.number().nonnegative()]);
const chance = z.number().min(0).max(1);

const scenarioSchema = z.strictObject({
  name: z.string(),
  seed: z.number().int(),
  startsAt: z.iso.datetime({ offset: true }),
  durationMinutes: z.number().positive(),
  drivers: z.number().int().positive(),
  speed: z.number().positive(),
  policy: z.enum(['manual', 'nearest']),
  /** What drivers without an order do: drive around, or park and wait. */
  idle: z.enum(['roam', 'wait']),
  orders: z.strictObject({
    count: z.number().int().nonnegative(),
    /** Orders arrive between these minutes of the shift. */
    arriveMinutes: range,
    /** Minutes from creation to deadline. */
    deadlineMinutes: range,
  }),
  gps: z.strictObject({
    noiseM: z.number().nonnegative(),
    badReadingChance: chance,
    signalDropChance: chance,
    signalDropSeconds: range,
  }),
  behaviour: z.strictObject({
    respondSeconds: range,
    rejectChance: chance,
    ignoreChance: chance,
    stopSeconds: range,
  }),
});

export type Scenario = z.infer<typeof scenarioSchema>;

const PLACES: { name: string; at: LonLat }[] = [
  { name: 'MG Road', at: [77.6063, 12.9756] },
  { name: 'Indiranagar', at: [77.6408, 12.9784] },
  { name: 'Koramangala', at: [77.6245, 12.9352] },
  { name: 'Malleshwaram', at: [77.5713, 13.0031] },
  { name: 'Jayanagar', at: [77.5838, 12.9299] },
  { name: 'Rajajinagar', at: [77.5547, 12.9882] },
  { name: 'Hebbal', at: [77.597, 13.0354] },
  { name: 'Majestic', at: [77.5713, 12.9767] },
  { name: 'HSR Layout', at: [77.6387, 12.9116] },
  { name: 'Basavanagudi', at: [77.5738, 12.9421] },
  { name: 'Shivajinagar', at: [77.6033, 12.9857] },
  { name: 'Domlur', at: [77.6387, 12.961] },
];
const AREA = { west: 77.53, east: 77.67, south: 12.91, north: 13.03 };
const FIRST_NAMES = ['Aarav', 'Diya', 'Kabir', 'Meera', 'Rohan', 'Isha', 'Vikram', 'Neha', 'Arjun', 'Priya'];
const LAST_NAMES = ['Rao', 'Shetty', 'Gowda', 'Iyer', 'Khan'];
const VEHICLES = ['bike', 'scooter', 'van'] as const;

export async function loadScenario(name: string): Promise<Scenario> {
  const file = new URL(`../scenarios/${name}.json`, import.meta.url);
  return scenarioSchema.parse(JSON.parse(await readFile(file, 'utf8')));
}

export function randomPoint(random: Random): LonLat {
  return [between(random, [AREA.west, AREA.east]), between(random, [AREA.south, AREA.north])];
}

export function createDrivers(scenario: Scenario): NewDriver[] {
  return Array.from({ length: scenario.drivers }, (_, index) => {
    const first = FIRST_NAMES[index % FIRST_NAMES.length]!;
    const last = LAST_NAMES[Math.floor(index / FIRST_NAMES.length) % LAST_NAMES.length]!;
    return {
      id: index + 1,
      name: `${first} ${last}`,
      vehicle: VEHICLES[index % VEHICLES.length]!,
      position: randomPoint(createRandom(scenario.seed, `start-${index + 1}`)),
    };
  });
}

/** Every order of the shift with the second at which it arrives, earliest first. */
export function createOrders(scenario: Scenario): { second: number; order: NewOrder }[] {
  const random = createRandom(scenario.seed, 'orders');
  const start = Date.parse(scenario.startsAt);
  const { count, arriveMinutes, deadlineMinutes } = scenario.orders;

  const seconds = Array.from({ length: count }, () => Math.ceil(between(random, arriveMinutes) * 60));
  return seconds
    .sort((a, b) => a - b)
    .map((second, index) => {
      const pickup = pick(random, PLACES);
      const dropoff = randomPoint(random);
      const nearest = PLACES.reduce((a, b) => (distanceM(a.at, dropoff) <= distanceM(b.at, dropoff) ? a : b));
      return {
        second,
        order: {
          code: `ORD-${String(index + 1).padStart(3, '0')}`,
          pickup: pickup.at,
          pickupName: pickup.name,
          dropoff,
          dropoffName: `Near ${nearest.name}`,
          deadline: start + Math.round(second + between(random, deadlineMinutes) * 60) * 1000,
        },
      };
    });
}
