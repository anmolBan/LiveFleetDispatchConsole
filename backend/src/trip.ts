import { distanceM, legSeconds, type Job, type Leg } from '@fleet/shared';
import { PICKUP_STOP_S } from './driver-actions.ts';

/** How far a vehicle has driven in total at a moment on the simulated clock. */
type Reading = { at: number; odometerM: number };

/** "arrived" means the driver stands at the next stop, so "at" is only the earliest possible time. */
export type Estimate = { orderId: number; at: number; arrived: boolean };

const ARRIVED_WITHIN_M = 5;

/**
 * A driver on the way with an order. The distance driven says how far along the route the driver is. The position on the
 * map could not always tell, because the way to the pickup and the way to the drop-off may use the same street.
 */
export class Trip {
  readonly orderId: number;
  private readonly leg: Leg;
  /** metres[i] is the distance from the start of the leg to its points[i]. */
  private readonly metres: number[];
  /** Seconds from reaching the next stop to the delivery. */
  private readonly secondsAfter: number;
  private readonly startM: number;
  private latest: Reading;

  constructor(job: Job, start: Reading) {
    const [leg, ...rest] = job.legs;
    this.orderId = job.orderId;
    this.leg = leg!;
    let total = 0;
    this.metres = leg!.points.map((point, i) => (total += i ? distanceM(leg!.points[i - 1]!, point) : 0));
    this.secondsAfter = rest.reduce((sum, next) => sum + legSeconds(next), job.nextStop === 'pickup' ? PICKUP_STOP_S : 0);
    this.startM = start.odometerM;
    this.latest = start;
  }

  moved(reading: Reading): void {
    if (reading.at > this.latest.at) this.latest = reading;
  }

  estimate(now: number): Estimate {
    const driven = this.latest.odometerM - this.startM;
    if (driven >= this.metres.at(-1)! - ARRIVED_WITHIN_M) {
      const stop = this.secondsAfter ? PICKUP_STOP_S : 0; // part of it may already be over
      return { orderId: this.orderId, at: now + (this.secondsAfter - stop) * 1000, arrived: true };
    }
    // Without a new reading the driver is assumed to carry on as planned
    const at = this.latest.at + (this.secondsLeft(driven) + this.secondsAfter) * 1000;
    return { orderId: this.orderId, at: Math.max(at, now + this.secondsAfter * 1000), arrived: false };
  }

  private secondsLeft(driven: number): number {
    const { metres, leg: { seconds } } = this;
    const next = metres.findIndex((distance) => distance > driven);
    if (next <= 0) return legSeconds(this.leg);
    const part = (driven - metres[next - 1]!) / (metres[next]! - metres[next - 1]!);
    return legSeconds(this.leg) - (seconds[next - 1]! + part * (seconds[next]! - seconds[next - 1]!));
  }
}
