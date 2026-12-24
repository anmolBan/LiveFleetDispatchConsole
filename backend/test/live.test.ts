import { distanceM, type DriverAction, type Fix, type Leg, type LiveEvent, type LonLat, type Snapshot, type TickMessage, type ToDispatcher, type ToSimulator } from '@fleet/shared';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { WebSocket } from 'ws';
import { Connection } from '../../simulator/src/connection.ts';
import { createOrders, login, post, sendTick, sessionCookie, SIMULATOR_KEY, START, startServer, startShift, tester, type TestServer } from './helpers.ts';

let server: TestServer;
let simulator: Connection;
let cookie: string;
let second: number;

beforeAll(async () => {
  server = await startServer('live');
  cookie = sessionCookie(await login(server, tester.username, tester.password));
});
afterAll(async () => {
  simulator?.close();
  await server?.close();
});
beforeEach(async () => {
  simulator?.close();
  simulator = await startShift(server, 5);
  second = 0;
});

/** Plays one step of the simulated clock and returns everything the backend answered. */
async function tick(content: Partial<TickMessage> = {}, seconds = 1) {
  second += seconds;
  return sendTick(simulator, second, content);
}

/** Plays seconds until the simulator has heard as many of these messages. They come through Redis, so a moment later. */
async function hear(type: ToSimulator['type'], count = 1) {
  const heard: ToSimulator[] = [];
  await expect.poll(async () => {
    heard.push(...(await tick()).messages.filter((message) => message.type === type));
    return heard.length;
  }).toBe(count);
  return heard;
}

async function assign(orderId: number, driverId: number) {
  const response = await post(`${server.url}/api/orders/${orderId}/assign`, { driverId }, cookie);
  return { status: response.status, body: (await response.json()) as { assignmentId: number; code?: string } };
}

const HERE: LonLat = [77.6, 12.97];
type Part = { type: 'accept' | 'reject'; assignmentId: number } | { type: 'picked_up' | 'delivered' | 'give_back'; orderId: number };
const action = (driverId: number, part: Part, actionId: string = crypto.randomUUID()): DriverAction => ({
  actionId, driverId, at: START + (second + 1) * 1000, position: HERE, odometerM: 0, ...part,
});
const fix = (driverId: number, at: number, position: LonLat, accuracyM = 5): Fix => ({
  driverId, at: START + at * 1000, position, accuracyM, heading: 0, speedMps: 0, odometerM: 0,
});

const snapshot = async () => (await (await fetch(`${server.url}/api/snapshot`, { headers: { cookie } })).json()) as Snapshot;
const orderNow = async (id: number) => (await snapshot()).orders.find((order) => order.id === id)!;

async function watch(after: number) {
  const socket = new WebSocket(`${server.url.replace('http', 'ws')}/api/live?after=${after}`, { headers: { cookie } });
  const messages: ToDispatcher[] = [];
  socket.on('message', (data) => messages.push(JSON.parse(String(data)) as ToDispatcher));
  await new Promise((resolve, reject) => socket.once('open', resolve).once('error', reject));
  const events = () => messages.filter((m): m is LiveEvent => m.type === 'event');
  return { socket, messages, events };
}

