import type { DriverAction, Fix, Incident, LonLat, NewOrder, OrderView, Snapshot } from '@fleet/shared';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import type { Connection } from '../../simulator/src/connection.ts';
import { DriverSession, type DriverView } from '../../web/lib/driver-session.ts';
import { incidentFacts, readByKeywords } from '../src/incident-notes.ts';
import { startFakeGroq, type FakeGroq } from './fake-groq.ts';
import { login, post, sendTick, sessionCookie, START, startServer, startShift, tester, type TestServer } from './helpers.ts';

// Everybody drives from MG Road to Indiranagar, except driver 3, who drives in the south
const MG_ROAD: LonLat = [77.6063, 12.9756];
const INDIRANAGAR: LonLat = [77.6408, 12.9784];
const JAYANAGAR: LonLat = [77.5838, 12.9299];
const HSR: LonLat = [77.6387, 12.9116];
const KORAMANGALA: LonLat = [77.6245, 12.9352];

let groq: FakeGroq;
let server: TestServer;
let simulator: Connection | undefined;
let cookie: string;
let second: number;
let session: DriverSession | undefined;

beforeAll(async () => {
  groq = await startFakeGroq();
  server = await startServer('incidents', groq.url);
  cookie = sessionCookie(await login(server, tester.username, tester.password));
});
afterAll(async () => {
  session?.stop();
  simulator?.close();
  await server?.close();
  groq?.close();
});

const starts = [MG_ROAD, MG_ROAD, JAYANAGAR, MG_ROAD];
beforeEach(async () => {
  groq.replies = [];
  groq.asked = [];
  await server.pool.query('DELETE FROM ai_calls');
  session?.stop();
  simulator?.close();
  simulator = await startShift(server, 4, { drivers: starts.map((position, i) => ({ id: i + 1, name: `Driver ${i + 1}`, vehicle: 'bike', position })) });
  second = 0;
  const orders = [0, 1, 2].map((i): NewOrder => ({
    code: `ORD-00${i + 1}`, pickup: starts[i]!, pickupName: 'A', dropoff: i === 2 ? HSR : INDIRANAGAR, dropoffName: 'B', deadline: START + 60 * 60_000,
  }));
  await tick(1, { orders });
  const offers = [];
  for (const order of (await snapshot()).orders) {
    offers.push(await (await post(`${server.url}/api/orders/${order.id}/assign`, { driverId: offers.length + 1 }, cookie)).json());
  }
  await tick(1, {
    actions: offers.map(({ assignmentId, driverId }): DriverAction => ({
      actionId: crypto.randomUUID(), driverId, at: START + 2000, position: starts[driverId - 1]!, odometerM: 0, type: 'accept', assignmentId,
    })),
  });
  session = await drive(1);
});

const tick = (seconds = 1, content = {}) => sendTick(simulator!, (second += seconds), content);
const snapshot = async () => (await (await fetch(`${server.url}/api/snapshot`, { headers: { cookie } })).json()) as Snapshot;
const orders = async () => new Map((await snapshot()).orders.map((order) => [order.code, order]));
const fix = (driverId: number, position: LonLat, at: number): Fix => ({
  driverId, at: START + at * 1000, position, accuracyM: 5, heading: 0, speedMps: 0, odometerM: 0,
});

/** Opens the real driver app, without its screen. */
async function drive(driverId: number): Promise<DriverSession> {
  let view = {} as DriverView;
  const created = new DriverSession(`${server.url.replace('http', 'ws')}/api/driver-app/drivers/${driverId}/live`, driverId, (now) => (view = now));
  await expect.poll(() => view.connection).toBe('online');
  return created;
}

async function report(note: string | Blob, options: { action?: string; from?: DriverSession } = {}): Promise<Response> {
  const url = `${server.url}/api${(options.from ?? session!).notesPath(options.action ?? crypto.randomUUID())}`;
  if (typeof note === 'string') return post(url, { text: note });
  return fetch(url, { method: 'POST', headers: { 'content-type': note.type }, body: note });
}
const reported = async (note: string | Blob) => {
  const response = await report(note);
  expect(response.status).toBe(201);
  return (await response.json()) as Incident;
};
const understood = (note: { isReport?: boolean; type: string; place?: string; placeWords?: string; delayMinutes?: number; delayWords?: string }) =>
  ({ answer: { isReport: true, place: null, placeWords: null, delayMinutes: null, delayWords: null, ...note } });
