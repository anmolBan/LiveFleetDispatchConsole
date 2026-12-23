import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Fix, LonLat, NewOrder, Suggestions } from '@fleet/shared';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import type { Connection } from '../../simulator/src/connection.ts';
import { login, post, sendTick, sessionCookie, START, startServer, startShift, tester, type TestServer } from './helpers.ts';

const MG_ROAD: LonLat = [77.6063, 12.9756];
const INDIRANAGAR: LonLat = [77.6408, 12.9784];
const JAYANAGAR: LonLat = [77.5838, 12.9299];
const TWO_HOURS = 7200;

/** Stands in for Groq. Each model answers whatever the test wants. */
type Reply = { status?: number; drivers?: { driverId: number; reason: string }[] };
let replies: Reply[] = [];
let asked: { model: string; facts: { freeDrivers: { driverId: number }[] } }[] = [];
let groq: Server;
let server: TestServer;
let simulator: Connection | undefined;
let cookie: string;

beforeAll(async () => {
  groq = createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    const { model, messages } = JSON.parse(text);
    asked.push({ model, facts: JSON.parse(messages[1].content) });
    const { status = 200, drivers } = replies.shift() ?? { status: 503 };
    response.writeHead(status, { 'content-type': 'application/json', 'retry-after': '1' });
    response.end(JSON.stringify(status === 200 ? { choices: [{ message: { content: JSON.stringify({ drivers }) } }] } : { error: { message: 'no' } }));
  });
  await new Promise<void>((done) => groq.listen(0, '127.0.0.1', done));
  server = await startServer('suggestions', `http://127.0.0.1:${(groq.address() as AddressInfo).port}`);
  cookie = sessionCookie(await login(server, tester.username, tester.password));
});
afterAll(async () => {
  simulator?.close();
  await server?.close();
  groq?.close();
});
beforeEach(async () => {
  replies = [];
  asked = [];
  await server.pool.query('DELETE FROM ai_calls');
  simulator?.close();
  // Driver 1 waits at the pickup, 2 is 3 km east, 3 is 6 km south, 4 is close to driver 3
  simulator = await startShift(server, 4);
  await sendTick(simulator, 1, { fixes: [fix(1, MG_ROAD), fix(2, INDIRANAGAR), fix(3, JAYANAGAR), fix(4, [77.5848, 12.9309])] });
});

const fix = (driverId: number, position: LonLat, second = 1): Fix => ({
  driverId, at: START + second * 1000, position, accuracyM: 5, heading: 0, speedMps: 0, odometerM: 0,
});
const order = (code: string, pickup: LonLat, seconds = TWO_HOURS): NewOrder => ({
  code, pickup, pickupName: 'A', dropoff: [77.62, 12.96], dropoffName: 'B', deadline: START + seconds * 1000,
});
async function addOrders(second: number, ...orders: NewOrder[]): Promise<number> {
  await sendTick(simulator!, second, { orders });
  const { rows } = await server.pool.query('SELECT id FROM orders WHERE code = $1 ORDER BY id DESC LIMIT 1', [orders[0]!.code]);
  return rows[0].id;
}
const request = (id: number, as = cookie) => post(`${server.url}/api/orders/${id}/suggestions`, {}, as);
const suggest = async (id: number) => (await (await request(id)).json()) as Suggestions;
const ids = (suggestions: Suggestions) => suggestions.drivers.map((driver) => driver.driverId);

test('without AI the formula suggests the three quickest drivers, with reasons', async () => {
  const id = await addOrders(2, order('ORD-1', MG_ROAD));
  const suggestions = await suggest(id);
  expect(suggestions.source).toBe('score');
  expect(ids(suggestions).slice(0, 2)).toEqual([1, 2]);
  expect(suggestions.drivers).toHaveLength(3);
  expect(suggestions.drivers[0]!.reasons).toEqual([
    'Less than a minute from the pickup (0 km), the quickest free driver',
    expect.stringMatching(/^Arrives 1\d\d min before the deadline$/),
  ]);
  const { rows } = await server.pool.query('SELECT source, candidates FROM suggestions WHERE order_id = $1', [id]);
  expect(rows).toEqual([{ source: 'score', candidates: suggestions.drivers }]);
});

test('only drivers who can take the order are suggested', async () => {
  const id = await addOrders(2, order('ORD-1', MG_ROAD), order('ORD-2', JAYANAGAR));
  // Driver 1 is offered the order and lets it expire, and driver 4 sends nothing for over a minute
  await post(`${server.url}/api/orders/${id}/assign`, { driverId: 1 }, cookie);
  expect((await request(id)).status).toBe(409);
  await sendTick(simulator!, 100, { fixes: [fix(1, MG_ROAD, 100), fix(2, INDIRANAGAR, 100), fix(3, JAYANAGAR, 100)] });
  expect(ids(await suggest(id)).sort()).toEqual([2, 3]);
  // Driver 2 becomes busy with the other order
  const { rows } = await server.pool.query(`SELECT max(id) AS id FROM orders WHERE code = 'ORD-2'`);
  await post(`${server.url}/api/orders/${rows[0].id}/assign`, { driverId: 2 }, cookie);
  asked = [];
  expect(await suggest(id)).toMatchObject({ source: 'score', drivers: [{ driverId: 3 }] });
  expect(asked).toEqual([]); // nothing to choose from, so the AI is not asked
});