test('an order goes from created to delivered', async () => {
  const { messages } = await tick({
    orders: [{ code: 'FULL', pickup: [77.6063, 12.9756], pickupName: 'A', dropoff: [77.6408, 12.9784], dropoffName: 'B', deadline: START + 3_600_000 }],
  });
  expect(messages.map((m) => m.type)).toEqual(['ack']);
  const order = (await snapshot()).orders.find((o) => o.code === 'FULL')!;
  expect(order).toMatchObject({ status: 'created', zoneName: 'East Zone' });

  const { body } = await assign(order.id, 1);
  expect(await hear('offer')).toMatchObject([{ offer: { driverId: 1, orderId: order.id } }]);
  const accepted = await tick({ actions: [action(1, { type: 'accept', assignmentId: body.assignmentId })] });
  expect(accepted.results[0]).toMatchObject({ ok: true, job: { orderId: order.id, legs: [{}, {}] } });
  const afterAccept = await orderNow(order.id);
  expect(afterAccept).toMatchObject({ status: 'assigned', assignmentStatus: 'accepted', driverId: 1 });
  expect(Date.parse(afterAccept.eta!)).toBeGreaterThan(START);

  // Delivering before picking up is refused
  const early = await tick({ actions: [action(1, { type: 'delivered', orderId: order.id })] });
  expect(early.results[0]).toMatchObject({ ok: false, code: 'WRONG_STATUS' });

  await tick({ actions: [action(1, { type: 'picked_up', orderId: order.id })] });
  expect(await orderNow(order.id)).toMatchObject({ status: 'picked_up' });
  await tick({ actions: [action(1, { type: 'delivered', orderId: order.id })] });
  expect(await orderNow(order.id)).toMatchObject({ status: 'delivered', assignmentStatus: 'completed', driverId: 1 });

  // The driver is free again
  const [next] = await createOrders(server, 'NEXT-', 1);
  expect((await assign(next!, 1)).status).toBe(201);
});

test('an offer expires after 30 seconds and cannot be accepted late', async () => {
  const [orderId] = await createOrders(server, 'EXPIRE-', 1);
  const { body } = await assign(orderId!, 1);

  await tick({}, 29);
  expect(await orderNow(orderId!)).toMatchObject({ status: 'assigned', assignmentStatus: 'offered' });
  const late = await tick({ actions: [action(1, { type: 'accept', assignmentId: body.assignmentId })] });
  expect(late.results[0]).toMatchObject({ ok: false, code: 'OFFER_CLOSED' });
  expect(await orderNow(orderId!)).toMatchObject({ status: 'created', driverId: null });
  expect((await assign(orderId!, 2)).status).toBe(201);
});

test('a rejected order can be given to someone else', async () => {
  const [orderId] = await createOrders(server, 'REJECT-', 1);
  const { body } = await assign(orderId!, 1);
  await tick({ actions: [action(1, { type: 'reject', assignmentId: body.assignmentId })] });
  expect(await orderNow(orderId!)).toMatchObject({ status: 'created', driverId: null });
  expect((await assign(orderId!, 1)).status).toBe(201);
});

const cancel = (orderId: number, as = cookie) => post(`${server.url}/api/orders/${orderId}/cancel`, {}, as);

/** Offers an order to a driver who accepts it at once. */
async function accept(orderId: number, driverId: number) {
  const { body } = await assign(orderId, driverId);
  const { results } = await tick({ actions: [action(driverId, { type: 'accept', assignmentId: body.assignmentId })] });
  const [result] = results;
  if (!result?.ok || !result.job) throw new Error('The driver could not accept');
  return result.job.legs;
}

test('a dispatcher can cancel an order until it is picked up, and its driver stops', async () => {
  const [waiting, offered, onTheWay, inVehicle] = await createOrders(server, 'CANCEL-', 4);
  await assign(offered!, 1);
  await accept(onTheWay!, 2);
  await accept(inVehicle!, 3);
  await tick({ actions: [action(3, { type: 'picked_up', orderId: inVehicle! })] });

  expect((await cancel(waiting!, '')).status).toBe(401);
  for (const id of [waiting!, offered!, onTheWay!]) {
    expect((await cancel(id)).status).toBe(200);
    expect(await orderNow(id)).toMatchObject({ status: 'cancelled', driverId: null, eta: null });
  }
  expect(await hear('order_cancelled', 2)).toEqual([
    { type: 'order_cancelled', driverId: 1, orderId: offered }, { type: 'order_cancelled', driverId: 2, orderId: onTheWay },
  ]);

  const tooLate = await cancel(inVehicle!);
  expect([tooLate.status, (await tooLate.json()).code]).toEqual([409, 'ALREADY_PICKED_UP']);
  expect((await cancel(waiting!)).status).toBe(409);
  expect((await cancel(999_999)).status).toBe(404);

  // The order is over, but its drivers are free again
  expect((await assign(onTheWay!, 4)).status).toBe(409);
  const [next] = await createOrders(server, 'AFTER-', 1);
  expect((await assign(next!, 2)).status).toBe(201);
  const late = await tick({ actions: [action(2, { type: 'picked_up', orderId: onTheWay! })] });
  expect(late.results[0]).toMatchObject({ ok: false, code: 'NOT_YOUR_ORDER' });
});

