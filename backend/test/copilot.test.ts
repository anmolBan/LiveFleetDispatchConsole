import type { CopilotAnswer, DriverAction, Fix, LonLat, NewOrder } from '@fleet/shared';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import type { Connection } from '../../simulator/src/connection.ts';
import { checkAnswer, hideNames } from '../src/copilot.ts';
import { EVERYTHING, type Lookup } from '../src/copilot-lookups.ts';
import { startFakeGroq, type FakeGroq } from './fake-groq.ts';
import { login, post, sendTick, sessionCookie, START, startServer, startShift, tester, type TestServer } from './helpers.ts';

const CENTRAL: LonLat = [77.6063, 12.9756];
const EAST: LonLat = [77.6408, 12.9784];
const NORTH: LonLat = [77.59, 13.0];
const NAMES = ['Kabir Rao', 'Diya Shetty', 'Kabir Khan', 'Meera Iyer'];

let groq: FakeGroq;
let server: TestServer;
let simulator: Connection | undefined;
let cookie: string;

beforeAll(async () => {
  groq = await startFakeGroq();
  server = await startServer('copilot', groq.url);
  cookie = sessionCookie(await login(server, tester.username, tester.password));

  // Drivers 1 and 2 are in the North Zone with an order each: ORD-1 will be late, ORD-2 will not.
  // Driver 3 is free in the East Zone, driver 4 sent nothing for minutes, and ORD-3 waits for a driver.
  simulator = await startShift(server, 4, {
    drivers: NAMES.map((name, i) => ({ id: i + 1, name, vehicle: 'bike', position: i < 2 ? NORTH : EAST })),
  });
  await sendTick(simulator, 1, { orders: [order('ORD-001', 6), order('ORD-002', 90), order('ORD-003', 60)] });
  const { rows } = await server.pool.query<{ id: number }>('SELECT id FROM orders ORDER BY code');
  const offers = [];
  for (const driverId of [1, 2]) {
    offers.push(await (await post(`${server.url}/api/orders/${rows[driverId - 1]!.id}/assign`, { driverId }, cookie)).json());
  }
  const accept = (offer: { assignmentId: number; driverId: number }): DriverAction => ({
    actionId: crypto.randomUUID(), driverId: offer.driverId, at: START + 2000, position: NORTH, odometerM: 0, type: 'accept', assignmentId: offer.assignmentId,
  });
  await sendTick(simulator, 2, { actions: offers.map(accept) });
  await sendTick(simulator, 180, { fixes: [fix(1, NORTH), fix(2, NORTH), fix(3, EAST)] });
});
afterAll(async () => {
  simulator?.close();
  await server?.close();
  groq?.close();
});
beforeEach(async () => {
  groq.replies = [];
  groq.asked = [];
  await server.pool.query('DELETE FROM ai_calls');
});

const fix = (driverId: number, position: LonLat): Fix => ({
  driverId, at: START + 180_000, position, accuracyM: 5, heading: 0, speedMps: 0, odometerM: 0,
});
const order = (code: string, minutes: number): NewOrder => ({
  code, pickup: CENTRAL, pickupName: 'MG Road', dropoff: EAST, dropoffName: 'Indiranagar', deadline: START + minutes * 60_000,
});
const plan = (...lookups: (Partial<Lookup> & Pick<Lookup, 'what'>)[]) =>
  ({ answer: { lookups: lookups.map((query) => ({ ...EVERYTHING, ...query })), problem: null } });
const request = (question: string, previous: string[] = [], as = cookie) => post(`${server.url}/api/copilot`, { question, previous }, as);
const ask = async (question: string, previous?: string[]) => (await (await request(question, previous)).json()) as CopilotAnswer;
const text = (answer: CopilotAnswer) => answer.parts.map((part) => part.text).join('');
const drivers = (answer: CopilotAnswer) => answer.evidence[0]!.rows.map((row) => row.driverId);

test('answers which drivers in a zone will miss their deadline', async () => {
  groq.replies = [
    plan({ what: 'drivers', zone: 'North Zone', punctuality: 'late' }),
    { answer: { answer: 'D1 is in the North Zone now and will be late with ORD-001.' } },
  ];
  const answer = await ask('Which drivers in North Zone will miss their deadline?');
  expect(answer.source).toBe('ai');
  expect(answer.parts).toEqual([{ text: 'Kabir Rao', driverId: 1 }, { text: ' is in the North Zone now and will be late with ORD-001.' }]);
  expect(answer.evidence).toEqual([{
    title: 'Drivers now in North Zone whose order will be late', total: 1,
    rows: [{ driverId: 1, text: expect.stringMatching(/^Kabir Rao: ORD-001, \d+ min late$/) }],
  }]);
});

test('the AI never sees a name', async () => {
  groq.replies = [plan({ what: 'drivers', driver: 'D2' }), { answer: { answer: 'D2 will arrive on time.' } }];
  expect(text(await ask('How is diya shetty doing?', ['Where is Kabir?']))).toBe('Diya Shetty will arrive on time.');
  expect(groq.asked[0]!.facts).toEqual({ question: 'How is D2 doing?', earlierQuestions: ['Where is D1 or D3?'] });
  for (const name of [...NAMES, 'Kabir', 'Shetty']) expect(JSON.stringify(groq.asked)).not.toContain(name);
});

