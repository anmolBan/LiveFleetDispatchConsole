import type { Policy, RunSummary } from '@fleet/shared';
import { runScenario, type RunOptions } from './run.ts';
import type { Scenario } from './scenario.ts';

const NAMES: Record<Policy, string> = {
  manual: 'By hand', nearest: 'Nearest driver', score: 'Formula', ai: 'AI suggestions',
};

/** Plays the same orders once per policy, at full speed, and prints the results side by side. */
export async function compare(
  scenario: Scenario,
  connection: Pick<RunOptions, 'backendUrl' | 'osrmUrl' | 'key'>,
  policies: Policy[],
  shifts: number,
): Promise<void> {
  const results = new Map<Policy, RunSummary[]>(policies.map((policy) => [policy, []]));
  console.log(`${shifts} x ${scenario.orders.count} orders, ${scenario.drivers} drivers. Every method gets the same orders and drivers.\n`);
  for (let shift = 0; shift < shifts; shift++) {
    const seed = scenario.seed + shift;
    for (const policy of policies) {
      const summary = await runScenario({ ...scenario, seed, policy }, { ...connection, unlimited: true, stopWhenDelivered: true, simulatedOnly: true });
      results.get(policy)!.push(summary);
      const { ai, formula, noChoice } = summary.choices;
      console.log(
        `Shift ${seed}, ${NAMES[policy]}: ${summary.onTime} of ${summary.orders} on time, ${summary.distanceKm.toFixed(1)} km` +
          (policy === 'ai' ? ` (AI chose ${ai} times, formula ${formula} times, only one driver free ${noChoice} times)` : ''),
      );
    }
  }

  console.log('\n| Method | On time | Not delivered | Minutes late, total | Average delivery | Distance |\n|---|---|---|---|---|---|');
  for (const [policy, summaries] of results) {
    const sum = (pick: (summary: RunSummary) => number) => summaries.reduce((total, summary) => total + pick(summary), 0);
    const orders = sum((summary) => summary.orders);
    console.log(
      `| ${NAMES[policy]} | ${sum((s) => s.onTime)} of ${orders} (${((100 * sum((s) => s.onTime)) / orders).toFixed(1)}%) ` +
        `| ${orders - sum((s) => s.delivered)} | ${sum((s) => s.lateMinutes).toFixed(0)} ` +
        `| ${(sum((s) => s.averageMinutes) / shifts).toFixed(1)} min | ${sum((s) => s.distanceKm).toFixed(1)} km |`,
    );
  }

  const fallbacks = (results.get('ai') ?? []).reduce((total, summary) => total + summary.choices.formula, 0);
  if (fallbacks) console.log(`\nThe AI did not answer ${fallbacks} times, so the formula chose instead. Do not read this as a pure AI result.`);
}
