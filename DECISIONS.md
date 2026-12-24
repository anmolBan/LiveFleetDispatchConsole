# Decisions

## One active order per driver
- **Options:** one order at a time, or several stacked orders.
- **Chosen:** one. It matches "two dispatchers must not both succeed" and keeps ETAs simple.
- **Trade-off:** less realistic than couriers who carry several parcels.

## The database prevents double booking
- **Options:** check in code first, lock rows, or a unique index.
- **Chosen:** partial unique indexes on `assignments`, one per driver and one per order.
- **Why:** checking first leaves a gap between the check and the write. The index holds even if the code has a bug.
- **Checked:** with the driver index removed, all 20 simultaneous requests succeed and the test fails.

## Order status and assignment status are separate
- The order follows the brief: created, assigned, picked up, delivered.
- The assignment records the offer: offered, accepted, rejected, expired and so on.
- **Trade-off:** two statuses to keep in step, but rejected offers stay on record.

## Numbered event log with a locked counter
- **Options:** a PostgreSQL sequence, or a counter row.
- **Chosen:** a counter row, updated in the same transaction as the change.
- **Why:** sequence numbers can become visible out of order, so a reconnecting dispatcher could miss an event.
- **Trade-off:** order changes are saved one at a time. GPS updates do not use this log.

## Login: server-side sessions
- **Options:** signed tokens (JWT), a hosted login service, or sessions in our database.
- **Chosen:** sessions in PostgreSQL, with an HttpOnly cookie that lasts 12 hours.
- **Why:** logging out really ends the session, page scripts cannot read the cookie, and no outside service is needed.
- **Trade-off:** one small database lookup per request.
- Passwords are hashed with scrypt, which is built into Node. Only a hash of each session token is stored.
- Login attempts are limited to 10 a minute per username. Someone could use that to briefly block a colleague from logging in.
- There is no public sign-up, because anyone could then dispatch drivers. Accounts are added by command.
- Drivers do not log in: the brief asks that anyone can open the app as any simulated driver.

## Next.js for screens, Fastify for the backend
- **Options:** React with Vite, or Next.js; backend code inside Next.js, or separate.
- **Chosen:** Next.js for screens only. Fastify owns every rule, because live connections and timers need a process that is always on.
- **Trade-off:** Next.js is heavier than Vite, and its server features are mostly unused here.

## TypeScript without a build step in the backend
- Node 24 runs TypeScript directly, so the backend has no compile step. `npm run typecheck` checks the types.

## WebSockets instead of MQTT
- **Options:** MQTT with Mosquitto, or WebSockets into the backend.
- **Chosen:** WebSockets.
- **Why:** MQTT can redeliver messages, but we would still need our own event numbers and "saved" confirmations.
- **Trade-off:** WebSockets alone do not connect several backends. Redis does that, see the next section.

## Redis carries work and news between backends
- **Options:** one backend only, PostgreSQL's own notifications, or Redis.
- **Chosen:** Redis, with two backends by default. The simulator, a dispatcher and a driver can each be connected to a different one.
- **One backend plays the shift**, the one the simulator reached. All others put work for it in a queue: offers, cancelled orders,
  incidents and messages from driver apps. It handles them one at a time, in order.
- **Why only one:** each simulated second must be finished before the next. Two backends playing the same shift would have to
  agree on every step, which costs more than it brings.
- **Nothing important lives only in Redis.** Orders and events are saved in PostgreSQL first, so Redis keeps nothing on disk. After a
  lost connection the backends read missed events from the database, and driver apps send unconfirmed taps again.
- **If that backend dies,** the simulator reconnects to the other one. Measured once: 3.2 seconds until the new shift ran.
- Login attempts are counted in Redis too, so two backends do not allow twice as many.
- **Measured:** passing positions through Redis adds roughly 15 ms to the map delay with 4,000 drivers, and no measurable work.
- **Trade-off:** one more service that must run. Without Redis, logging in and live updates stop until it is back. The shift itself carries on.
- **Trade-off:** a second backend adds safety and room for more people, not more drivers: one backend still saves all GPS readings.
- **Trade-off:** a shift is not resumed after a failure, it starts again. The simulator keeps its own state only in memory.