test.each([
  ['a driver', 'D3 will be late.'],
  ['an order', 'D1 will be late with ORD-777.'],
  ['a number', 'D1 will be 999 min late.'],
  ['a number in words', 'All twelve drivers will be late.'],
  ['a name', 'Meera Iyer will be late.'],
])('an answer with %s that was not looked up is never shown', async (_, wrong) => {
  groq.replies = [plan({ what: 'drivers', punctuality: 'late' }), ...Array(3).fill({ answer: { answer: wrong } })];
  const answer = await ask('Who will be late?');
  expect(groq.asked).toHaveLength(4); // every model was tried
  expect(answer).toMatchObject({ source: 'rules', parts: [{ text: 'Drivers whose order will be late: 1.' }] });
  expect(drivers(answer)).toEqual([1]);
});

test('the lookups filter and count correctly', async () => {
  const look = async (query: Partial<Lookup> & Pick<Lookup, 'what'>) => {
    await server.pool.query('DELETE FROM ai_calls');
    groq.replies = [plan(query)]; // no second answer, so our own summary comes back
    return ask('Anything');
  };
  expect(drivers(await look({ what: 'drivers', driverStatus: 'free' }))).toEqual([3]);
  expect(drivers(await look({ what: 'drivers', driverStatus: 'no_signal' }))).toEqual([4]);
  expect(drivers(await look({ what: 'drivers', zone: 'North Zone', punctuality: 'on_time' }))).toEqual([2]);
  expect(drivers(await look({ what: 'orders', orderStatus: 'open' }))).toEqual([1, null, 2]); // by deadline
  expect(drivers(await look({ what: 'orders', zone: 'North Zone' }))).toEqual([]);
  expect(drivers(await look({ what: 'orders', dueWithinMinutes: 60 }))).toEqual([1, null]);
  const most = await look({ what: 'drivers', sortBy: 'most_delivered' });
  expect(text(most)).toBe('Drivers by orders delivered: 4.');
  expect(groq.asked.at(-1)!.facts.results[0]).toMatchObject({ total: 4, sharingFirstPlace: 4 });
  expect((await look({ what: 'orders', orderStatus: 'waiting' })).evidence[0]!.rows).toEqual([
    { driverId: null, text: 'ORD-003: waiting for a driver, due in 57 min' },
  ]);
  expect(text(await look({ what: 'zones', zone: 'East Zone' }))).toBe('East Zone: 1 free, 0 busy; 1 orders waiting, 2 active.');
  expect(text(await look({ what: 'shift' }))).toBe(
    '3 orders: 0 delivered (0 late), 2 with a driver, 1 waiting; 1 open orders will be late.',
  );
  expect(drivers(await look({ what: 'best_drivers', order: 'ORD-003' }))).toEqual([3]);
  expect((await look({ what: 'best_drivers' })).evidence[0]).toMatchObject({ title: 'Best drivers for ORD-003', total: 1 }); // due first
  expect((await look({ what: 'best_drivers', order: 'ORD-001' })).evidence[0]!.total).toBe(0); // it already has a driver
});

test('ready-made questions work without AI, and others say what is wrong', async () => {
  const answer = await ask('Which drivers will miss their deadline?');
  expect(answer).toMatchObject({ source: 'rules', evidence: [{ total: 1 }] });
  expect(drivers(answer)).toEqual([1]);
  expect(text(await ask('Who is the fastest?'))).toMatch(/AI is not available/);

  groq.replies = [{ answer: { lookups: [], problem: 'change' } }];
  const refused = await ask('Assign ORD-003 to Kabir Khan');
  expect(refused).toMatchObject({ evidence: [], parts: [{ text: expect.stringMatching(/only look things up/) }] });
  const { rows } = await server.pool.query(`SELECT status FROM orders WHERE code = 'ORD-003'`);
  expect(rows).toEqual([{ status: 'created' }]);
});

test('questions need a login and some text', async () => {
  expect((await request('How is the shift going?', [], '')).status).toBe(401);
  expect((await request('   ')).status).toBe(400);
  expect((await request('x'.repeat(301))).status).toBe(400);
});

test('checks and names treat text literally', () => {
  const names = new Map([[1, 'Kabir Rao']]);
  const facts = JSON.stringify({ time: '9:26 am', rows: [{ driver: 'D1', order: 'ORD-012', km: 4.5 }] });
  expect(() => checkAnswer('At 09:26, D1 has ORD-012 and drove 4.5 km.', facts, names)).not.toThrow();
  expect(() => checkAnswer('D1 has 12 orders.', facts, names)).toThrow(); // the 12 of ORD-012 does not count
  expect(hideNames('Kabir, KABIR RAO and Kabirs', names)).toBe('D1, D1 and Kabirs');
});

test('a cancelled order is counted, but never as late', async () => {
  const { rows } = await server.pool.query<{ id: number }>(`SELECT id FROM orders WHERE code = 'ORD-001'`);
  expect((await post(`${server.url}/api/orders/${rows[0]!.id}/cancel`, {}, cookie)).status).toBe(200);
  groq.replies = [plan({ what: 'shift' }), { status: 503 }, { status: 503 }, { status: 503 }];
  const totals = (await (await request('How many orders were cancelled?')).json()) as CopilotAnswer;
  expect(totals.parts[0]!.text).toBe('3 orders: 0 delivered (0 late), 1 with a driver, 1 waiting, 1 cancelled; 0 open orders will be late.');
});
