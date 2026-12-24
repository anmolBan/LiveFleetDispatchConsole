import {
  DRIVER_CLOSED, PathFollower, type ActionResult, type Control, type DriverAction, type Fix, type FromDriver, type Job, type Leg,
  type LonLat, type ToDriver, type Work,
} from '@fleet/shared';

export type DriverView = {
  /** "waiting" means there is nothing to drive for now; the app keeps trying. */
  connection: 'connecting' | 'online' | 'offline' | 'waiting' | 'elsewhere' | 'released';
  /** Why the connection is waiting. */
  reason: string;
  name: string;
  vehicle: string;
  speed: number;
  now: number;
  position: LonLat | null;
  work: Work | null;
  route: LonLat[];
  arrived: boolean;
  /** Driving time to the next stop. */
  secondsLeft: number;
  /** An answer to an offer that the backend has not confirmed yet. */
  answering: boolean;
  notice: string;
};

type NewAction = { type: 'accept' | 'reject'; assignmentId: number } | { type: 'picked_up' | 'delivered' | 'give_back'; orderId: number };

const RETRY_WAITING_MS = 2000;
const MAX_RETRY_MS = 5000;
const GPS_ACCURACY_M = 5;

/**
 * Is one driver: moves along the route as simulated time passes, reports where it is, and does what
 * the person taps. Everything goes through an outbox, so nothing is lost when the connection drops.
 */
export class DriverSession {
  private readonly address: string;
  private readonly driverId: number;
  private readonly onChange: (view: DriverView) => void;
  private view: DriverView = {
    connection: 'connecting', reason: '', name: '', vehicle: '', speed: 1, now: 0, position: null, work: null, route: [],
    arrived: false, secondsLeft: 0, answering: false, notice: '',
  };

  private socket: WebSocket | null = null;
  private control: Control | null = null;
  private failures = 0;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private readonly timer = setInterval(() => this.guessTime(), 250);

  private legs: Leg[] = [];
  private follower: PathFollower | null = null;
  private odometerM = 0;
  private clock = { now: 0, receivedAt: 0 };

  private fixes: Fix[] = [];
  private actions: DriverAction[] = [];
  private sent: { fixes: number; actionIds: Set<string> } | null = null;

  /** The address is the WebSocket address of this driver, without a query. */
  constructor(address: string, driverId: number, onChange: (view: DriverView) => void) {
    this.address = address;
    this.driverId = driverId;
    this.onChange = onChange;
    this.connect();
  }

  accept(): void {
    this.answer('accept');
  }

  reject(): void {
    this.answer('reject');
  }

  /** Works without a connection: the way to the drop-off is already known. */
  pickedUp(): void {
    const { work, arrived } = this.view;
    if (!work || work.offer || !arrived || work.order.status !== 'assigned') return;
    this.act({ type: 'picked_up', orderId: work.order.id });
    this.drive(this.legs.slice(1));
    this.publish({ work: { ...work, order: { ...work.order, status: 'picked_up' } } });
    this.flush();
  }

  delivered(): void {
    const { work, arrived, now } = this.view;
    if (!work || !arrived || work.order.status !== 'picked_up') return;
    this.act({ type: 'delivered', orderId: work.order.id });
    this.drive([]);
    const late = now > Date.parse(work.order.deadline);
    this.publish({ work: null, notice: `${work.order.code} delivered ${late ? 'late' : 'on time'}.` });
    this.flush();
  }

  /** For a driver who accepted but cannot do it. Only possible before the pickup, and with a connection, because someone else must take over. */
  giveBack(): void {
    const { work, connection } = this.view;
    if (!work || work.offer || work.order.status !== 'assigned' || connection !== 'online') return;
    this.act({ type: 'give_back', orderId: work.order.id });
    this.drive([]);
    this.publish({ work: null, notice: `You gave ${work.order.code} back. Another driver will get it.` });
    this.flush();
  }

  /** Where to send a note about a problem. The action ID stays the same when a note is sent again. */
  notesPath(actionId: string): string {
    const { runId, epoch } = this.control ?? { runId: 0, epoch: 0 };
    return `/driver-app/drivers/${this.driverId}/notes?run=${runId}&epoch=${epoch}&action=${actionId}`;
  }

  /** Hands the driver back to the simulator. */
  release(): void {
    this.flush();
    this.send({ type: 'release' });
  }

  /** Takes over the driver again after another tab did. */
  takeOver(): void {
    this.control = null;
    this.connect();
  }

  /** Closes the app without handing the driver back. */
  stop(): void {
    clearInterval(this.timer);
    this.disconnect();
  }

  private connect(): void {
    this.disconnect();
    const query = this.control ? `?run=${this.control.runId}&epoch=${this.control.epoch}` : '';
    const socket = new WebSocket(this.address + query);
    this.socket = socket;
    socket.onopen = () => {
      if (this.socket !== socket || !this.control) return;
      this.publish({ connection: 'online' });
      this.flush(true); // also asks what happened to the order meanwhile
    };
    socket.onmessage = ({ data }) => {
      if (this.socket === socket) this.receive(JSON.parse(String(data)) as ToDriver);
    };
    socket.onclose = ({ code, reason }) => {
      if (this.socket === socket) this.closed(code, reason);
    };
  }

  private disconnect(): void {
    clearTimeout(this.retry);
    const { socket } = this;
    this.socket = null;
    this.sent = null;
    socket?.close();
  }