## The simulator owns the clock
- **Options:** real time everywhere, or a simulated clock.
- **Chosen:** each simulated second is one message, and the next starts only after the backend confirms it.
- **Why:** outcomes do not depend on computer speed, so a scenario repeats exactly, and slow AI answers will not distort the comparison.
- **Trade-off:** a slow backend slows the shift down instead of falling behind. The scale test therefore measures the work per second.
- All readings of one second travel in one message, so this does not test thousands of separate phone connections.
- If the backend restarts, the simulator starts a new shift instead of resuming.

## Zone totals are counted by PostGIS
- **Options:** count in the browser from the live positions, or ask the database.
- **Chosen:** one database query, repeated every 2 seconds and after each order change.
- **Why:** every dispatcher sees the same numbers, and the AI copilot can use the same query later.
- **Trade-off:** a driver who crosses a border is counted in the new zone up to 2 seconds late.
- Drivers count where they are now. Orders count where they are delivered.
- A driver without an order and without signal for a minute is not counted as free. Automatic assignment uses the same rule.

## Orders created by hand are assigned by hand
- **Chosen:** automatic assignment skips them, so the dispatcher who created one can choose the driver.
- **Trade-off:** nobody gets the order if the dispatcher forgets it. It stays among the first in the list until then.

## Cancelling means different things for dispatchers and drivers
- **Dispatcher:** the order is cancelled for good. **Driver:** the order goes back to "New", because the customer still wants it.
- Both work only until pickup. After that the driver holds the parcel, and it would have to be returned, which this app does not cover.
- A driver who cancelled an order is not asked for it again for 10 minutes. The dispatcher can still choose them by hand.
- If a cancel and an accept or pickup happen at the same moment, both lock the order first, so one of them wins and the other is told.
- **Trade-off:** drivers can cancel as often as they like. Every time is in the event log, but nothing limits it.

## Arrival times follow the drive
- **Options:** keep the time calculated at accepting, ask the road server again every few seconds, or measure progress on the known route.
- **Chosen:** progress on the known route, by distance driven, checked every 10 simulated seconds.
- **Why:** it needs no extra route requests, and noise in the GPS position does not make the time jump.
- It is saved and shown only when it moves by 30 seconds or more. Otherwise every page would get constant tiny changes.
- A driver who stands at a stop keeps the planned time until it can no longer be reached. From then on it moves back.
- **Trade-off:** a driver who leaves the route is not given a new one, so the time is less exact for them.

## PostgreSQL's JIT is off
- The planner thinks geometry functions are expensive, so it compiled small queries before running them.
- **Measured:** the zone query took 459 ms with JIT and 2 ms without.

## 30 seconds to accept
- A person gets 30 real seconds. A simulated driver gets 30 simulated seconds, so results are the same at any speed.
- If someone takes over a driver while an offer is open, they get the full 30 seconds once. Reopening the page adds nothing.

## The driver app is a web page that does the driving itself
- **Options:** the page only shows buttons while the simulator moves the vehicle, or the page moves the vehicle and reports its own GPS.
- **Chosen:** the page does it, with the same route-following code as the simulator.
- **Why:** a real phone knows its position without a connection. Offline use needs GPS readings that are made on the device.
- **Trade-off:** the backend trusts the position it receives, as it would with a phone.

## One controller per driver
- Taking over raises a number stored with the driver. A page that reconnects must show the current number, so an old tab cannot take the driver back.
- The backend ignores whatever the simulator sends for that driver, plus one more second after the hand-back, because that second may already have been written.
- A lost connection or closed tab does not end control. Otherwise the simulator would start driving while the phone is only out of coverage.
- **Trade-off:** a driver whose tab was closed stays parked until someone opens it again or a new shift starts. Any open order waits with them.