const later = (after: OrderView, before: OrderView) => Math.round((Date.parse(after.eta!) - Date.parse(before.eta!)) / 60_000);

test('a voice note becomes an incident and delays every order whose route passes it', async () => {
  const before = await orders();
  groq.replies = [
    { answer: { text: ' Accident on MG Road, about 20 minutes. ', segments: [{ avg_logprob: -0.15 }] } },
    understood({ type: 'accident', place: 'MG Road', placeWords: 'MG Road', delayMinutes: 20, delayWords: '20 minutes' }),
  ];
  const incident = await reported(new Blob(['sound'], { type: 'audio/webm;codecs=opus' }));
  expect(incident).toMatchObject({
    type: 'accident', place: 'MG Road', delayMinutes: 20, delayEstimated: false, driverId: 1, source: 'voice', status: 'active',
    transcript: 'Accident on MG Road, about 20 minutes.',
  });
  expect(groq.asked[0]!.facts).toEqual({ file: 'note.webm', sound: 'sound' });

  const after = await orders();
  for (const code of ['ORD-001', 'ORD-002']) {
    expect(later(after.get(code)!, before.get(code)!)).toBe(20);
    expect(after.get(code)).toMatchObject({ delayMinutes: 20, incidentIds: [incident.id] });
  }
  expect(after.get('ORD-003')).toEqual(before.get('ORD-003')); // far away in the south
  expect((await snapshot()).incidents).toEqual([incident]);
});

test('an open dispatcher page hears about the incident and the new arrival times', async () => {
  const { lastSeq } = await snapshot();
  const socket = new WebSocket(`${server.url.replace('http', 'ws')}/api/live?after=${lastSeq}`, { headers: { cookie } } as never);
  const events: { name: string; incident: Incident | null; order: OrderView | null }[] = [];
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(String(data));
    if (message.type === 'event') events.push(message);
  };
  await reported('Jam here, 25 min');
  await expect.poll(() => events.map(({ name }) => name)).toEqual(['incident_reported', 'eta_changed', 'eta_changed']);
  expect(events[0]!.incident).toMatchObject({ type: 'traffic', delayMinutes: 25 });
  expect(events[1]!.order).toMatchObject({ code: 'ORD-001', delayMinutes: 25 });
  socket.close();
});

test('a breakdown delays only the driver who has it', async () => {
  const incident = await reported('I have a puncture'); // the AI is off, so keywords are used
  expect(incident).toMatchObject({ type: 'breakdown', delayMinutes: 30, delayEstimated: true, radiusM: 0 });
  const after = await orders();
  expect([...after.values()].map((order) => order.delayMinutes)).toEqual([30, 0, 0]);
});

test('solving an incident takes its delay away again, and only a dispatcher can do it', async () => {
  const before = await orders();
  const { id } = await reported('Traffic jam, 15 minutes');
  const resolve = (as: string) => post(`${server.url}/api/incidents/${id}/resolve`, {}, as);
  expect((await resolve('')).status).toBe(401);
  expect((await resolve(cookie)).status).toBe(200);
  expect(await orders()).toEqual(before);
  expect((await snapshot()).incidents).toEqual([]);
  expect((await resolve(cookie)).status).toBe(409);
});

test('two reports about the same jam do not add up', async () => {
  const before = await orders();
  await reported('Traffic jam, 15 minutes');
  await reported('Big traffic jam, 25 minutes');
  const after = await orders();
  expect(later(after.get('ORD-002')!, before.get('ORD-002')!)).toBe(25);
  expect(after.get('ORD-002')!.incidentIds).toHaveLength(2);
});

test('an order is no longer delayed once its driver is past the incident', async () => {
  await reported('Road closed, 15 minutes');
  expect((await orders()).get('ORD-002')!.delayMinutes).toBe(15);
  await tick(600, { fixes: [fix(2, INDIRANAGAR, second + 600)] });
  await expect.poll(async () => {
    await tick(10);
    return (await orders()).get('ORD-002');
  }).toMatchObject({ delayMinutes: 0, incidentIds: [] });
});

