import type { CopilotRequest, FromDriver, FromSimulator, OrderRequest } from '@fleet/shared';
import { z } from 'zod';

const id = z.int().positive();
const lonLat = z.tuple([z.number().min(-180).max(180), z.number().min(-90).max(90)]);
const actionBase = { actionId: z.uuid(), driverId: id, at: z.number(), position: lonLat, odometerM: z.number().nonnegative() };

const driverAction = z.discriminatedUnion('type', [
  z.object({ ...actionBase, type: z.enum(['accept', 'reject']), assignmentId: id }),
  z.object({ ...actionBase, type: z.enum(['picked_up', 'delivered', 'give_back']), orderId: id }),
]);

const fix = z.object({
  driverId: id,
  at: z.number(),
  position: lonLat,
  accuracyM: z.number().nonnegative(),
  heading: z.number(),
  speedMps: z.number(),
  odometerM: z.number().nonnegative(),
});

const newOrder = z.object({
  code: z.string().min(1),
  pickup: lonLat,
  pickupName: z.string(),
  dropoff: lonLat,
  dropoffName: z.string(),
  deadline: z.number(),
});

export const fromSimulator: z.ZodType<FromSimulator> = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('start'),
    scenario: z.string(),
    policy: z.enum(['manual', 'nearest', 'score', 'ai']),
    seed: z.int(),
    speed: z.number().positive(),
    now: z.number(),
    drivers: z.array(z.object({ id, name: z.string(), vehicle: z.enum(['bike', 'scooter', 'van']), position: lonLat })).min(1),
    allowDriverApps: z.boolean(),
  }),
  z.object({
    type: z.literal('tick'),
    tick: z.int(),
    now: z.number(),
    sentAt: z.number(),
    fixes: z.array(fix),
    actions: z.array(driverAction),
    routes: z.array(z.object({ driverId: id, points: z.array(lonLat).min(2) })),
    orders: z.array(newOrder),
  }),
  z.object({ type: z.literal('finish') }),
]);

export const fromDriver: z.ZodType<FromDriver> = z.discriminatedUnion('type', [
  z.object({ type: z.literal('update'), fixes: z.array(fix), actions: z.array(driverAction) }),
  z.object({ type: z.literal('release') }),
]);

export const orderRequest: z.ZodType<OrderRequest> = z.object({ pickup: lonLat, dropoff: lonLat, minutes: z.int().min(5).max(480) });

const question = z.string().trim().min(1).max(300);
export const copilotRequest: z.ZodType<CopilotRequest> = z.object({ question, previous: z.array(question).max(3) });
