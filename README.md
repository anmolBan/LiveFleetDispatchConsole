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
| Cancelling an order, as dispatcher or driver | Done |
| Arrival times that follow the drive | Done |
| Two backends that share work through a Redis queue | Done |
| Creating orders in the app | Done |
| Drivers and orders per zone | Done |
| AI: best three drivers for an order, with reasons | Done |
| AI: comparison with the nearest-driver rule | Done |
| AI: copilot that answers questions from live data | Done |
| AI: voice notes become incidents that change arrival times | Done |
| Dispatcher reconnects without missing events | Done |
| Scale test: more drivers until something breaks | Done |
| Driver offline sync | Not started |

## Start

You need Docker Desktop.

```
docker compose up --build
```

This starts everything, including a normal shift with 50 drivers in central Bengaluru. The first start takes a few
minutes, because it downloads the tools and prepares the road network.

Open http://localhost:3000. Two demo dispatchers are created for you; their logins are in
[backend/seed/dispatchers.json](backend/seed/dispatchers.json).

The database is on port 5433 and Redis on port 6380, so they do not clash with ones you already run.
To change ports, copy `.env.example` to `.env`.

**AI key (optional).** Create a free key at https://console.groq.com and put it in a file named `.env` in this folder,
then run `docker compose up -d` again. Without a key everything still works, with simpler rules instead of AI.

```
GROQ_API_KEY=your-key
```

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
| `comparison` | 10 drivers, 40 orders in 90 minutes; used by `compare` below |
| `scale-test` | Adds drivers until something breaks; see below |

| Option | Meaning |
|---|---|
| `--speed 10` | Ten simulated seconds per real second. `max` does not wait at all. |
| `--drivers 100` | Number of drivers |
| `--policy manual` | You assign the orders. The default, `nearest`, gives each order to the closest free driver. `score` lets our formula choose, and `ai` lets the AI choose. |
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

**Cancel an order**
1. Run `docker compose run --rm simulator quick-check --policy manual --speed 2` and assign an order.
2. As dispatcher: click "Cancel order" under it, then "Yes, cancel it". The order is cancelled for good, and its driver is
   free again. This works until the parcel is picked up.
3. As driver: open the driver app (see "Drive as one of the drivers"), accept an order, then tap "Cancel this order".
   The order becomes "New" again, so another driver can take it. This also works only before pickup.

**Arrival times that follow the drive**
1. Run `docker compose run --rm simulator quick-check --policy manual --speed 4`, open a driver app and accept an order.
2. When you arrive at the pickup, do not tap "Picked up". On the dispatcher page the ETA starts to move back,
   and turns into "late" once it passes the deadline.

**Create an order**
1. Click "New order". Choose the pickup and drop-off from the list, or choose "Choose on the map" and click a point.
2. Set how many minutes the driver has, and create it. It appears first in the list, named MAN-001 and so on.
3. Choose a driver for it. Automatic assignment never touches orders you create.

**Driver suggestions**
1. Run `docker compose run --rm simulator quick-check --policy manual --speed 1`, so new orders wait for you.
2. Click "Suggest drivers" under a new order. You get the best three free drivers, each with reasons: minutes to the
   pickup by road, time left before the deadline, and whether another order needs that driver more.
3. The box says "Ranked by AI", or "without AI" when there is no key or the free limit is used up.
4. Click "Assign" next to the driver you want.

**Copilot**
1. Run `docker compose run --rm simulator normal-shift --drivers 8 --speed 20`. Too few drivers, so orders become late.
2. After about a minute, type a question at the top right, such as "Which drivers in South Zone will miss their deadline?",
   and then "and in East Zone?".
3. Click a driver in the answer to see them on the map. Open "Data" to see what the answer is based on.
4. Try something it must refuse: "Is Sunil Mehta late?", "Give ORD-013 to Diya Rao" or "What is the weather?".
5. The ready-made questions also work without an AI key.

**Voice notes and incidents**
1. Run `docker compose run --rm simulator normal-shift --drivers 14 --speed 2`. After about half a minute, click a blue driver on
   the map and choose "Open driver app".
2. Click "Report a problem", then "Record a voice note", and say for example:
   "There is an accident near Koramangala, about twenty five minutes." Click "Stop and send". Hindi, Kannada and other languages work too.