## Driver updates go through an outbox
- GPS readings and taps wait in a list until the backend confirms them, and are sent again after a lost connection.
- Every tap has its own ID and every reading its own time, so sending one twice changes nothing.
- The list is only in memory so far. Closing or reloading the page while offline loses it.

## Routes are stored outside the driver's row
- PostgreSQL writes a new copy of a row on every update. With the route inside it, each GPS reading copied several kB.
- **Measured:** 8 drivers grew the table to 26 MB within minutes, and a sped-up shift fell from 60x to 28x. Now it stays at 8 kB and holds about 70x.

## Positions may be skipped, events may not
- Positions go out at most five times a second, newest only. A slow browser skips some.
- Events are sent in number order. After a lost connection the browser asks for everything after its last number.

## Bad GPS readings are stored but not shown
- A reading is bad if it admits to an error above 100 m, or needs a speed above 162 km/h.
- **Trade-off:** small errors still pass, so markers can sit a few metres beside the road.

## Distance driven comes from the simulator
- Adding up noisy GPS points overstates distance. Each reading carries an odometer value instead.

## Own OSRM server with a small road file
- **Options:** the public OSRM server, a paid API, or our own.
- **Chosen:** our own, with 5 MB of Bengaluru roads stored in the repository.
- **Why:** no limits, and reviewers do not depend on a download service. All of southern India would be 562 MB.
- **Trade-off:** drivers cannot leave the mapped area, and travel times ignore live traffic.

## AI ranks drivers, our code calculates the facts
- **Options:** let the AI look at raw data and answer freely, use only a formula, or give the AI finished figures to judge.
- **Chosen:** our code finds free drivers, real road times and deadline margins. The AI ranks the best six and explains its choice.
- **Why:** language models are unreliable at arithmetic and may invent things. The listed reasons are always our own figures.
- An answer that names an unknown driver is refused. A sentence with a number that is not in the facts is not shown.
- **Trade-off:** a sentence can still describe a correct number badly, so the figures are always shown next to it.
- If no AI answers, the formula ranks: minutes to the pickup, plus 3 for every minute late, plus the extra minutes that
  another waiting order would lose if this driver were used here.

## Groq for AI, only when asked
- **Options:** Groq, Google Gemini, or a model on the reviewer's own computer.
- **Chosen:** Groq. One free key covers both text and speech, answers take about a second, and no large download is needed.
- **Trade-off:** each model allows only 100 requests a day. So suggestions are made on request, not for every order, a
  second and third model take over when one is used up, and every answer is saved and reused for the same question.
- Only driver numbers, order codes and travel figures are sent, never names.

## The database container has an init process
- PostgreSQL restarted itself twice while the computer was overloaded, cutting every connection.
- **Cause:** Docker gave up on a slow health check, PostgreSQL adopted the leftover process, and took its end for a crash of its own.
- **Chosen:** `init: true`, so another process handles leftovers.
- **Checked:** the same leftover process restarts PostgreSQL without this setting and does nothing with it.

## Comparing AI with the nearest-driver rule
- **Chosen:** play the same shift once per method and change only the choice of driver.
- A third method, our formula without AI, shows whether an improvement comes from the AI or from better figures.
- The simulated clock stands still while the AI thinks, so its speed does not change the result. In real life an answer takes about a second.
- When the limit per minute is used up, a comparison waits for the same model instead of switching to another one.
- The scenario has too few drivers on purpose. In a trial with 12 drivers the nearest-driver rule alone got 38 and 40 of 40 on time, which leaves nothing to improve.
- **Trade-off:** the AI played three shifts because of the daily limit. The formula played ten, to separate skill from luck.
- The AI's answers are stored in the repository and found again by the exact question. Changing the instructions or the
  scenario needs a key and new answers: run `compare`, then `npm run ai:save --workspace backend`.

## A driver who missed an order can be asked again
- **Options:** never offer the same order to the same driver again, or allow it after a while.
- **Chosen:** after 10 minutes. With "never", an order that everyone had refused once was stuck for the rest of the shift.