  private closed(code: number, reason: string): void {
    this.disconnect();
    if (code === DRIVER_CLOSED.openedElsewhere) return this.publish({ connection: 'elsewhere' });
    if (code === DRIVER_CLOSED.released) return this.publish({ connection: 'released' });
    if (code === DRIVER_CLOSED.unavailable) {
      this.control = null;
      this.reset();
      this.publish({ connection: 'waiting', reason, work: null, position: null, notice: '' });
      this.retry = setTimeout(() => this.connect(), RETRY_WAITING_MS);
      return;
    }
    if (this.control) this.publish({ connection: 'offline' });
    this.failures += 1;
    this.retry = setTimeout(() => this.connect(), Math.min(MAX_RETRY_MS, 250 * 2 ** this.failures));
  }

  private receive(message: ToDriver): void {
    this.failures = 0;
    if (message.type === 'taken_over') {
      const { control, name, vehicle, speed, now, position, odometerM, work, job } = message;
      this.reset();
      this.control = control;
      this.odometerM = odometerM;
      this.clock = { now, receivedAt: performance.now() };
      if (job) this.drive(job.legs);
      this.publish({ connection: 'online', reason: '', name, vehicle, speed, now, position, work });
    } else if (message.type === 'clock') {
      this.clock = { now: message.now, receivedAt: performance.now() };
      this.advanceTo(message.now);
      this.flush();
    } else {
      this.confirmed(message.results, message.work);
    }
  }

  private confirmed(results: ActionResult[], work: Work | null): void {
    const sent = this.sent;
    this.sent = null;
    if (!sent) return;
    this.fixes.splice(0, sent.fixes);
    this.actions = this.actions.filter((action) => !results.some((result) => result.actionId === action.actionId));

    for (const result of results) {
      if (result.ok && result.job?.nextStop === 'pickup') this.accepted(result.job);
      if (!result.ok && result.code !== 'OFFER_CLOSED') return this.takeOver(); // out of step, so start from the backend's state
    }
    // While taps are unconfirmed, the backend's view of the order is older than ours
    if (this.actions.length === 0 && !this.follow(work)) return this.takeOver();
    this.publish({});

    // An action that could not be handled yet is tried again with the next reading
    const waiting = this.actions.some((action) => sent.actionIds.has(action.actionId));
    if (!waiting) this.flush();
  }

  private accepted(job: Job): void {
    const { work } = this.view;
    if (work?.order.id !== job.orderId) return;
    this.view.work = { ...work, offer: null };
    this.drive(job.legs);
  }

  /** Takes over the backend's view of the order. Returns false if this app cannot carry on from it. */
  private follow(work: Work | null): boolean {
    const mine = this.view.work;
    if (!work) {
      if (mine) {
        this.drive([]);
        this.publish({ work: null, notice: mine.offer ? 'The offer is no longer available.' : `${mine.order.code} was cancelled.` });
      }
      return true;
    }
    if (work.offer) {
      if (mine?.offer?.assignmentId !== work.offer.assignmentId) {
        this.drive([]);
        this.publish({ notice: '' });
      }
    } else if (!this.follower || mine?.order.id !== work.order.id || mine.order.status !== work.order.status) {
      return false;
    }
    this.publish({ work });
    return true;
  }

  private answer(type: 'accept' | 'reject'): void {
    const offer = this.view.work?.offer;
    if (!offer || this.view.connection !== 'online' || this.view.answering) return;
    this.act({ type, assignmentId: offer.assignmentId });
    this.publish({ notice: '' });
    this.flush();
  }

  private act(action: NewAction): void {
    const { now, position } = this.view;
    this.actions.push({ actionId: crypto.randomUUID(), driverId: this.driverId, at: now, position: position!, odometerM: this.odometerM, ...action });
  }

  private drive(legs: Leg[]): void {
    this.legs = legs;
    this.view.route = legs.flatMap((leg) => leg.points);
    this.follower = legs[0] ? new PathFollower(legs[0]) : null;
  }

  /** Without a connection the simulated time is estimated, so the driver keeps moving. */
  private guessTime(): void {
    if (this.view.connection !== 'offline') return;
    this.advanceTo(this.clock.now + (performance.now() - this.clock.receivedAt) * this.view.speed);
  }

  /** Lives through every full second up to the given time. */
  private advanceTo(now: number): void {
    let { now: at, position } = this.view;
    if (!position || at + 1000 > now) return;
    while (at + 1000 <= now) {
      at += 1000;
      const metres = this.follower?.advance(1) ?? 0;
      this.odometerM += metres;
      position = this.follower?.position ?? position;
      this.fixes.push({
        driverId: this.driverId, at, position, accuracyM: GPS_ACCURACY_M, heading: this.follower?.heading ?? 0, speedMps: metres,
        odometerM: this.odometerM,
      });
    }
    this.publish({ now: at, position });
  }

  private flush(evenIfEmpty = false): void {
    if (this.sent || this.socket?.readyState !== WebSocket.OPEN || !this.control) return;
    if (!evenIfEmpty && this.fixes.length === 0 && this.actions.length === 0) return;
    this.sent = { fixes: this.fixes.length, actionIds: new Set(this.actions.map((action) => action.actionId)) };
    this.send({ type: 'update', fixes: this.fixes, actions: this.actions });
  }

  private send(message: FromDriver): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }

  private reset(): void {
    this.fixes = [];
    this.actions = [];
    this.sent = null;
    this.drive([]);
  }

  private publish(change: Partial<DriverView>): void {
    this.view = {
      ...this.view,
      ...change,
      arrived: this.follower?.done ?? false,
      secondsLeft: this.follower?.secondsLeft ?? 0,
      answering: this.actions.some((action) => action.type === 'accept' || action.type === 'reject'),
    };
    this.onChange(this.view);
  }
}