3. On the dispatcher page the incident appears at the top right with the driver's words, the delay, and every order that now arrives later.
   The red circle on the map shows how far it reaches. Orders of other drivers whose route passes the circle are delayed as well.
4. Click "Solved". The extra delay is taken off the arrival times again.
5. Without a microphone or an AI key, type the message instead. Without AI, only plain English words such as "accident" or "puncture" are understood.

Browsers allow the microphone only on `localhost` or over https. A phone that opens this page by IP address can type, but not record.

**AI against the nearest-driver rule** (about 4 minutes)
1. Run `docker compose run --rm simulator compare`. It plays the same 40 orders three times and prints a table.
2. No key is needed: the AI's answers for shifts 1 to 3 are stored in
   [backend/seed/ai-answers.json](backend/seed/ai-answers.json).
3. `compare --shifts 10 --without-ai` plays ten different shifts with the two methods that need no AI (about 25 minutes).
4. Driver pages cannot take over a driver meanwhile. Please also do not assign orders by hand until it has finished.
5. Bring back the normal shift with `docker compose up -d simulator`.

**Scale test** (10 to 15 minutes)
1. Plug in a laptop and close other programs. On battery the number is much lower.
2. Run `docker compose run --rm simulator scale-test`. It doubles the number of drivers until something breaks, lowers it until
   the system holds it for two minutes, and prints what broke first.
3. To see many drivers on the map, run `docker compose run --rm simulator normal-shift --drivers 2000` and open the dispatcher page.
4. Bring back the normal shift with `docker compose up -d simulator`.

Each scale test leaves several hundred MB of GPS history in the database. `docker compose down -v` removes it together with all other data.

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
1. Run `docker compose restart backend` while the page is open. This restarts both backends.
2. The header shows "Reconnecting…" and recovers by itself. The standard shift starts again. If you had started another one,
   run `docker compose up -d simulator`.

**One of two backends fails**
1. These commands make sure that the second backend plays the standard shift. Run them one after another:

   ```
   docker stop fleet-dispatch-backend-1
   docker compose restart --no-deps simulator
   docker start fleet-dispatch-backend-1
   ```
2. Wait 15 seconds, open the dispatcher page, and run `docker kill fleet-dispatch-backend-2`.
3. The first backend takes over within seconds, and open pages recover by themselves. The shift starts again from the beginning.
4. Bring the second backend back with `docker compose up -d`.

Only the standard shift starts again by itself. After a failure, a shift that you started with `docker compose run` stays stopped.

**Add a dispatcher** (the password needs at least 10 characters)

```
docker compose exec backend npm run dispatcher:add -- maya "Maya"
```

## Tests

You need Node 24, and the database, Redis and the road server running.

```
npm ci
docker compose up -d --wait db osrm redis
npm test
npm run typecheck
```

Tests create their own temporary databases and never touch the demo data. They include 20 simultaneous
assignment requests for one driver, checking that exactly one succeeds
([backend/test/assign.test.ts](backend/test/assign.test.ts)). Another test plays one scenario twice and checks that
every event and GPS reading is identical. The driver app is tested with its real connection code, including two open
tabs, a connection lost in the middle of a tap, and handing a driver over in the middle of an order. Other tests run two
backends, stop the one that plays the shift, and cut every connection to Redis
([backend/test/backends.test.ts](backend/test/backends.test.ts)). A stand-in replaces
the AI, so tests need no key and use none of the free limit.

## Measured results

Measured on Windows 11 with Docker Desktop (8 CPUs, 8 GB memory for Docker), 50 drivers:

| Speed | GPS to dispatcher, 95% within | Slowest |
|---|---|---|
| 1x | 3 ms | 4 ms |
| 20x | 48 ms | 52 ms |

Markers then glide to the new position until the next reading, for at most 1 second. The header shows the total,
about 1.0 s at normal speed. To measure it yourself while a shift is running:

```
docker compose run --rm --entrypoint node simulator src/latency.ts
```

### How many drivers until something breaks

**It holds 6,750 drivers and breaks with 9,000. Saving GPS readings in the database takes the largest part of the time.**

