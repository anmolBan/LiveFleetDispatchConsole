import { timingSafeEqual } from 'node:crypto';
import websocket from '@fastify/websocket';
import { DRIVER_CLOSED } from '@fleet/shared';
import Fastify, { type FastifyInstance } from 'fastify';
import { z } from 'zod';
import { Ai } from './ai.ts';
import { assignOrder } from './assign.ts';
import { currentDispatcher, findDispatcher, registerAuth, requireDispatcher, SESSION_COOKIE } from './auth.ts';
import { askCopilot } from './copilot.ts';
import { Bus } from './bus.ts';
import type { Pool } from './db.ts';
import { DispatcherHub } from './dispatcher-hub.ts';
import { listDrivers } from './driver-control.ts';
import { DriverGateway } from './driver-gateway.ts';
import { AppError } from './errors.ts';
import { reportIncident } from './incident-reports.ts';
import { copilotRequest, orderRequest } from './messages.ts';
import { cancelOrder, createOrder } from './orders.ts';
import { readSnapshot, readTrack, readZoneTotals } from './queries.ts';
import { ShiftQueue } from './shift-queue.ts';
import { Simulation } from './simulation.ts';
import { suggestDrivers } from './suggestions.ts';

const id = z.number().int().positive().max(2_147_483_647);
const idInUrl = z.object({ id: z.coerce.number().pipe(id) });

const noteQuery = z.object({ run: z.coerce.number().pipe(id), epoch: z.coerce.number().pipe(id), action: z.uuid() });
const noteText = z.object({ text: z.string().trim().min(3).max(1000) });
const MAX_AUDIO_BYTES = 5 * 1024 * 1024;
const NOTES_PER_MINUTE = 6;

export type AppOptions = {
  pool: Pool;
  redisUrl: string;
  /** Keeps the tests apart from each other and from the demo. */
  redisPrefix?: string;
  osrmUrl: string;
  simulatorKey: string;
  cookieSecure: boolean;
  groqKey: string | null;
  groqUrl: string;
  logger?: boolean;
};