test('a driver that another order needs more is not the first choice', async () => {
  // Driver 3 is the quickest for ORD-1, driver 1 is a little farther, and driver 4 is out of reach
  await sendTick(simulator!, 100, { fixes: [fix(1, MG_ROAD, 100), fix(2, INDIRANAGAR, 100), fix(3, JAYANAGAR, 100)] });
  const id = await addOrders(101, order('ORD-1', [77.5946, 12.9507]));
  expect(ids(await suggest(id))).toEqual([3, 1, 2]);

  await addOrders(102, order('ORD-2', JAYANAGAR)); // right where driver 3 is
  const { drivers } = await suggest(id);
  expect(drivers[0]!.driverId).toBe(1);
  expect(drivers.find((driver) => driver.driverId === 3)!.reasons).toContainEqual(
    expect.stringMatching(/^Also the quickest for ORD-2, which would wait \d+ min longer$/),
  );
});

test('a driver who would be late is marked', async () => {
  const id = await addOrders(2, order('ORD-1', MG_ROAD, 60));
  expect((await suggest(id)).drivers[0]!.reasons[1]).toMatch(/^Would be \d+ min late$/);
});

test('the AI ranks the drivers and its answer is saved', async () => {
  const id = await addOrders(2, order('ORD-1', MG_ROAD));
  replies = [{ drivers: [
    { driverId: 2, reason: 'Close enough and keeps others free.' },
    { driverId: 1, reason: 'Is 999 min away.' }, // an invented number
    { driverId: 3, reason: 'Slower than driver 1.' }, // dispatchers see names, not IDs
  ] }];
  const first = await suggest(id);
  expect(first).toMatchObject({
    source: 'ai',
    drivers: [{ driverId: 2, comment: 'Close enough and keeps others free.' }, { driverId: 1, comment: null }, { driverId: 3, comment: null }],
  });
  expect(first.drivers[1]!.reasons).toHaveLength(2); // our own facts stay
  expect(await suggest(id)).toEqual(first);
  expect(asked).toHaveLength(1);
});

test('answers that cannot be true and used-up models are skipped', async () => {
  const id = await addOrders(2, order('ORD-1', MG_ROAD));
  const good = [1, 2, 3].map((driverId) => ({ driverId, reason: 'Fine.' }));
  replies = [
    { drivers: [{ driverId: 1, reason: '' }, { driverId: 2, reason: '' }, { driverId: 77, reason: 'Does not exist' }] },
    { status: 429 },
    { drivers: good },
  ];
  expect(await suggest(id)).toMatchObject({ source: 'ai', drivers: [{ driverId: 1 }, { driverId: 2 }, { driverId: 3 }] });
  expect(new Set(asked.map(({ model }) => model)).size).toBe(3);

  // The used-up model is left alone, and when nothing answers the formula takes over
  await server.pool.query('DELETE FROM ai_calls');
  replies = [];
  expect((await suggest(id)).source).toBe('score');
  expect(asked).toHaveLength(5);
});

test('suggestions need a login and a waiting order', async () => {
  expect((await request(1, '')).status).toBe(401);
  expect((await request(999_999)).status).toBe(404);
});

test('a driver who did not answer is asked again after ten minutes', async () => {
  const id = await addOrders(2, order('ORD-1', MG_ROAD));
  await post(`${server.url}/api/orders/${id}/assign`, { driverId: 1 }, cookie);
  const at = (second: number) => sendTick(simulator!, second, { fixes: [fix(1, MG_ROAD, second), fix(2, INDIRANAGAR, second)] });
  await at(500);
  expect(ids(await suggest(id))).toEqual([2]);
  await at(1200);
  expect(ids(await suggest(id))).toEqual([1, 2]);
});

test('each automatic policy assigns in its own way', async () => {
  const offered = async (policy: 'nearest' | 'score' | 'ai') => {
    simulator?.close();
    simulator = await startShift(server, 3, { policy });
    const { messages } = await sendTick(simulator, 1, {
      fixes: [fix(1, MG_ROAD), fix(2, INDIRANAGAR), fix(3, JAYANAGAR)], orders: [order('ORD-1', MG_ROAD), order('ORD-2', MG_ROAD)],
    });
    return messages.flatMap((message) => (message.type === 'offer' ? [message.offer.driverId] : []));
  };
  expect(await offered('nearest')).toEqual([1, 2]);
  expect(asked).toHaveLength(0);
  expect(await offered('score')).toEqual([1, 2]);
  expect(asked).toHaveLength(0);

  // The limit per minute is used up at first. The clock waits, and the same model is asked again.
  replies = [
    { status: 429 },
    { drivers: [3, 1, 2].map((driverId) => ({ driverId, reason: 'Fine.' })) },
    { drivers: [2, 1].map((driverId) => ({ driverId, reason: 'Fine.' })) },
  ];
  expect(await offered('ai')).toEqual([3, 2]);
  expect(new Set(asked.map(({ model }) => model)).size).toBe(1);

  simulator!.send({ type: 'finish' });
  expect(await simulator!.receive()).toMatchObject({ summary: { orders: 2, delivered: 0, onTime: 0, choices: { ai: 2, formula: 0, noChoice: 0 } } });
});
