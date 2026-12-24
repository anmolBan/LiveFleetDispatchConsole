import { parseArgs } from 'node:util';
import type { Policy } from '@fleet/shared';
import { compare } from './compare.ts';
import { ReplacedError } from './connection.ts';
import { runScenario } from './run.ts';
import { scaleTest } from './scale.ts';
import { loadScenario } from './scenario.ts';

const POLICIES: Policy[] = ['manual', 'nearest', 'score', 'ai'];

const HELP = `Usage: npm start -- <scenario> [options]
       npm start -- compare [--shifts <n>] [--without-ai]
       npm start -- scale-test [--drivers <n>]

Scenarios are the files in simulator/scenarios, without ".json".

  --drivers <n>       number of drivers
  --speed <n|max>     10 plays ten simulated seconds per real second; max does not wait at all
  --policy <name>     manual: dispatchers assign orders; nearest: the nearest free driver gets them;
                      score: the formula chooses; ai: the AI chooses, and the clock waits for it
  --seed <n>          a different seed gives a different shift

compare plays the same orders once per policy and prints the results side by side.

  --shifts <n>        compare on this many different shifts instead of one
  --without-ai        leave the AI out, for example to compare many shifts

scale-test adds drivers until something breaks, and prints the number and what broke first.

  --drivers <n>       start with this many`;

function positiveNumber(name: string, value: string): number {
  const number = Number(value);
  if (!(number > 0 && Number.isFinite(number))) throw new Error(`--${name} must be a positive number`);
  return number;
}

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      drivers: { type: 'string' },
      speed: { type: 'string' },
      policy: { type: 'string' },
      seed: { type: 'string' },
      shifts: { type: 'string' },
      'without-ai': { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  const [name] = positionals;
  if (values.help || !name) {
    console.log(HELP);
    process.exit(values.help ? 0 : 1);
  }

  const connection = {
    backendUrl: process.env.BACKEND_WS_URL ?? 'ws://127.0.0.1:4000/simulator',
    osrmUrl: process.env.OSRM_URL ?? 'http://127.0.0.1:5001',
    key: process.env.SIMULATOR_KEY ?? 'local-simulator-key',
  };
  const scenario = await loadScenario(name === 'compare' ? 'comparison' : name);
  if (values.drivers) scenario.drivers = Math.round(positiveNumber('drivers', values.drivers));
  if (values.speed && values.speed !== 'max') scenario.speed = positiveNumber('speed', values.speed);
  if (values.seed) scenario.seed = Math.round(positiveNumber('seed', values.seed));
  if (values.policy) {
    const policy = POLICIES.find((candidate) => candidate === values.policy);
    if (!policy) throw new Error(`--policy must be one of ${POLICIES.join(', ')}`);
    scenario.policy = policy;
  }
  if (name === 'compare') {
    const shifts = values.shifts ? Math.round(positiveNumber('shifts', values.shifts)) : 1;
    await compare(scenario, connection, values['without-ai'] ? ['nearest', 'score'] : ['nearest', 'score', 'ai'], shifts);
    process.exit();
  }

  if (name === 'scale-test') {
    await scaleTest(scenario, process.env.BACKEND_URL ?? 'http://127.0.0.1:4000', connection);
    process.exit();
  }

  const unlimited = values.speed === 'max';
  console.log(
    `Playing ${scenario.name}: ${scenario.drivers} drivers, ${scenario.orders.count} orders, ` +
      `${scenario.durationMinutes} minutes at ${unlimited ? 'full' : `${scenario.speed}x`} speed, policy ${scenario.policy}`,
  );
  const summary = await runScenario(scenario, {
    ...connection,
    unlimited,
    onProgress: (minutes, speed) => console.log(`${minutes} of ${scenario.durationMinutes} minutes, running at ${speed.toFixed(1)}x`),
  });
  console.log(
    `Finished: ${summary.delivered} of ${summary.orders} orders delivered, ${summary.onTime} on time, ` +
      `${summary.cancelled ? `${summary.cancelled} cancelled, ` : ''}` +
      `${summary.distanceKm.toFixed(1)} km driven`,
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  // Docker restarts the simulator after a failure, but must not when it was replaced
  process.exitCode = error instanceof ReplacedError ? 0 : 1;
}
