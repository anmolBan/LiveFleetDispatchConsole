import { INCIDENT_NAMES, type CopilotEvidence, type IncidentType, type OrderStatus } from '@fleet/shared';
import { z } from 'zod';
import type { Pool } from './db.ts';
import { AppError } from './errors.ts';
import { readZoneTotals } from './queries.ts';
import { suggestDrivers } from './suggestions.ts';

const MAX_ROWS = 25;

/**
 * Everything the copilot can look up. All of it is read-only, and all counting and comparing happens here.
 * One flat shape, because language models fill that in more reliably than several nested ones.
 */
export const lookup = z.object({
  what: z.enum(['orders', 'drivers', 'zones', 'shift', 'best_drivers', 'incidents']),
  zone: z.string().nullable(),
  orderStatus: z.enum(['open', 'waiting', 'driver_asked', 'driver_on_the_way', 'picked_up', 'delivered', 'cancelled']).nullable(),
  driverStatus: z.enum(['free', 'busy', 'no_signal']).nullable(),
  punctuality: z.enum(['late', 'on_time']).nullable(),
  dueWithinMinutes: z.int().nullable(),
  driver: z.string().nullable(),
  order: z.string().nullable(),
  sortBy: z.enum(['deadline', 'most_late', 'most_delivered', 'most_distance']).nullable(),
});
export type Lookup = z.infer<typeof lookup>;

export const EVERYTHING: Omit<Lookup, 'what'> = {
  zone: null, orderStatus: null, driverStatus: null, punctuality: null, dueWithinMinutes: null, driver: null, order: null, sortBy: null,
};

/** What a lookup found: facts for the AI, which knows drivers only as "D12", and the same as text for the dispatcher. */
export type Found = {
  description: string;
  total: number;
  /** For "the most": how many share first place. Counted here, because language models count badly. */
  sharingFirstPlace?: number;
  facts: object[];
  evidence: CopilotEvidence;
};

type Row = { facts: Record<string, unknown>; driverId: number | null; text: string };

export const driverRef = (id: number) => `D${id}`;

