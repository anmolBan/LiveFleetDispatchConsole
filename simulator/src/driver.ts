import { moveBy, PathFollower, type ActionResult, type DriverAction, type Fix, type Job, type Leg, type LonLat, type Offer } from '@fleet/shared';
import { between, createRandom, gaussian, type Random } from './random.ts';
import type { Scenario } from './scenario.ts';

type Phase = 'taken_over' | 'idle' | 'to_pickup' | 'at_pickup' | 'to_dropoff' | 'at_dropoff';
type NewAction = { type: 'accept' | 'reject'; assignmentId: number } | { type: 'picked_up' | 'delivered'; orderId: number };

/** One simulated driver. The same scenario and the same offers always give the same behaviour. */
export class SimulatedDriver {
  readonly id: number;
  private readonly scenario: Scenario;
  private readonly choices: Random;
  private readonly gps: Random;
  private position: LonLat;
  private odometerM = 0;
  private speedMps = 0;
  private phase: Phase = 'idle';
  private follower: PathFollower | null = null;
  private orderId = 0;
  private waitUntil = 0;
  private noSignalUntil = 0;
  private offer: (Offer & { respondAt: number; answer: 'accept' | 'reject' }) | null = null;
  private answering = false;

  constructor(id: number, position: LonLat, scenario: Scenario) {
    this.id = id;
    this.position = position;
    this.scenario = scenario;
    this.choices = createRandom(scenario.seed, `choices-${id}`);
    this.gps = createRandom(scenario.seed, `gps-${id}`);
  }

  /** A person drives from now on. */
  takenOver(): void {
    this.phase = 'taken_over';
    this.follower = null;
    this.speedMps = 0;
    this.offer = null;
  }

  /** The person stopped, so carry on from where they left the vehicle. */
  released(position: LonLat, odometerM: number, job: Job | null, now: number): void {
    this.position = position;
    this.odometerM = odometerM;
    this.becomeIdle(now);
    if (job) this.start(job);
  }

  /** A dispatcher cancelled an order. By now this driver may already have a newer offer, which must stay. */
  orderCancelled(orderId: number, now: number): void {
    if (this.offer?.orderId === orderId) {
      this.offer = null;
      this.answering = false;
    }
    if (this.orderId === orderId && (this.phase === 'to_pickup' || this.phase === 'at_pickup')) this.becomeIdle(now);
  }

  receiveOffer(offer: Offer, now: number): void {
    const { respondSeconds, rejectChance, ignoreChance } = this.scenario.behaviour;
    const respondAt = now + Math.round(between(this.choices, respondSeconds)) * 1000;
    const luck = this.choices();
    if (luck < ignoreChance) return; // Never answers, so the offer expires
    this.offer = { ...offer, respondAt, answer: luck < ignoreChance + rejectChance ? 'reject' : 'accept' };
  }

  /** Lives through one second. Returns what the driver did, if anything. */
  step(now: number): DriverAction | null {
    this.speedMps = this.follower?.advance(1) ?? 0;
    if (this.follower) {
      this.odometerM += this.speedMps;
      this.position = this.follower.position;
      if (this.follower.done) this.arrive(now);
    }
    if (this.offer && now >= this.offer.respondAt) {
      this.answering = true;
      return this.act(now, { type: this.offer.answer, assignmentId: this.offer.assignmentId });
    }
    if (this.phase === 'at_pickup' && now >= this.waitUntil) return this.act(now, { type: 'picked_up', orderId: this.orderId });
    if (this.phase === 'at_dropoff' && now >= this.waitUntil) return this.act(now, { type: 'delivered', orderId: this.orderId });
    return null;
  }

  receiveResult(result: ActionResult, now: number): void {
    if (!result.ok && result.retry) return; // The same step is tried again next second
    // The result of a delivery can arrive together with the next offer, which must stay
    if (this.answering) this.offer = null;
    this.answering = false;
    if (!result.ok) {
      console.warn(`Driver ${this.id}: action refused (${result.code})`);
      if (this.phase === 'at_pickup' || this.phase === 'at_dropoff') this.becomeIdle(now);
      return;
    }
    if (result.job) {
      this.start(result.job);
    } else if (this.phase === 'at_dropoff') {
      this.becomeIdle(now);
    }
  }

  /** The start of a new drive for a driver with nothing to do, or null. */
  roamFrom(now: number): LonLat | null {
    const free = this.scenario.idle === 'roam' && this.phase === 'idle' && !this.follower;
    return free && now >= this.waitUntil ? this.position : null;
  }

  roam(leg: Leg): void {
    this.follower = new PathFollower(leg);
  }

  /** What the GPS reports: usually close, sometimes far off, sometimes nothing. */
  readGps(now: number): Fix | null {
    const { noiseM, badReadingChance, signalDropChance, signalDropSeconds } = this.scenario.gps;
    const luck = this.gps();
    const errorEast = gaussian(this.gps, noiseM);
    const errorNorth = gaussian(this.gps, noiseM);

    if (this.phase === 'taken_over' || now < this.noSignalUntil) return null;
    if (luck < signalDropChance) {
      this.noSignalUntil = now + Math.round(between(this.gps, signalDropSeconds)) * 1000;
      return null;
    }
    const bad = luck < signalDropChance + badReadingChance;
    // Half of the bad readings admit it; the others claim to be accurate
    const admitsIt = bad && this.gps() < 0.5;
    const jump = bad ? 400 : 0;
    return {
      driverId: this.id,
      at: now,
      position: moveBy(this.position, errorEast + jump, errorNorth - jump),
      accuracyM: admitsIt ? 500 : Math.max(3, noiseM * 1.5),
      heading: this.follower?.heading ?? 0,
      speedMps: this.speedMps,
      odometerM: this.odometerM,
    };
  }

  private start(job: Job): void {
    this.orderId = job.orderId;
    this.phase = job.nextStop === 'pickup' ? 'to_pickup' : 'to_dropoff';
    this.follower = new PathFollower(job.legs[0]!);
  }

  private arrive(now: number): void {
    this.follower = null;
    if (this.phase === 'to_pickup') this.phase = 'at_pickup';
    else if (this.phase === 'to_dropoff') this.phase = 'at_dropoff';
    this.waitUntil = now + Math.round(between(this.choices, this.scenario.behaviour.stopSeconds)) * 1000;
  }

  private becomeIdle(now: number): void {
    this.phase = 'idle';
    this.follower = null;
    this.waitUntil = now;
  }

  private act(now: number, action: NewAction): DriverAction {
    return { actionId: crypto.randomUUID(), driverId: this.id, at: now, position: this.position, odometerM: this.odometerM, ...action };
  }
}