export async function buildApp(options: AppOptions): Promise<FastifyInstance> {
  const { pool } = options;
  const app = Fastify({ logger: options.logger ? { level: 'warn' } : false });
  const bus = await Bus.open(options.redisUrl, options.redisPrefix);
  const queue = new ShiftQueue(bus);
  const hub = new DispatcherHub(pool, bus);
  const ai = new Ai(pool, options.groqKey, options.groqUrl);
  const simulation = new Simulation(pool, bus, queue, hub, options.osrmUrl, ai);
  const drivers = new DriverGateway(bus, queue);
  await Promise.all([queue.listen(), hub.listen(), simulation.listen(), drivers.listen()]);

  app.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
    if (error instanceof AppError) {
      return reply.status(error.status).send({ code: error.code, message: error.message });
    }
    if (error instanceof z.ZodError) {
      return reply.status(400).send({ code: 'BAD_REQUEST', message: z.prettifyError(error) });
    }
    if (error.statusCode && error.statusCode < 500) {
      return reply.status(error.statusCode).send({ code: 'BAD_REQUEST', message: error.message });
    }
    request.log.error(error);
    return reply.status(500).send({ code: 'SERVER_ERROR', message: 'Something went wrong' });
  });

  // Live connections never end by themselves, so they are cut before the server waits for requests to finish
  app.addHook('preClose', async () => {
    hub.close();
    drivers.close();
    await simulation.close();
  });
  app.addHook('onClose', async () => bus.close());
  await app.register(websocket, { options: { maxPayload: 32 * 1024 * 1024 } });

  app.get('/health', async () => {
    await Promise.all([pool.query('SELECT 1'), bus.redis.ping()]);
    return { ok: true };
  });

  const expectedKey = Buffer.from(`Bearer ${options.simulatorKey}`);
  const requireSimulatorKey = async (request: { headers: { authorization?: string } }) => {
    const given = Buffer.from(request.headers.authorization ?? '');
    if (given.length !== expectedKey.length || !timingSafeEqual(given, expectedKey)) {
      throw new AppError(401, 'WRONG_KEY', 'A valid simulator key is required');
    }
  };
  app.get('/simulator', { websocket: true, onRequest: requireSimulatorKey }, (socket) => simulation.connect(socket));

  await registerAuth(app, pool, bus, options.cookieSecure);

  // The driver app has no login: anyone may be any simulated driver
  app.get('/api/driver-app/drivers', async () => listDrivers(pool));

  // ?run= and ?epoch= identify the earlier takeover when an app reconnects
  app.get('/api/driver-app/drivers/:id/live', { websocket: true }, (socket, request) => {
    const driver = idInUrl.safeParse(request.params);
    const previous = z.object({ run: z.coerce.number().pipe(id), epoch: z.coerce.number().pipe(id) }).safeParse(request.query);
    if (!driver.success) return socket.close(DRIVER_CLOSED.unavailable, 'This driver does not exist');
    drivers.connect(
      socket,
      driver.data.id,
      previous.success ? { runId: previous.data.run, epoch: previous.data.epoch } : null,
    );
  });

  // A driver reports a problem: recorded speech, or { text }
  app.addContentTypeParser(/^audio\//, { parseAs: 'buffer', bodyLimit: MAX_AUDIO_BYTES }, (_request, body, done) => done(null, body));
  const limitNotes = app.rateLimit({
    max: NOTES_PER_MINUTE, timeWindow: '1 minute',
    keyGenerator: (request) => `note:${(request.query as { run?: string }).run}:${(request.params as { id: string }).id}`,
    errorResponseBuilder: () => new AppError(429, 'TOO_MANY_NOTES', 'Too many messages. Please wait a minute.'),
  });
  app.post('/api/driver-app/drivers/:id/notes', { preHandler: limitNotes }, async (request, reply) => {
    const { run, epoch, action } = noteQuery.parse(request.query);
    const note = Buffer.isBuffer(request.body)
      ? { actionId: action, audio: request.body, contentType: request.headers['content-type']! }
      : { actionId: action, ...noteText.parse(request.body) };
    return reply.status(201).send(await reportIncident(pool, queue, ai, idInUrl.parse(request.params).id, { runId: run, epoch }, note));
  });

  await app.register(async (dispatch) => {
    requireDispatcher(dispatch, pool);

    dispatch.get('/api/auth/me', async (request) => currentDispatcher(request));

    dispatch.get('/api/snapshot', async () => readSnapshot(pool));

    dispatch.get('/api/zones/totals', async () => readZoneTotals(pool));

    dispatch.get('/api/drivers/:id/track', async (request) => {
      const track = await readTrack(pool, idInUrl.parse(request.params).id);
      if (!track) throw new AppError(404, 'DRIVER_NOT_FOUND', 'This driver is not on this shift');
      return track;
    });

    dispatch.post('/api/incidents/:id/resolve', async (request) => {
      const { id: incidentId } = idInUrl.parse(request.params);
      await queue.ask({ type: 'resolve_incident', incidentId, dispatcherId: currentDispatcher(request).id });
      return { ok: true };
    });

    dispatch.post('/api/copilot', async (request) => askCopilot(pool, options.osrmUrl, ai, copilotRequest.parse(request.body)));

    dispatch.post('/api/orders', async (request, reply) => {
      const order = await createOrder(pool, orderRequest.parse(request.body), currentDispatcher(request).id);
      hub.eventsChanged();
      return reply.status(201).send(order);
    });

    dispatch.post('/api/orders/:id/suggestions', async (request) =>
      suggestDrivers(pool, options.osrmUrl, ai, idInUrl.parse(request.params).id));

    dispatch.post('/api/orders/:id/assign', async (request, reply) => {
      const { id: orderId } = idInUrl.parse(request.params);
      const { driverId } = z.object({ driverId: id }).parse(request.body);
      const dispatcherId = currentDispatcher(request).id;
      const offer = await assignOrder(pool, { orderId, driverId, source: 'manual', dispatcherId });
      queue.tell({ type: 'offer', offer });
      hub.eventsChanged();
      return reply.status(201).send(offer);
    });

    dispatch.post('/api/orders/:id/cancel', async (request) => {
      const { id: orderId } = idInUrl.parse(request.params);
      const driverId = await cancelOrder(pool, orderId, currentDispatcher(request).id);
      if (driverId !== null) queue.tell({ type: 'order_cancelled', driverId, orderId });
      hub.eventsChanged();
      return { ok: true };
    });

    // ?after= is the last event number the browser has seen
    dispatch.get('/api/live', { websocket: true }, (socket, request) => {
      const query = z.object({ after: z.coerce.number().int().nonnegative() }).safeParse(request.query);
      if (!query.success) return socket.close(1008, 'The "after" event number is missing');
      const token = request.cookies[SESSION_COOKIE];
      hub.add(socket, query.data.after, async () => (await findDispatcher(pool, token)) !== null);
    });
  });

  return app;
}