const clock = new Intl.DateTimeFormat('en-IN', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' });
export const clockTime = (time: Date) => clock.format(time);
const minutes = (from: Date, to: Date) => Math.round((to.getTime() - from.getTime()) / 60_000);

export async function runLookup(pool: Pool, osrmUrl: string, now: Date, names: Map<number, string>, query: Lookup): Promise<Found> {
  switch (query.what) {
    case 'orders': return findOrders(pool, now, names, query);
    case 'drivers': return findDrivers(pool, now, names, query);
    case 'zones': return zoneTotals(pool, query);
    case 'shift': return shiftTotals(pool, now);
    case 'best_drivers': return bestDrivers(pool, osrmUrl, names, query);
    case 'incidents': return findIncidents(pool, now, names, query);
  }
}

// ---------- Orders ----------

type Order = {
  code: string;
  status: OrderStatus;
  offered: boolean;
  zone: string;
  pickup: string;
  dropoff: string;
  driver_id: number | null;
  created_at: Date;
  deadline: Date;
  eta: Date | null;
  delivered_at: Date | null;
  not_taken: number;
  delay_s: number;
};

type OrderState = NonNullable<Lookup['orderStatus']>;

async function readOrders(pool: Pool): Promise<Order[]> {
  const { rows } = await pool.query<Order>(
    `SELECT o.code, o.status, coalesce(a.status = 'offered', false) AS offered, coalesce(z.name, 'Outside zones') AS zone,
            o.pickup_name AS pickup, o.dropoff_name AS dropoff, a.driver_id, o.created_at, o.deadline, o.eta, o.delivered_at, o.delay_s,
            (SELECT count(*) FROM assignments x WHERE x.order_id = o.id AND x.status IN ('rejected', 'expired', 'cancelled')) AS not_taken
     FROM orders o JOIN current_run r ON r.id = o.run_id
     LEFT JOIN zones z ON z.id = o.zone_id
     LEFT JOIN assignments a ON a.order_id = o.id AND a.status IN ('offered', 'accepted', 'completed')
     ORDER BY o.deadline, o.id`,
  );
  return rows;
}

function stateOf(order: Order): OrderState {
  if (order.status === 'created') return 'waiting';
  if (order.status === 'assigned') return order.offered ? 'driver_asked' : 'driver_on_the_way';
  return order.status;
}

const STATE_TEXT: Record<OrderState, string> = {
  open: 'open', waiting: 'waiting for a driver', driver_asked: 'driver asked, no answer yet', driver_on_the_way: 'driver on the way to the pickup',
  picked_up: 'picked up', delivered: 'delivered', cancelled: 'cancelled',
};

/** Minutes after the deadline, negative when early. Null while nobody can know: no driver has accepted and there is time left. */
function minutesLate(order: Order, now: Date): number | null {
  if (order.status === 'cancelled') return null;
  if (order.delivered_at) return minutes(order.deadline, order.delivered_at);
  // An arrival time that has already passed means the driver is behind schedule
  const expected = order.eta && order.eta > now ? order.eta : now;
  if (order.eta || now > order.deadline) return minutes(order.deadline, expected);
  return null;
}

/** "late" or "on time" in minutes, named so that the AI cannot mix up the sign. */
function punctuality(order: Order, now: Date): Record<string, unknown> {
  if (order.status === 'cancelled') return {};
  const late = minutesLate(order, now);
  if (order.status === 'delivered') return late! > 0 ? { deliveredLateByMinutes: late } : { deliveredOnTime: true };
  const left = minutes(now, order.deadline);
  return {
    ...(left >= 0 ? { minutesUntilDeadline: left } : { deadlinePassedMinutesAgo: -left }),
    ...(late === null ? { willBeLate: 'unknown, no driver has accepted yet' }
      : late > 0 ? { willBeLate: true, ...(order.eta && { expectedLateByMinutes: late }) }
        : { willBeLate: false, expectedMinutesToSpare: -late }),
  };
}

function lateText(order: Order, now: Date): string {
  if (order.status === 'cancelled') return 'cancelled';
  const late = minutesLate(order, now);
  if (order.status === 'delivered') return late! > 0 ? `delivered ${late} min late` : 'delivered on time';
  if (late === null) return `due in ${minutes(now, order.deadline)} min`;
  if (late <= 0) return `on time, ${-late} min to spare`;
  return order.eta ? `${late} min late` : `deadline passed ${late} min ago`;
}

const wantedPunctuality = (late: number | null, wanted: Lookup['punctuality']) =>
  wanted === null || (late !== null && (wanted === 'late') === late > 0);

async function findOrders(pool: Pool, now: Date, names: Map<number, string>, query: Lookup): Promise<Found> {
  const wanted = (await readOrders(pool)).filter((order) => {
    const state = stateOf(order);
    const open = state !== 'delivered' && state !== 'cancelled';
    const left = minutes(now, order.deadline);
    return (query.zone === null || order.zone === query.zone)
      && (query.orderStatus === null || (query.orderStatus === 'open' ? open : state === query.orderStatus))
      && wantedPunctuality(minutesLate(order, now), query.punctuality)
      && (query.dueWithinMinutes === null || (open && left >= 0 && left <= query.dueWithinMinutes))
      && (query.driver === null || (order.driver_id !== null && driverRef(order.driver_id) === query.driver))
      && (query.order === null || order.code === query.order);
  });
  if (query.sortBy === 'most_late') wanted.sort((a, b) => (minutesLate(b, now) ?? -Infinity) - (minutesLate(a, now) ?? -Infinity));

  const rows = wanted.map((order): Row => {
    const driver = order.driver_id === null ? null : names.get(order.driver_id)!;
    return {
      driverId: order.driver_id,
      text: `${order.code}: ${STATE_TEXT[stateOf(order)]}${driver ? `, ${driver}` : ''}, ${lateText(order, now)}`,
      facts: {
        order: order.code, status: STATE_TEXT[stateOf(order)], deliverToZone: order.zone, from: order.pickup, to: order.dropoff,
        ...(order.driver_id !== null && { driver: driverRef(order.driver_id) }),
        deadline: clockTime(order.deadline),
        ...(order.eta && order.status !== 'delivered' && { expectedArrival: clockTime(order.eta) }),
        ...(order.delay_s > 0 && order.status !== 'delivered' && { delayFromIncidentsMinutes: Math.round(order.delay_s / 60) }),
        ...(order.status === 'created' && { waitingSinceMinutes: minutes(order.created_at, now) }),
        ...punctuality(order, now),
        ...(order.not_taken > 0 && { offersNotTaken: order.not_taken }),
      },
    };
  });
  const description = [
    query.orderStatus ? `Orders (${STATE_TEXT[query.orderStatus]})` : 'Orders',
    query.order && query.order,
    query.zone && `to ${query.zone}`,
    query.driver && `of ${nameOf(query.driver, names)}`,
    query.punctuality && (query.punctuality === 'late' ? 'that are or will be late' : 'on time'),
    query.dueWithinMinutes !== null && `due within ${query.dueWithinMinutes} min`,
  ];
  return found(description, rows);
}

// ---------- Drivers ----------

type Driver = {
  id: number;
  vehicle: string;
  zone: string;
  status: 'free' | 'busy' | 'no_signal';
  silent_minutes: number;
  km: number;
  delivered: number;
  delivered_late: number;
};

const DRIVER_TEXT = { free: 'free', busy: 'busy', no_signal: 'no signal' };

async function findDrivers(pool: Pool, now: Date, names: Map<number, string>, query: Lookup): Promise<Found> {
  const { rows: drivers } = await pool.query<Driver>(
    `SELECT d.id, d.vehicle,
            coalesce((SELECT z.name FROM zones z WHERE ST_Covers(z.area, s.position) ORDER BY z.id LIMIT 1), 'Outside zones') AS zone,
            CASE WHEN EXISTS (SELECT 1 FROM assignments a WHERE a.run_id = r.id AND a.driver_id = d.id
                                                            AND a.status IN ('offered', 'accepted')) THEN 'busy'
                 WHEN s.recorded_at <= r.sim_now - interval '1 minute' THEN 'no_signal' ELSE 'free' END AS status,
            floor(extract(epoch FROM r.sim_now - s.recorded_at) / 60)::int AS silent_minutes,
            round((s.odometer_m / 1000)::numeric, 1)::float8 AS km,
            count(o.id) AS delivered, count(o.id) FILTER (WHERE o.delivered_at > o.deadline) AS delivered_late
     FROM driver_state s JOIN current_run r ON r.id = s.run_id JOIN drivers d ON d.id = s.driver_id
     LEFT JOIN assignments a ON a.run_id = r.id AND a.driver_id = d.id AND a.status = 'completed'
     LEFT JOIN orders o ON o.id = a.order_id
     GROUP BY d.id, d.vehicle, s.driver_id, r.id, r.sim_now
     ORDER BY d.id`,
  );
  const current = new Map((await readOrders(pool)).filter((order) => order.status === 'assigned' || order.status === 'picked_up').map((order) => [order.driver_id, order]));

  const late = (driver: Driver) => {
    const order = current.get(driver.id);
    return order ? minutesLate(order, now) : null;
  };
  const wanted = drivers.filter((driver) =>
    (query.zone === null || driver.zone === query.zone)
    && (query.driverStatus === null || driver.status === query.driverStatus)
    && wantedPunctuality(late(driver), query.punctuality)
    && (query.driver === null || driverRef(driver.id) === query.driver)
    && (query.order === null || current.get(driver.id)?.code === query.order));
  const rank = {
    most_late: (driver: Driver) => late(driver) ?? -Infinity,
    most_delivered: (driver: Driver) => driver.delivered,
    most_distance: (driver: Driver) => driver.km,
    deadline: null,
  }[query.sortBy ?? 'deadline'];
  if (rank) wanted.sort((a, b) => rank(b) - rank(a) || a.id - b.id);

  const rows = wanted.map((driver): Row => {
    const order = current.get(driver.id);
    return {
      driverId: driver.id,
      text: `${names.get(driver.id)}: ${order ? `${order.code}, ${lateText(order, now)}` : DRIVER_TEXT[driver.status]}` +
        (query.sortBy === 'most_delivered' ? `, ${driver.delivered} delivered` : query.sortBy === 'most_distance' ? `, ${driver.km} km` : ''),
      facts: {
        driver: driverRef(driver.id), status: DRIVER_TEXT[driver.status], vehicle: driver.vehicle, nowInZone: driver.zone,
        ...(driver.status === 'no_signal' && { minutesWithoutSignal: driver.silent_minutes }),
        ...(order && { order: order.code, orderStatus: STATE_TEXT[stateOf(order)], deliverToZone: order.zone, ...punctuality(order, now) }),
        deliveredThisShift: driver.delivered, deliveredLate: driver.delivered_late, drivenKm: driver.km,
      },
    };
  });
  const description = [
    'Drivers',
    query.driver && nameOf(query.driver, names),
    query.zone && (query.zone === 'Outside zones' ? 'outside all zones' : `now in ${query.zone}`),
    query.driverStatus && `(${DRIVER_TEXT[query.driverStatus]})`,
    query.punctuality && (query.punctuality === 'late' ? 'whose order will be late' : 'whose order is on time'),
    query.order && `with ${query.order}`,
    query.sortBy === 'most_delivered' && 'by orders delivered',
    query.sortBy === 'most_distance' && 'by distance driven',
  ];
  const first = wanted[0];
  return { ...found(description, rows), ...(rank && first && { sharingFirstPlace: wanted.filter((driver) => rank(driver) === rank(first)).length }) };
}

// ---------- Totals and suggestions ----------

async function zoneTotals(pool: Pool, query: Lookup): Promise<Found> {
  const zones = (await readZoneTotals(pool)).filter((zone) => query.zone === null || zone.name === query.zone);
  return found(['Zones', query.zone], zones.map((zone): Row => {
    const count = (status: string) => zone.drivers.filter((driver) => driver.status === status).length;
    const facts = {
      zone: zone.name, freeDrivers: count('free'), busyDrivers: count('busy'), driversWithoutSignal: count('no_signal'),
      ordersWaiting: zone.waiting, ordersActive: zone.active,
    };
    return {
      facts, driverId: null,
      text: `${zone.name}: ${facts.freeDrivers} free, ${facts.busyDrivers} busy; ${zone.waiting} orders waiting, ${zone.active} active`,
    };
  }));
}

async function shiftTotals(pool: Pool, now: Date): Promise<Found> {
  const orders = await readOrders(pool);
  const count = (matches: (order: Order) => boolean) => orders.filter(matches).length;
  const isLate = (order: Order) => (minutesLate(order, now) ?? 0) > 0;
  const facts = {
    time: clockTime(now), ordersSoFar: orders.length,
    delivered: count((order) => order.status === 'delivered'),
    deliveredLate: count((order) => order.status === 'delivered' && isLate(order)),
    cancelled: count((order) => order.status === 'cancelled'),
    waitingForDriver: count((order) => order.status === 'created'),
    withDriver: count((order) => order.status === 'assigned' || order.status === 'picked_up'),
    openAndWillBeLate: count((order) => order.status !== 'delivered' && isLate(order)),
  };
  const text = `${facts.ordersSoFar} orders: ${facts.delivered} delivered (${facts.deliveredLate} late), ${facts.withDriver} with a driver, ` +
    `${facts.waitingForDriver} waiting${facts.cancelled ? `, ${facts.cancelled} cancelled` : ''}; ${facts.openAndWillBeLate} open orders will be late`;
  return found(['This shift'], [{ facts, driverId: null, text }]);
}

async function bestDrivers(pool: Pool, osrmUrl: string, names: Map<number, string>, query: Lookup): Promise<Found> {
  // Without an order code: the waiting order that is due first
  const { rows } = await pool.query<{ id: number; code: string }>(
    `SELECT o.id, o.code FROM orders o JOIN current_run r ON r.id = o.run_id
     WHERE o.status = 'created' AND ($1::text IS NULL OR o.code = $1) ORDER BY o.deadline, o.id LIMIT 1`,
    [query.order],
  );
  const code = rows[0]?.code ?? query.order;
  const title = ['Best drivers', code ? `for ${code}` : 'for a waiting order'];
  if (!rows[0]) return found([...title, '(only possible while an order waits for a driver)'], []);
  // The formula is enough here, and saves a request to the AI
  const { drivers } = await suggestDrivers(pool, osrmUrl, null, rows[0].id);
  return found(title, drivers.map(({ driverId, reasons }, index): Row => ({
    driverId, text: `${index + 1}. ${names.get(driverId)}: ${reasons.join('; ')}`,
    facts: { rank: index + 1, driver: driverRef(driverId), reasons },
  })));
}

async function findIncidents(pool: Pool, now: Date, names: Map<number, string>, query: Lookup): Promise<Found> {
  const { rows } = await pool.query<{
    type: IncidentType; place: string; zone: string; driver_id: number; delay_s: number; delay_estimated: boolean; created_at: Date; orders: string[];
  }>(
    `SELECT i.type, i.place, i.driver_id, i.delay_s, i.delay_estimated, i.created_at,
            coalesce((SELECT z.name FROM zones z WHERE ST_Covers(z.area, i.position) ORDER BY z.id LIMIT 1), 'Outside zones') AS zone,
            ARRAY(SELECT o.code FROM incident_orders x JOIN orders o ON o.id = x.order_id
                  WHERE x.incident_id = i.id AND o.status IN ('assigned', 'picked_up') ORDER BY o.code) AS orders
     FROM incidents i JOIN current_run r ON r.id = i.run_id WHERE i.status = 'active' ORDER BY i.id`,
  );
  const wanted = rows.filter((incident) =>
    (query.zone === null || incident.zone === query.zone)
    && (query.driver === null || driverRef(incident.driver_id) === query.driver)
    && (query.order === null || incident.orders.includes(query.order)));
  const description = ['Incidents', query.zone && `in ${query.zone}`, query.driver && `reported by ${nameOf(query.driver, names)}`, query.order && `that delay ${query.order}`];
  // The driver's own words stay out of the facts, because they may contain names
  return found(description, wanted.map((incident): Row => {
    const delay = Math.round(incident.delay_s / 60);
    return {
      driverId: incident.driver_id,
      text: `${INCIDENT_NAMES[incident.type]}, ${incident.place.replace(/^Near/, 'near')}: ${delay} min, ` +
        `${incident.orders.length ? `delays ${incident.orders.join(', ')}` : 'delays no order now'} (${names.get(incident.driver_id)})`,
      facts: {
        incident: INCIDENT_NAMES[incident.type], place: incident.place, inZone: incident.zone, reportedBy: driverRef(incident.driver_id),
        reportedMinutesAgo: minutes(incident.created_at, now), delayMinutes: delay, delayIsEstimated: incident.delay_estimated,
        delayedOrders: incident.orders, delayedOrdersCount: incident.orders.length,
      },
    };
  }));
}

const nameOf = (ref: string, names: Map<number, string>) => names.get(Number(ref.slice(1))) ?? ref;

function found(description: (string | null | false)[], rows: Row[]): Found {
  const title = description.filter(Boolean).join(' ');
  const shown = rows.slice(0, MAX_ROWS);
  return {
    description: title,
    total: rows.length,
    facts: shown.map((row) => row.facts),
    evidence: { title, total: rows.length, rows: shown.map(({ driverId, text }) => ({ driverId, text })) },
  };
}

/** The running shift, or the one that just finished. */
export async function readShift(pool: Pool): Promise<{ now: Date; names: Map<number, string>; zones: string[] }> {
  const { rows } = await pool.query<{ now: Date }>('SELECT sim_now AS now FROM current_run');
  if (!rows[0]) throw new AppError(409, 'NO_SHIFT', 'No shift is running');
  const drivers = await pool.query<{ id: number; name: string }>(
    'SELECT d.id, d.name FROM driver_state s JOIN drivers d ON d.id = s.driver_id JOIN current_run r ON r.id = s.run_id ORDER BY d.id',
  );
  const zones = await pool.query<{ name: string }>('SELECT name FROM zones ORDER BY id');
  return {
    now: rows[0].now,
    names: new Map(drivers.rows.map((driver) => [driver.id, driver.name])),
    zones: [...zones.rows.map((zone) => zone.name), 'Outside zones'],
  };
}
