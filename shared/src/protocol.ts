import type { LonLat } from './geo.ts';
import type { Leg } from './routing.ts';

// Times on the simulated clock are milliseconds since 1970. sentAt is the real clock.

export type Policy = 'manual' | 'nearest' | 'score' | 'ai';

// ---------- Simulator <-> backend ----------

export type Fix = {
  driverId: number;
  at: number;
  position: LonLat;
  accuracyM: number;
  heading: number;
  speedMps: number;
  odometerM: number;
};

/** "give_back" means that the driver cannot do an accepted order, so another driver needs to take it. */
export type DriverAction = { actionId: string; driverId: number; at: number; position: LonLat; odometerM: number } & (
  | { type: 'accept' | 'reject'; assignmentId: number }
  | { type: 'picked_up' | 'delivered' | 'give_back'; orderId: number }
);

/** Where to drive next. The first leg ends at the next stop, and the last one at the drop-off. */
export type Job = { orderId: number; nextStop: 'pickup' | 'dropoff'; legs: Leg[] };

export type ActionResult = { actionId: string; driverId: number } & (
  | { ok: true; job: Job | null }
  | { ok: false; code: string; retry: boolean }
);

export type NewOrder = {
  code: string;
  pickup: LonLat;
  pickupName: string;
  dropoff: LonLat;
  dropoffName: string;
  deadline: number;
};

export type NewDriver = { id: number; name: string; vehicle: 'bike' | 'scooter' | 'van'; position: LonLat };

export type StartMessage = {
  type: 'start';
  scenario: string;
  policy: Policy;
  seed: number;
  speed: number;
  now: number;
  drivers: NewDriver[];
  /** Whether people may take over drivers. A forgotten driver page would spoil a comparison. */
  allowDriverApps: boolean;
};

/** Everything that happened in one simulated second. */
export type TickMessage = {
  type: 'tick';
  tick: number;
  now: number;
  sentAt: number;
  fixes: Fix[];
  actions: DriverAction[];
  routes: { driverId: number; points: LonLat[] }[];
  orders: NewOrder[];
};

export type FromSimulator = StartMessage | TickMessage | { type: 'finish' };

export type Offer = { assignmentId: number; orderId: number; driverId: number; expiresAt: number };

export type RunSummary = {
  orders: number;
  delivered: number;
  cancelled: number;
  onTime: number;
  /** All late minutes added up. */
  lateMinutes: number;
  /** Average time from creation to delivery. */
  averageMinutes: number;
  distanceKm: number;
  /** How automatic choices were made when the formula or the AI chose. noChoice: only one driver was free. */
  choices: { ai: number; formula: number; noChoice: number };
};

/** Milliseconds the backend spent on one second: reading the message, showing and saving the GPS, and everything about orders. */
export type BackendTook = { reading: number; gps: number; orders: number };

export type ToSimulator =
  | { type: 'started'; runId: number }
  | { type: 'offer'; offer: Offer }
  /** A dispatcher cancelled an order that this driver was offered or was driving for. */
  | { type: 'order_cancelled'; driverId: number; orderId: number }
  /** A person drives now. The simulator must leave this driver alone until it is released. */
  | { type: 'taken_over'; driverId: number }
  | { type: 'released'; driverId: number; position: LonLat; odometerM: number; job: Job | null }
  | { type: 'ack'; tick: number; results: ActionResult[]; took: BackendTook }
  | { type: 'finished'; summary: RunSummary }
  | { type: 'error'; message: string };

// ---------- Backend <-> driver app ----------

/** What a driver has been asked to do. The offer is null once accepted. */
export type Work = { order: OrderView; offer: { assignmentId: number; expiresAt: number } | null };

/** Things that happened since the last update, oldest first. Sending one twice is harmless. */
export type DriverUpdate = { type: 'update'; fixes: Fix[]; actions: DriverAction[] };

export type FromDriver = DriverUpdate | { type: 'release' };

/** Proves which takeover a reconnecting app belongs to. */
export type Control = { runId: number; epoch: number };

export type ToDriver =
  | {
      type: 'taken_over';
      control: Control;
      name: string;
      vehicle: string;
      speed: number;
      now: number;
      position: LonLat;
      odometerM: number;
      work: Work | null;
      job: Job | null;
    }
  | { type: 'clock'; now: number }
  /** Answers one update. An action without a result was not handled yet and must be sent again. */
  | { type: 'ack'; results: ActionResult[]; work: Work | null };

/** Why the backend ended a driver app's connection. */
export const DRIVER_CLOSED = {
  /** Another tab took over the same driver. */
  openedElsewhere: 4000,
  released: 4001,
  /** No shift, a new shift, or this driver is not part of it. Trying again later can work. */
  unavailable: 4002,
} as const;

