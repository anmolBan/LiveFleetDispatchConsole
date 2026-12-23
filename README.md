# Live Fleet Dispatch Console

A real-time dispatch system: drivers stream their location, dispatchers assign orders, and AI helps them decide.

## Status

| Part | State |
|---|---|
| Database tables and demo data | Done |
| Dispatcher login | Done |
| Assigning orders, with no double booking | Done |
| Simulator with scenarios and a simulated clock | Done |
| Live map with routes and 30-minute trails | Done |
| 30-second accept timer | Done |
| Driver app: take over a driver, accept or reject, pick up, deliver | Done |
| Creating orders in the app | Done |
| Drivers and orders per zone | Done |
| AI features | Not started |
| Dispatcher reconnects without missing events | Done |
| Driver offline sync, scale test | Not started |

## Start

You need Docker Desktop.

```
docker compose up --build
```

This starts everything, including a normal shift with 50 drivers in central Bengaluru. The first start takes a few
minutes, because it downloads the tools and prepares the road network.

Open http://localhost:3000. Two demo dispatchers are created for you; their logins are in
[backend/seed/dispatchers.json](backend/seed/dispatchers.json).

The database is on port 5433, so it does not clash with a PostgreSQL you already run.
To change ports, copy `.env.example` to `.env`.

To start again with fresh demo data (**this deletes everything in this project's database**):

```
docker compose down -v
```

## Simulator

A shift at normal speed starts by itself. Starting another one takes over from it, and the map follows.

```
docker compose run --rm simulator normal-shift --speed 10
```

| Scenario | What it is |
|---|---|
| `normal-shift` | 8 hours, 50 drivers, 240 orders |
| `quick-check` | 32 minutes, 8 drivers, 14 orders |

| Option | Meaning |
|---|---|
| `--speed 10` | Ten simulated seconds per real second. `max` does not wait at all. |
| `--drivers 100` | Number of drivers |
| `--policy manual` | You assign the orders. The default, `nearest`, gives each order to the closest free driver. |
| `--seed 5` | A different but equally repeatable shift |

Scenarios are small files in [simulator/scenarios](simulator/scenarios). They also set how often drivers reject or
ignore offers, lose signal, or report a wrong position. To go back to the standard shift: `docker compose up -d simulator`.

## Try it

**Live map**
1. Log in. Drivers move along real roads, and the header shows the simulated time and the map delay.
2. Click a driver. The purple line is their current route, and the dotted line is their last 30 minutes.
3. Grey drivers have sent no GPS for 10 simulated seconds.

**Login**
1. Open http://localhost:3000/dispatch. You are sent to the login page.
2. Log in with a demo dispatcher. Your name appears at the top right.
3. Log out, then open `/dispatch` again. You are sent back to the login page.

**Assign an order**
1. Run `docker compose run --rm simulator quick-check --policy manual --speed 2`.
2. Pick a driver under a new order. It changes to "Waiting for driver", then "Driver on the way".
3. If the driver rejects it or does not answer within 30 simulated seconds, it becomes "New" again.

**Create an order**
1. Click "New order". Choose the pickup and drop-off from the list, or choose "Choose on the map" and click a point.
2. Set how many minutes the driver has, and create it. It appears first in the list, named MAN-001 and so on.
3. Choose a driver for it. Automatic assignment never touches orders you create.

**Zones**
1. The table shows the free and busy drivers in each zone, and the waiting and active orders going to it.
   Waiting turns red when a zone has more waiting orders than free drivers.
2. Click a zone. The list shows only its orders and drivers, and other drivers fade on the map.

**Drive as one of the drivers**
1. Run `docker compose run --rm simulator quick-check --policy manual --speed 10`.
2. Open http://localhost:3000/driver in a new tab and choose a driver. You now control that driver, not the simulator.
   Clicking a driver on the dispatcher's map also offers "Open driver app".
3. In the dispatcher tab, assign an order to that driver. The offer appears in the driver tab.
4. Accept or reject it within 30 real seconds. If you do nothing, the order becomes "New" again.
5. After accepting, the vehicle drives by itself. Tap "Picked up" and later "Delivered" when you arrive.
   At 10x speed a 10-minute drive takes 1 minute.
6. "Stop driving" hands the driver back to the simulator, which finishes the order.

Closing the tab does not hand the driver back: open the driver again to carry on. If the same driver is opened in a
second tab, the first tab stops.

**Two dispatchers, one driver**
The page removes a driver from the list as soon as someone assigns them, so this is hard to do by hand.
The automated test below sends 20 requests at the same moment instead.

**Reconnect**
1. Run `docker compose restart backend` while the page is open.
2. The header shows "Reconnecting…" and recovers by itself. The simulator starts a new shift.

**Add a dispatcher** (the password needs at least 10 characters)

```
docker compose exec backend npm run dispatcher:add -- maya "Maya"
```

## Tests

You need Node 24 and the database running.

```
npm ci
docker compose up -d --wait db osrm
npm test
npm run typecheck
```

Tests create their own temporary databases and never touch the demo data. They include 20 simultaneous
assignment requests for one driver, checking that exactly one succeeds
([backend/test/assign.test.ts](backend/test/assign.test.ts)). Another test plays one scenario twice and checks that
every event and GPS reading is identical. The driver app is tested with its real connection code, including two open
tabs, a connection lost in the middle of a tap, and handing a driver over in the middle of an order.

## Measured results

Measured on Windows 11 with Docker Desktop (8 CPUs, 8 GB memory for Docker), 50 drivers:

| Speed | GPS to dispatcher, 95% within | Slowest |
|---|---|---|
| 1x | 2 ms | 4 ms |
| 20x | 50 ms | 54 ms |

Markers then glide to the new position until the next reading, for at most 1 second. The header shows the total,
about 1.0 s at normal speed. To measure it yourself while a shift is running:

```
docker compose run --rm --entrypoint node simulator src/latency.ts
```

## Development

```
docker compose up -d --wait db osrm
npm run dev --workspace backend
npm run dev --workspace web
npm start --workspace simulator -- normal-shift
```

Run the last three in separate terminals, and stop the Docker versions first if they are running
(`docker compose stop web backend simulator`).

## Credits

Road data © OpenStreetMap contributors, under the [ODbL](https://opendatacommons.org/licenses/odbl/).
The query that produced it is in [osrm/bengaluru.overpassql](osrm/bengaluru.overpassql).
