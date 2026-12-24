import { ReplacedError } from './connection.ts';
import { DispatcherView, within } from './dispatcher.ts';
import { runScenario, type RunOptions, type SecondTook } from './run.ts';
import type { Scenario } from './scenario.ts';

const WARM_UP_SECONDS = 10;
const SECOND_MS = 1000; // drivers send their GPS every second, so all work for one second must fit into one
const MAP_LIMIT_MS = 2000; // the brief: the map follows a GPS update within 2 seconds
const GLIDE_MS = 1000; // the page moves markers smoothly to the new position, which takes up to a second
const TRY_SECONDS = 20;
const HOLD_SECONDS = 120;
const FEWEST_DRIVERS = 50; // the normal shift; if even that fails, something else is wrong

type Links = Pick<RunOptions, 'backendUrl' | 'osrmUrl' | 'key'>;
export type Result = { drivers: number; problem: string | null };

const PARTS: Record<keyof SecondTook, string> = {
  gps: 'Saving GPS readings in the database',
  orders: 'Orders and automatic assignment',
  reading: 'Reading the message in the backend',
  sending: 'Sending messages between the programs',
  routes: 'Finding routes for drivers who set off',
  simulator: 'The simulator itself, not the system',
};

/**
 * Short tries double the number of drivers until something breaks. A failure there must happen twice to count, because
 * other programs on the computer can cause one. Then the number goes down until the system holds it for two minutes:
 * the database can hide for a while that the disk is too slow.
 */
export async function findLimit(
  start: number,
  play: (drivers: number, seconds: number) => Promise<Result>,
): Promise<{ works: number; broken: Result }> {
  const tryOut = async (drivers: number) => {
    const first = await play(drivers, TRY_SECONDS);
    return first.problem ? play(drivers, TRY_SECONDS) : first;
  };
  const fewer = (drivers: number) => Math.round(drivers * 0.75);
  let broken = await tryOut(start);
  while (!broken.problem) broken = await tryOut(broken.drivers * 2);
  const between = await tryOut(fewer(broken.drivers));
  if (between.problem) broken = between;

  let candidate = between.problem ? fewer(between.drivers) : between.drivers;
  while (candidate >= FEWEST_DRIVERS) {
    const held = await play(candidate, HOLD_SECONDS);
    if (!held.problem) return { works: candidate, broken };
    broken = held;
    candidate = fewer(candidate);
  }
  return { works: 0, broken };
}

export async function scaleTest(scenario: Scenario, dispatcherUrl: string, links: Links): Promise<void> {
  const dispatcher = await DispatcherView.open(dispatcherUrl);
  try {
    console.log('Every driver sends its GPS once a second, at normal speed. It breaks when one second of work takes longer than');
    console.log('a second, or when 5% of map updates take longer than 2 seconds. This takes 10 to 15 minutes.');
    console.log('Plug in a laptop and close other programs, or the number will be too low.\n');
    console.log('| Drivers | Measured for | Work per second | Map delay, 95% within | Other page data, 95% within | Result |\n|---|---|---|---|---|---|');
    const { works, broken } = await findLimit(scenario.drivers, (drivers, seconds) => measure(scenario, drivers, seconds, links, dispatcher));
    console.log(`\nHolds ${works} drivers and breaks with ${broken.drivers}.\nWhat broke first: ${broken.problem}`);
  } finally {
    await dispatcher.close();
  }
}

/** Plays a short shift. The number of orders grows with the drivers and the length. */
async function measure(scenario: Scenario, drivers: number, seconds: number, links: Links, dispatcher: DispatcherView): Promise<Result> {
  const durationMinutes = (WARM_UP_SECONDS + seconds) / 60;
  const longer = durationMinutes / scenario.durationMinutes;
  const orders: Scenario['orders'] = {
    ...scenario.orders,
    count: Math.round(scenario.orders.count * (drivers / scenario.drivers) * longer),
    arriveMinutes: [0, durationMinutes],
  };
  const took: SecondTook[] = [];
  let workMs = 0;
  dispatcher.reset();
  try {
    await runScenario({ ...scenario, durationMinutes, drivers, orders }, {
      ...links,
      simulatedOnly: true,
      onSecond: (tick, second) => {
        if (tick === WARM_UP_SECONDS) dispatcher.reset();
        if (tick <= WARM_UP_SECONDS) return true;
        took.push(second);
        workMs += Object.values(second).reduce((sum, ms) => sum + ms, 0);
        return workMs <= seconds * SECOND_MS; // already too slow, so do not overload the computer any longer
      },
    });
  } catch (error) {
    if (error instanceof ReplacedError) throw error;
    const problem = error instanceof Error ? error.message : String(error);
    console.log(`| ${drivers} | | | | | Broken: ${problem} |`);
    return { drivers, problem };
  }

  const average = workMs / took.length;
  const mapMs = within(dispatcher.delays, 0.95) + GLIDE_MS;
  const shares = (Object.keys(PARTS) as (keyof SecondTook)[])
    .map((part) => ({ part, ms: took.reduce((sum, second) => sum + second[part], 0) / took.length }))
    .sort((a, b) => b.ms - a.ms);
  const tooSlow = average > SECOND_MS || !(mapMs <= MAP_LIMIT_MS);
  const problem = tooSlow
    ? `one second of work took ${average.toFixed(0)} ms on average, and the map was ${(mapMs / 1000).toFixed(1)} s behind.\n` +
      shares.map(({ part, ms }) => `  ${PARTS[part]}: ${ms.toFixed(0)} ms`).join('\n')
    : null;
  console.log(
    `| ${drivers} | ${took.length} s | ${average.toFixed(0)} ms (${shares[0]!.part} ${shares[0]!.ms.toFixed(0)} ms) | ${(mapMs / 1000).toFixed(1)} s ` +
      `| ${(within(dispatcher.answers, 0.95) / 1000).toFixed(1)} s | ${problem ? 'Too slow' : 'Works'} |`,
  );
  return { drivers, problem };
}