export type DriverListItem = { id: number; name: string; vehicle: string; busy: boolean; drivenByPerson: boolean };

// ---------- Backend <-> dispatcher ----------

export type OrderStatus = 'created' | 'assigned' | 'picked_up' | 'delivered' | 'cancelled';

export type OrderView = {
  id: number;
  code: string;
  pickup: LonLat;
  pickupName: string;
  dropoff: LonLat;
  dropoffName: string;
  zoneName: string | null;
  deadline: string;
  eta: string | null;
  /** The part of the ETA that comes from incidents. */
  delayMinutes: number;
  incidentIds: number[];
  deliveredAt: string | null;
  status: OrderStatus;
  assignmentStatus: 'offered' | 'accepted' | 'completed' | null;
  driverId: number | null;
};

export const INCIDENT_TYPES = ['traffic', 'accident', 'road_closed', 'breakdown', 'weather', 'customer', 'other'] as const;
export type IncidentType = (typeof INCIDENT_TYPES)[number];

export const INCIDENT_NAMES: Record<IncidentType, string> = {
  traffic: 'Heavy traffic', accident: 'Accident', road_closed: 'Road closed', breakdown: 'Vehicle problem', weather: 'Bad weather',
  customer: 'Customer problem', other: 'Other problem',
};

export type Incident = {
  id: number;
  type: IncidentType;
  /** Such as "Near Koramangala". */
  place: string;
  position: LonLat;
  /** Routes that pass within this distance are delayed too. 0 means only the driver who reported it. */
  radiusM: number;
  delayMinutes: number;
  /** The driver did not say how long, so this is the usual delay for this type. */
  delayEstimated: boolean;
  driverId: number;
  source: 'voice' | 'text';
  transcript: string;
  createdAt: string;
  status: 'active' | 'resolved';
};

/** An order created by hand. The deadline is that many simulated minutes from now. */
export type OrderRequest = { pickup: LonLat; dropoff: LonLat; minutes: number };

/** One of the best free drivers for an order. */
export type DriverSuggestion = {
  driverId: number;
  eta: string;
  /** Written by our code from the figures it calculated. */
  reasons: string[];
  /** The AI's own sentence, when it ranked the drivers. */
  comment: string | null;
};

/** The best drivers first. "score" means the formula ranked them, without AI. */
export type Suggestions = { source: 'ai' | 'score'; drivers: DriverSuggestion[] };

/** What one lookup of the copilot found. Written by our code, never by the AI. */
export type CopilotEvidence = { title: string; total: number; rows: { driverId: number | null; text: string }[] };

/** "rules" means the AI was not available, so our code wrote the answer. */
export type CopilotAnswer = {
  source: 'ai' | 'rules';
  /** The answer in pieces. A piece with a driver can be clicked. */
  parts: { text: string; driverId?: number }[];
  evidence: CopilotEvidence[];
};

/** Earlier questions give meaning to a follow-up such as "and in the South Zone?". */
export type CopilotRequest = { question: string; previous: string[] };

/** These work without AI too, because the copilot already knows what to look up. */
export const READY_QUESTIONS = [
  'Which drivers will miss their deadline?',
  'Which orders are waiting for a driver?',
  'How is the shift going?',
  'Which zones need more drivers?',
] as const;

/** Orders count in the zone of their drop-off, drivers in the zone they are in now. */
export type ZoneTotals = {
  /** Null for everything outside the zones. */
  id: number | null;
  name: string;
  waiting: number;
  active: number;
  drivers: { id: number; status: 'free' | 'busy' | 'no_signal' }[];
};

export type LivePosition = { id: number; at: number; position: LonLat; heading: number };

export type Snapshot = {
  run: { id: number; scenario: string; policy: Policy; speed: number; now: string; status: 'active' | 'finished' } | null;
  lastSeq: number;
  zones: { id: number; name: string; area: { type: 'Polygon'; coordinates: LonLat[][] } }[];
  drivers: (LivePosition & { name: string; vehicle: string })[];
  orders: OrderView[];
  incidents: Incident[];
};

export type LiveEvent = {
  type: 'event';
  seq: number;
  runId: number;
  name: string;
  occurredAt: string;
  driverId: number | null;
  order: OrderView | null;
  incident: Incident | null;
};

export type ToDispatcher =
  | LiveEvent
  /**
   * ageMs is the time since the simulator sent the readings. Browsers must use it instead of
   * comparing sentAt with their own clock, because Docker's clock drifts away from the computer's.
   */
  | { type: 'positions'; now: number; sentAt: number; ageMs: number; drivers: LivePosition[] };

export type DriverTrack = { route: LonLat[]; trail: LonLat[] };
