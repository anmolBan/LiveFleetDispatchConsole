import { parseArgs } from 'node:util';
import { ReplacedError } from './connection.ts';
import { runScenario } from './run.ts';
import { loadScenario } from './scenario.ts';

const HELP = `Usage: npm start -- <scenario> [options]

Scenarios are the files in simulator/scenarios, without ".json".

  --drivers <n>       number of drivers
  --speed <n|max>     10 plays ten simulated seconds per real second; max does not wait at all
  --policy <name>     manual: dispatchers assign orders; nearest: the nearest free driver gets them
  --seed <n>          a different seed gives a different shift`;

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
      help: { type: 'boolean' },
    },
  });
  const [name] = positionals;
  if (values.help || !name) {
    console.log(HELP);
    process.exit(values.help ? 0 : 1);
  }

  const scenario = await loadScenario(name);
  if (values.drivers) scenario.drivers = Math.round(positiveNumber('drivers', values.drivers));
  if (values.speed && values.speed !== 'max') scenario.speed = positiveNumber('speed', values.speed);
  if (values.seed) scenario.seed = Math.round(positiveNumber('seed', values.seed));
  if (values.policy) {
    if (values.policy !== 'manual' && values.policy !== 'nearest') throw new Error('--policy must be manual or nearest');
    scenario.policy = values.policy;
  }

  const unlimited = values.speed === 'max';
  console.log(
    `Playing ${scenario.name}: ${scenario.drivers} drivers, ${scenario.orders.count} orders, ` +
      `${scenario.durationMinutes} minutes at ${unlimited ? 'full' : `${scenario.speed}x`} speed, policy ${scenario.policy}`,
  );
  const summary = await runScenario(scenario, {
    backendUrl: process.env.BACKEND_WS_URL ?? 'ws://127.0.0.1:4000/simulator',
    osrmUrl: process.env.OSRM_URL ?? 'http://127.0.0.1:5001',
    key: process.env.SIMULATOR_KEY ?? 'local-simulator-key',
    unlimited,
    onProgress: (minutes, speed) => console.log(`${minutes} of ${scenario.durationMinutes} minutes, running at ${speed.toFixed(1)}x`),
  });
  console.log(
    `Finished: ${summary.delivered} of ${summary.orders} orders delivered, ${summary.onTime} on time, ` +
      `${summary.distanceKm.toFixed(1)} km driven`,
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  // Docker restarts the simulator after a failure, but must not when it was replaced
  process.exitCode = error instanceof ReplacedError ? 0 : 1;
}