test('an incident ends by itself after an hour', async () => {
  await reported('Traffic jam, 15 minutes');
  await tick(3598);
  expect((await snapshot()).incidents).toHaveLength(1);
  await expect.poll(async () => {
    await tick(1);
    return (await snapshot()).incidents;
  }).toEqual([]);
  expect((await orders()).get('ORD-001')!.delayMinutes).toBe(0);
});

test('an order accepted later is delayed by an incident on its way', async () => {
  await reported('Accident, 20 minutes');
  await tick(1, { orders: [{ code: 'ORD-004', pickup: MG_ROAD, pickupName: 'A', dropoff: INDIRANAGAR, dropoffName: 'B', deadline: START + 60 * 60_000 }] });
  const { id } = (await orders()).get('ORD-004')!;
  const { assignmentId } = await (await post(`${server.url}/api/orders/${id}/assign`, { driverId: 4 }, cookie)).json();
  await tick(1, { actions: [{ actionId: crypto.randomUUID(), driverId: 4, at: START + 4000, position: MG_ROAD, odometerM: 0, type: 'accept', assignmentId }] });
  expect((await orders()).get('ORD-004')).toMatchObject({ status: 'assigned', delayMinutes: 20 });
});

test('the same note sent twice is one incident', async () => {
  const action = crypto.randomUUID();
  const responses = await Promise.all([report('Traffic jam', { action }), report('Traffic jam', { action })]);
  const [first, repeated] = await Promise.all(responses.map((response) => response.json()));
  expect(repeated).toEqual(first);
  expect((await snapshot()).incidents).toHaveLength(1);
});

test('what the AI cannot find in the note counts as not said', async () => {
  groq.replies = [understood({ type: 'traffic', place: 'Hebbal', placeWords: 'near Hebbal', delayMinutes: 45, delayWords: '45 minutes' })];
  expect(await reported('Everything is stuck')).toMatchObject({ type: 'traffic', place: 'MG Road', delayMinutes: 10, delayEstimated: true });
});

test('noise that speech recognition turned into words is refused', async () => {
  groq.replies = [{ answer: { text: 'Places in the places in the', segments: [{ avg_logprob: -0.3 }] } }, understood({ isReport: false, type: 'other' })];
  const response = await report(new Blob(['sound'], { type: 'audio/webm' }));
  expect([response.status, (await response.json()).code]).toEqual([422, 'NOT_UNDERSTOOD']);
  expect((await snapshot()).incidents).toEqual([]);
});

test('silence, a speech service that is down, and a tab that no longer drives are refused', async () => {
  const sound = new Blob(['sound'], { type: 'audio/webm' });
  groq.replies = [{ answer: { text: 'Thank you.', segments: [{ avg_logprob: -1.05 }] } }];
  const silence = await report(sound);
  expect([silence.status, (await silence.json()).code]).toEqual([422, 'NOTHING_HEARD']);

  groq.replies = [{ status: 500 }, { status: 500 }];
  expect((await report(sound)).status).toBe(503);
  const oldTab = session!;
  session = await drive(1);
  expect((await report('Traffic jam', { from: oldTab })).status).toBe(409);
  oldTab.stop();
  expect((await snapshot()).incidents).toEqual([]);
});

test('a problem named far away is placed there, and one nearby is placed where the driver is', () => {
  const note = { type: 'road_closed', delayMinutes: null } as const;
  expect(incidentFacts({ ...note, place: 'Koramangala' }, MG_ROAD)).toMatchObject({ place: 'Koramangala', position: KORAMANGALA, onSpot: false });
  const nearby: LonLat = [77.61, 12.972];
  expect(incidentFacts({ ...note, place: 'MG Road' }, nearby)).toMatchObject({ place: 'Near MG Road', position: nearby, onSpot: true });
});

test('keywords understand plain notes', () => {
  expect(readByKeywords('Accident near HSR Layout, half an hour')).toEqual({ type: 'accident', place: 'HSR Layout', delayMinutes: 30 });
  expect(readByKeywords('Customer not answering')).toEqual({ type: 'customer', place: null, delayMinutes: null });
  expect(readByKeywords('Road is blocked at Hebbal for 2 hours')).toEqual({ type: 'road_closed', place: 'Hebbal', delayMinutes: 120 });
});