## The copilot looks things up, it does not know things
- **Options:** give the AI all shift data and let it answer, let it write SQL, or let it choose from fixed lookups.
- **Chosen:** six fixed, read-only lookups. The AI fills in their filters, our code runs them, and the AI words the answer.
- **Why:** AI-written SQL could read or change anything, and language models filter and count badly. Here our code does both.
- **Against invented answers:** an answer that mentions a driver, order or number that was not looked up is refused.
  The next model is asked, and if none gives a valid answer, our code writes a plain one. The data is always shown below the answer.
- **Trade-off:** it can only answer what the lookups cover, and says so otherwise. A sentence can also still combine
  correct facts wrongly, which is why the data is shown.
- Driver names are replaced by numbers such as D12 before anything is sent to the AI, and put back afterwards.
- "Late" uses the current arrival time, which follows the drive. If that time has passed, the current time counts.
- Ready-made questions need no AI, so a demonstration never depends on the free limit.

## Voice notes: two AI steps, and our code decides what they mean
- **Steps:** Whisper turns speech into text, a language model turns the text into type, place and delay, and our code does the rest.
- **Why two steps:** the dispatcher sees the driver's own words, a typed message takes the same path, and each step can be checked.
- **Against invented details:** the AI must quote the words that name the place and the delay. What it cannot quote counts as not said.
  Then the driver's GPS position and the usual delay for that type are used, and the page says that the delay is only the usual one.
- **Silence and noise:** Whisper invents sentences for them. A text it is unsure of is refused, and so is a text that reports no problem.
  In testing, silence and plain noise were refused, and speech was understood even with noise louder than the voice.
  The voice in these tests was a computer voice, so real accents may do worse.
- **Privacy:** recordings are not stored, only the text. They do go to Groq, including any name the driver says.

## Which orders an incident delays
- The driver who reports it on the spot is always delayed. Traffic, accidents, closed roads and weather also delay every
  order whose remaining route passes within 300 to 1500 m. A breakdown or a customer problem delays only that driver.
- **Places:** if the driver names a known place more than 2.5 km away, the incident is there. Otherwise the GPS position is more exact.
- **Two reports, one jam:** the longest delay counts. They are not added up.
- The delay is stored next to the ETA, so solving the incident takes exactly that delay off again.
- It is checked again every 10 simulated seconds. Once a driver is past the incident, their delay disappears.
- An incident ends when the dispatcher clicks "Solved", or by itself after an hour or its own delay, whichever is longer.
- **Trade-off:** drivers are not sent around the incident, and the simulated cars do not slow down. Only the expected arrival changes.
- **Trade-off:** only the 12 well-known places of this city are recognised by name.

## What counts as "broken" in the scale test
- **Options:** wait for a crash, or set a limit that a dispatcher would notice.
- **Chosen:** a limit. Drivers send GPS every second, so the work for one second must fit into one second, or real phones would
  fall further behind every second. The map must also follow within 2 seconds, as the brief asks.
- The backend reports how long it spent on each part, so the test can show what broke first instead of guessing.
- **A number must hold for two minutes.** The first version measured only 20 seconds and reported 8,000 and 10,000 drivers.
  With 8,000 the disk fell behind after about a minute, so that number was wrong.
- **Trade-off:** the result depends on the computer and changes a little from run to run.

## What the scale test changed
- **Statistics after a new shift:** PostgreSQL still thought the driver table was nearly empty and compared every reading with
  every driver. The first save took 22 seconds with 8,000 drivers. Refreshing the statistics at the start fixed it.
- **Setting off:** at most 25 idle drivers per second start a new drive. Before, thousands of routes arrived in the first
  second in one message, which is not how a real fleet behaves.
- **Not done:** the limit is far above the 50 drivers of a normal shift. To go further, the GPS history would be written
  separately from the live positions, in larger batches, and old history would be deleted.
