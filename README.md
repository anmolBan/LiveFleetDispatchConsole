# Live Fleet Dispatch Console

A real-time dispatch system: drivers stream their location, dispatchers assign orders, and AI helps them decide.

## Status

| Part | State |
|---|---|
| Database tables and demo data | Done |
| Dispatcher login | Done |
| Assigning orders, with no double booking | Done |
| Simulator, live map, driver app | Not started |
| AI features | Not started |
| Offline sync, scale test | Not started |

## Start

You need Docker Desktop.

```
docker compose up --build
```

Open http://localhost:3000. Two demo dispatchers are created for you; their logins are in
[backend/seed/dispatchers.json](backend/seed/dispatchers.json).

The database is on port 5433, so it does not clash with a PostgreSQL you already run.
To change ports, copy `.env.example` to `.env`.

To start again with fresh demo data (**this deletes everything in this project's database**):

```
docker compose down -v
```

## Try it

**Login**
1. Open http://localhost:3000/dispatch. You are sent to the login page.
2. Log in with a demo dispatcher. Your name appears at the top right.
3. Log out, then open `/dispatch` again. You are sent back to the login page.

**Assign an order**
1. Pick a driver next to any new order. The order changes to "Waiting for driver".
2. That driver is no longer offered for other orders.

**Two dispatchers, one driver**
1. Open the page in a normal window and a private window, logged in as different dispatchers.
2. Without refreshing, give the same driver a different order in each window.
3. The second one is refused with "This driver already has an active order".

**Add a dispatcher** (the password needs at least 10 characters)

```
docker compose exec backend npm run dispatcher:add -- maya "Maya"
```

## Tests

You need Node 24 and the database running.

```
npm ci
docker compose up -d --wait db
npm test
npm run typecheck
```

Tests create their own temporary databases and never touch the demo data. They include 20 simultaneous
assignment requests for one driver, checking that exactly one succeeds
([backend/test/assign.test.ts](backend/test/assign.test.ts)).

## Development

```
docker compose up -d --wait db
npm run dev --workspace backend
npm run dev --workspace web
```

Run the last two in separate terminals, and stop the Docker versions first if they are running
(`docker compose stop web backend`).