test('an order given back waits for another driver, even if the tap is sent twice', async () => {
  const [orderId] = await createOrders(server, 'RETURN-', 1);
  await accept(orderId!, 1);
  const giveBack = action(1, { type: 'give_back', orderId: orderId! });
  const { results } = await tick({ actions: [giveBack, giveBack] });
  expect(results).toMatchObject([{ ok: true, job: null }, { ok: true, job: null }]);
  expect(await orderNow(orderId!)).toMatchObject({ status: 'created', driverId: null, eta: null });
  await accept(orderId!, 2);
  await tick({ actions: [action(2, { type: 'picked_up', orderId: orderId! })] });
  const tooLate = await tick({ actions: [action(2, { type: 'give_back', orderId: orderId! })] });
  expect(tooLate.results[0]).toMatchObject({ ok: false, code: 'WRONG_STATUS' });
});

test('cancelling while the driver accepts ends in one clear result', async () => {
  for (const id of await createOrders(server, 'RACE-', 15)) {
    const { body } = await assign(id, 1);
    const [response, { results }] = await Promise.all([
      cancel(id), tick({ actions: [action(1, { type: 'accept', assignmentId: body.assignmentId })] }),
    ]);
    expect(response.status).toBe(200); // cancelling works before and after accepting
    if (!results[0]!.ok) expect(results[0]).toMatchObject({ code: 'OFFER_CLOSED' });
    expect(await orderNow(id)).toMatchObject({ status: 'cancelled', driverId: null });
  }
});

test('the arrival time follows how far the driver has really come', async () => {
  const [orderId] = await createOrders(server, 'ETA-', 1);
  const [toPickup, toDropoff] = await accept(orderId!, 1);
  const eta = async () => Date.parse((await orderNow(orderId!)).eta!);
  const drive = (metres: number, seconds: number) => {
    const at = START + (second + seconds) * 1000;
    return tick({ fixes: [{ ...fix(1, 0, HERE), at, odometerM: metres }] }, seconds);
  };
  const length = (leg: Leg) => leg.points.slice(1).reduce((sum, point, i) => sum + distanceM(leg.points[i]!, point), 0);
  const planned = await eta();

  await drive(0, 300); // five minutes in a jam
  expect(await eta() - planned).toBe(300_000);
  await drive(length(toPickup!), 10); // at the pickup, earlier than it looked in the jam
  await drive(length(toPickup!), 10);
  expect(await eta()).toBeLessThanOrEqual(planned + 300_000);

  // Ten minutes later the driver still waits there, so the whole way to the drop-off is still ahead
  await drive(length(toPickup!), 600);
  const wayLeft = toDropoff!.seconds.at(-1)! * 1000;
  expect(Math.abs((await eta()) - (START + second * 1000 + wayLeft))).toBeLessThan(30_000);

  // Small differences are not worth an event
  const { lastSeq } = await snapshot();
  await drive(length(toPickup!), 10);
  expect((await snapshot()).lastSeq).toBe(lastSeq);
});

test('sending the same action twice counts once, and other drivers cannot use it', async () => {
  const [orderId] = await createOrders(server, 'TWICE-', 1);
  const { body } = await assign(orderId!, 1);
  const accept = action(1, { type: 'accept', assignmentId: body.assignmentId });
  const { results } = await tick({ actions: [action(2, { type: 'accept', assignmentId: body.assignmentId }), accept, accept] });
  expect(results.map((r) => r.ok)).toEqual([false, true, true]);
  const { rows } = await server.pool.query(`SELECT 1 FROM events WHERE order_id = $1 AND type = 'offer_accepted'`, [orderId]);
  expect(rows).toHaveLength(1);
});