Every driver sends its GPS once a second, at normal speed. "Broken" means that the work for one second takes longer than a
second, or that 5% of map updates need more than the 2 seconds allowed. Same computer as above, plugged in, with a new database
and two backends:

| Drivers | Measured for | Work per second | Of that, saving GPS | Map delay, 95% within | Result |
|---|---|---|---|---|---|
| 1,000 | 20 s | 113 ms | 35 ms | 1.0 s | Works |
| 2,000 | 20 s | 443 ms | 152 ms | 1.7 s | Works at the second try |
| 4,000 | 20 s | 439 ms | 208 ms | 2.0 s | Works |
| 6,750 | 2 min | 358 ms | 183 ms | 1.1 s | **Works** |
| 8,000 | 20 s | 467 ms | 253 ms | 1.1 s | Works only for a short time |
| 9,000 | 2 min | 660 ms | 368 ms | 2.0 s | **Too slow** (just above the limit) |
| 12,000 | 17 s | 1182 ms | 644 ms | 2.7 s | Too slow, twice |

- **The number depends heavily on the computer.** An earlier run, before Redis and the second backend, held 5,063. Another run held only
  2,250, while the computer was short of memory and Windows kept moving memory to the disk. In the run above, 2,000 drivers failed
  once for a moment, although 6,750 worked for two minutes.
- **Redis is not what limits it.** Measured with 4,000 drivers, four times with each version, one after the other: 221 to 273 ms of work per
  second without Redis, 221 to 254 ms with it. The map delay grew by roughly 15 ms.
- **Why the database:** every reading is stored forever and also moves the driver. After a while the disk falls behind.
  Only the two-minute number is reliable.
- **The browser does not break first**, it only gets less smooth. The markers are redrawn about 10 times a second with 2,000 drivers,
  7 times with 4,000 and 3 times with 8,000. This was measured by hand, on battery.
- **Not covered:** all readings of one second arrive in one message, so this does not test thousands of separate phone
  connections. The simulator runs on the same computer and takes part of its power.

### AI suggestions against the nearest-driver rule

Same orders, same drivers, and oldest order first. Only the choice of driver differs. 40 orders and 10 drivers per shift;
all orders were delivered.

| Shifts | Method | On time | Minutes late, total | Average delivery | Distance |
|---|---|---|---|---|---|
| 1 to 3 | Nearest driver | 101 of 120 (84.2%) | 105 | 31.0 min | 2150 km |
| 1 to 3 | AI suggestions | 104 of 120 (86.7%) | 107 | 30.3 min | 2129 km |
| 1 to 3 | Our formula | 104 of 120 (86.7%) | 107 | 30.3 min | 2129 km |
| 1 to 10 | Nearest driver | 323 of 400 (80.8%) | 518 | 32.6 min | 7210 km |
| 1 to 10 | Our formula | 325 of 400 (81.3%) | 554 | 32.4 min | 7212 km |

**Result: a tie.** The AI delivered 3 more of 120 orders on time and drove 1% less, but that is luck, not skill:

- The AI got the same result as our formula in every shift it played, and over ten shifts the formula's lead disappears.
  Single shifts went both ways: from 2 more orders on time to 3 fewer.
- With 10 drivers for 40 orders, usually only one driver was free. In 84 of 120 cases there was nothing to choose.
- In all 36 real choices the AI took the driver who was quickest by road. That is often also the nearest one.
- Orders wait because no driver is free, about 4 minutes on average. Choosing **which waiting order** a freed driver gets
  could matter more than choosing the driver. All methods here take the oldest order first.

What the AI adds today is the explanation for the dispatcher, not better results.

The number of drivers was chosen with the nearest-driver rule only, before any other result was known. In this scenario
drivers always accept and stops always take a minute, so luck in those does not favour a method.

## Development

```
docker compose up -d --wait db osrm redis
npm run dev --workspace backend
npm run dev --workspace web
npm start --workspace simulator -- normal-shift
```

Run the last three in separate terminals, and stop the Docker versions first if they are running
(`docker compose stop web backend simulator`).

## Credits

Road data © OpenStreetMap contributors, under the [ODbL](https://opendatacommons.org/licenses/odbl/).
The query that produced it is in [osrm/bengaluru.overpassql](osrm/bengaluru.overpassql).
