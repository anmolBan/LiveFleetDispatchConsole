// Measures how long a GPS reading takes from leaving the simulator to reaching a dispatcher.
import { setTimeout as sleep } from 'node:timers/promises';
import { DispatcherView, within } from './dispatcher.ts';

const SECONDS = 30;
const dispatcher = await DispatcherView.open(process.env.BACKEND_URL ?? 'http://127.0.0.1:4000');
const { drivers, run } = dispatcher.snapshot;

console.log(`Measuring for ${SECONDS} seconds with ${drivers.length} drivers at ${run?.speed ?? 0}x...`);
await sleep(SECONDS * 1000);
const { delays } = dispatcher;
await dispatcher.close();

if (delays.length === 0) {
  console.error('No GPS updates arrived. Is the simulator running?');
  process.exitCode = 1;
} else {
  console.log(
    `${delays.length} updates. Half arrived within ${within(delays, 0.5)} ms, 95% within ${within(delays, 0.95)} ms, ` +
      `slowest ${Math.max(...delays)} ms`,
  );
}
