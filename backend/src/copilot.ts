import { READY_QUESTIONS, type CopilotAnswer, type CopilotRequest } from '@fleet/shared';
import { z } from 'zod';
import { AiUnavailable, type Ai } from './ai.ts';
import { clockTime, driverRef, EVERYTHING, lookup, readShift, runLookup, type Found, type Lookup } from './copilot-lookups.ts';
import type { Pool } from './db.ts';

const MAX_LOOKUPS = 5;

const PLANS: Record<(typeof READY_QUESTIONS)[number], Lookup[]> = {
  'Which drivers will miss their deadline?': [{ ...EVERYTHING, what: 'drivers', punctuality: 'late', sortBy: 'most_late' }],
  'Which orders are waiting for a driver?': [{ ...EVERYTHING, what: 'orders', orderStatus: 'waiting' }],
  'How is the shift going?': [{ ...EVERYTHING, what: 'shift' }],
  'Which zones need more drivers?': [{ ...EVERYTHING, what: 'zones' }],
};

const PROBLEMS = {
  change: 'I can only look things up. Please assign or create orders with the buttons on this page.',
  unknown_person: 'I do not know a driver with that name on this shift.',
  other_topic: 'I can only answer questions about the drivers, orders, zones and incidents of this shift.',
};

/**
 * Answers a question about the running shift. The AI chooses what to look up, our code looks it up,
 * and the AI words the answer from exactly that. An answer that mentions anything else is refused.
 */
export async function askCopilot(pool: Pool, osrmUrl: string, ai: Ai, request: CopilotRequest): Promise<CopilotAnswer> {
  const { now, names, zones } = await readShift(pool);
  // Names never leave this server: the AI only sees "D12"
  const question = hideNames(request.question, names);
  const previous = request.previous.map((earlier) => hideNames(earlier, names));

  const plan = await chooseLookups(ai, question, previous, zones);
  if (typeof plan === 'string') return { source: plan === NOT_AVAILABLE ? 'rules' : 'ai', parts: [{ text: plan }], evidence: [] };

  const results: Found[] = [];
  for (const query of plan) results.push(await runLookup(pool, osrmUrl, now, names, query));
  const evidence = results.map((result) => result.evidence);

  const answer = await wordAnswer(ai, question, now, names, results);
  if (answer === null) {
    const text = results.map(({ description, total, evidence: { rows } }) =>
      total === 1 && !rows[0]!.driverId ? `${rows[0]!.text}.` : `${description}: ${total || 'none'}.`).join(' ');
    return { source: 'rules', parts: [{ text }], evidence };
  }
  return { source: 'ai', parts: withNames(answer, names), evidence };
}

// ---------- Step 1: what to look up ----------

const PLAN_INSTRUCTIONS = `You turn a delivery dispatcher's question into lookups. You never answer the question yourself.
Drivers are written as D followed by a number, orders as ORD-001 or MAN-001.

"what" is one of:
- drivers: drivers with their current order and whether it will be late. "zone" is where the driver is now.
- orders: orders with status, driver and deadline. "zone" is where the order is delivered.
- zones: free and busy drivers, and waiting and active orders, per zone.
- shift: totals of the whole shift.
- best_drivers: the best free drivers for one waiting order. Without "order" it takes the waiting order that is due first.
- incidents: problems that drivers reported, such as traffic, accidents, closed roads or breakdowns, and the orders they delay.

Set every filter that does not apply to null.
- "punctuality" late: is late or will miss the deadline.
- "dueWithinMinutes": only orders whose deadline is that soon.
- "orderStatus" open: everything that is not delivered or cancelled yet.
- "sortBy" most_late, most_delivered, most_distance: when the question asks for the most or the best.
Use as few lookups as possible, at most ${MAX_LOOKUPS}. Earlier questions only explain what a follow-up question means.

"problem" is null, unless the question cannot be looked up:
- change: it asks to change something, such as assigning an order.
- unknown_person: it names a person who is not written as D and a number.
- other_topic: it is about anything else, or asks for data that no lookup has.`;

const NOT_AVAILABLE = 'The AI is not available right now, so I can only answer the ready-made questions.';

/** The lookups to run, or a sentence that explains why there are none. */
async function chooseLookups(ai: Ai, question: string, previous: string[], zones: string[]): Promise<Lookup[] | string> {
  const ready = READY_QUESTIONS.find((candidate) => candidate === question);
  if (ready) return PLANS[ready];
  const answer = z.object({
    lookups: z.array(lookup.extend({ zone: z.enum(zones).nullable() })),
    problem: z.enum(['change', 'unknown_person', 'other_topic']).nullable(),
  });
  try {
    const plan = await ai.ask({
      purpose: 'copilot_lookups',
      instructions: PLAN_INSTRUCTIONS,
      facts: { question, earlierQuestions: previous },
      answer,
      check: ({ lookups, problem }) => {
        if (!problem && (lookups.length === 0 || lookups.length > MAX_LOOKUPS)) throw new Error('No or too many lookups');
      },
    });
    return plan.problem ? PROBLEMS[plan.problem] : plan.lookups;
  } catch (error) {
    if (error instanceof AiUnavailable) return NOT_AVAILABLE;
    throw error;
  }
}