test('a dispatcher who reconnects gets every missed event once, in order', async () => {
  const start = (await snapshot()).lastSeq;
  const steady = await watch(start);
  const flaky = await watch(start);
  const orders = await createOrders(server, 'EVENTS-', 5);

  await assign(orders[0]!, 1);
  await assign(orders[1]!, 2);
  await expect.poll(() => flaky.events().length).toBe(2);
  flaky.socket.terminate();
  await assign(orders[2]!, 3);
  await tick({}, 30); // the three offers expire while this dispatcher is away
  await expect.poll(() => steady.events().length).toBe(6);

  const back = await watch(flaky.events().at(-1)!.seq);
  await assign(orders[3]!, 4);
  await expect.poll(() => steady.events().length).toBe(7);
  await expect.poll(() => back.events().length).toBe(5);

  const seen = [...flaky.events(), ...back.events()].map((event) => event.seq);
  expect(seen).toEqual(Array.from({ length: 7 }, (_, i) => start + 1 + i));
  expect(steady.events().map((event) => event.seq)).toEqual(seen);
  steady.socket.terminate();
  back.socket.terminate();
});

test('bad GPS readings are kept but never shown', async () => {
  const live = await watch((await snapshot()).lastSeq);
  const good: LonLat = [77.6, 12.97];
  await tick({ fixes: [fix(1, 1, good)] });
  await tick({ fixes: [fix(1, 2, [77.62, 12.97])] }); // 2 km in one second
  await tick({ fixes: [fix(1, 3, [77.6001, 12.97], 500)] }); // admits to being 500 m off
  await tick({ fixes: [fix(1, 4, [77.6002, 12.97]), fix(1, 1, good)] }); // the second one is a repeat

  const shown = () => live.messages.flatMap((m) => (m.type === 'positions' ? m.drivers : [])).map((d) => d.position[0]);
  await expect.poll(() => shown().at(-1)).toBe(77.6002);
  expect(shown()).not.toContain(77.62);
  expect(shown()).not.toContain(77.6001);

  const { rows } = await server.pool.query<{ is_valid: boolean }>(
    'SELECT h.is_valid FROM location_history h JOIN current_run r ON r.id = h.run_id WHERE driver_id = 1 ORDER BY recorded_at',
  );
  expect(rows.map((row) => row.is_valid)).toEqual([true, false, false, true]);

  const track = await (await fetch(`${server.url}/api/drivers/1/track`, { headers: { cookie } })).json();
  expect(track).toEqual({ route: [], trail: [good, [77.6002, 12.97]] });
  live.socket.terminate();
});

test('a new simulator hears nothing from the shift it replaces', async () => {
  const old = await startShift(server, 5, { policy: 'nearest' });
  const order = { code: 'LATE', pickup: HERE, pickupName: 'A', dropoff: HERE, dropoffName: 'B', deadline: START + 3_600_000 };
  const tx = await server.pool.connect();
  await tx.query('BEGIN; LOCK TABLE assignments IN EXCLUSIVE MODE'); // the old shift gets stuck while it offers the order
  old.send({ type: 'tick', tick: 1, now: START + 1000, sentAt: Date.now(), fixes: [], actions: [], routes: [], orders: [order] });
  const stuck = `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
  await expect.poll(async () => (await server.pool.query(stuck)).rowCount).toBe(1);

  const opening = Connection.open(server.simulatorUrl, SIMULATOR_KEY);
  await expect(old.receive()).rejects.toThrow('another simulation was started');
  simulator = await opening;
  simulator.send({
    type: 'start', scenario: 'test', policy: 'manual', seed: 1, speed: 1, now: START, allowDriverApps: true,
    drivers: [{ id: 1, name: 'Driver 1', vehicle: 'bike', position: HERE }],
  });
  await tx.query('COMMIT');
  tx.release();
  expect((await simulator.receive()).type).toBe('started');
});

test('live connections need a login or the simulator key', async () => {
  const refused = (url: string, headers: Record<string, string>) =>
    new Promise((resolve) => {
      const socket = new WebSocket(url, { headers });
      socket.on('open', () => resolve('open')).on('error', (error) => resolve(error.message));
    });
  expect(await refused(`${server.url.replace('http', 'ws')}/api/live?after=0`, {})).toContain('401');
  expect(await refused(server.simulatorUrl, {})).toContain('401');
  expect(await refused(server.simulatorUrl, { authorization: 'Bearer wrong' })).toContain('401');
});
