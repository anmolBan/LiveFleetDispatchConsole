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