// ---------- Step 2: the answer ----------

const ANSWER_INSTRUCTIONS = `You answer a delivery dispatcher's question using only the lookup results given.
- One to three full sentences of plain text that make sense without the question. No lists, no markdown, at most 60 words.
- Write drivers exactly as D12 and orders exactly as ORD-001, one by one. Name at most 5. Only when there are more, say how many there are in all.
- "total" is the number of matches; do not write it when you have named them all. If it is 0, say that nothing matches, for example "No driver who is now in North Zone will be late."
- "sharingFirstPlace" is how many drivers are equally first. Never name one as the best when others share first place without saying so.
- Write numbers as digits, and only numbers that appear in the results. Never count rows, calculate, estimate or guess.
- If the results do not answer the question, say what is missing.
- When you suggest a driver, name the order and give the main reason.
- A zone means where a driver is now, or where an order is delivered. Say which one you mean.`;

/** The answer with drivers still written as "D12", or null when there is none that can be trusted. */
async function wordAnswer(ai: Ai, question: string, now: Date, names: Map<number, string>, results: Found[]): Promise<string | null> {
  const facts = {
    question,
    time: clockTime(now),
    results: results.map(({ description, total, sharingFirstPlace, facts: rows }) => ({
      lookup: hideNames(description, names), total, sharingFirstPlace, ...(rows.length < total && { onlyFirstShown: rows.length }), rows,
    })),
  };
  try {
    const { answer } = await ai.ask({
      purpose: 'copilot_answer',
      instructions: ANSWER_INSTRUCTIONS,
      facts,
      answer: z.object({ answer: z.string().min(1).max(1000) }),
      check: ({ answer: text }) => checkAnswer(text, JSON.stringify(facts), names),
    });
    return answer.trim();
  } catch (error) {
    if (error instanceof AiUnavailable) return null;
    throw error;
  }
}

const REFERENCES = /\b(?:D\d+|[A-Z]{3}-\d+)\b/g;
const NUMBER_WORDS = ['two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];

/** Throws if the answer mentions a driver, order or number that is not in the facts it was given. */
export function checkAnswer(answer: string, facts: string, names: Map<number, string>): void {
  const known = new Set(facts.match(REFERENCES));
  for (const reference of answer.match(REFERENCES) ?? []) {
    if (!known.has(reference)) throw new Error(`Mentions ${reference}, which was not looked up`);
  }
  if ([...names.values()].some((name) => answer.toLowerCase().includes(name.toLowerCase()))) throw new Error('Mentions a name it was never given');

  const numbersIn = (text: string) => (text.replace(REFERENCES, '').match(/\d+(?:\.\d+)?/g) ?? []).map(Number);
  const words = (answer.toLowerCase().match(/\b[a-z]+\b/g) ?? []).flatMap((word) =>
    NUMBER_WORDS.includes(word) ? [NUMBER_WORDS.indexOf(word) + 2] : []);
  const numbers = new Set(numbersIn(facts));
  for (const number of [...numbersIn(answer), ...words]) {
    if (!numbers.has(number)) throw new Error(`Mentions the number ${number}, which was not looked up`);
  }
}

// ---------- Names ----------

/** Replaces drivers' names with "D12". A first or last name alone can mean several drivers. */
export function hideNames(text: string, names: Map<number, string>): string {
  const references = new Map<string, number[]>();
  const add = (name: string, id: number) => references.set(name.toLowerCase(), [...(references.get(name.toLowerCase()) ?? []), id]);
  for (const [id, name] of names) {
    add(name, id);
    for (const part of name.split(' ')) add(part, id);
  }
  const longestFirst = [...references.keys()].sort((a, b) => b.length - a.length);
  if (longestFirst.length === 0) return text;
  return text.replace(new RegExp(`\\b(?:${longestFirst.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`, 'gi'), (name) =>
    references.get(name.toLowerCase())!.map(driverRef).join(' or '));
}

function withNames(answer: string, names: Map<number, string>): CopilotAnswer['parts'] {
  return answer.split(/\b(D\d+)\b/).filter(Boolean).map((text) => {
    const driverId = /^D\d+$/.test(text) ? Number(text.slice(1)) : undefined;
    const name = driverId === undefined ? undefined : names.get(driverId);
    return name ? { text: name, driverId } : { text };
  });
}
