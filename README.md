# SeatLock — booking backend for limited-capacity events

Node.js + Express + PostgreSQL. Holds, idempotent confirms, self-releasing inventory, and a small web UI.

## How each guarantee is enforced

| | Guarantee | Mechanism (all in the database, not an `if` in app code) |
|---|---|---|
| **G1** | No oversell | `POST /events/:id/holds` runs in a transaction that does `SELECT … FROM events WHERE id=$1 FOR UPDATE`. Postgres serialises every hold for one event on that row lock. Inside the lock usage is recomputed from the rows and the insert only happens if `capacity − used ≥ n`. Racers for the last seat queue on the lock; the loser then sees the winner's hold and gets `409`. Different events never block each other. |
| **G2** | Holds release themselves | Both ways: **lazy expiry** — every capacity read/write only counts holds with `expires_at > clock_timestamp()`, so an expired hold stops counting the instant its TTL passes; plus a **background sweeper** (every 5 s) that flips stale rows to `expired`. |
| **G3** | Confirm is idempotent | `Idempotency-Key` header required. Confirm locks the hold row, then looks up `(user_id, key)` in `idempotency_keys` (primary key). First call books and stores the response; retries — even 25 in parallel — replay the stored body (`200`, header `Idempotent-Replay: true`). Same key on a different hold → `422`. A new key on an already-confirmed hold returns the same booking, never a second. |
| **G4** | Owners only | Every confirm/cancel loads the row `FOR UPDATE` and compares `user_id` to the session user → `403` otherwise. Nothing is hidden in the UI. |
| **G5** | Books reconcile | `available = capacity − active_holds − confirmed_bookings` is computed from the same `SUM` on every read (no separate counter that could drift). `GET /api/events/:id/reconcile` shows the figures. A hold is one row that changes status (`held → confirmed / cancelled / expired`), so a seat can't be counted twice. |

Time comparisons use `clock_timestamp()` (not `now()`, which is frozen at transaction start and would be stale after waiting on a lock).

## API

All except signup/login need `Authorization: Bearer <token>`.

| Method | Path | |
|---|---|---|
| POST | `/api/signup`, `/api/login`, `/api/logout` | `{email,password,name}` → `{token,user}` |
| POST | `/api/events` | `{name,capacity}` |
| GET | `/api/events` · `/api/events/:id` | live `available`, `active_holds`, `confirmed_bookings` |
| POST | `/api/events/:id/holds` | `{seats}` → hold with `expires_at`, `ttl_seconds` |
| POST | `/api/holds/:id/confirm` | header `Idempotency-Key` → booking |
| POST | `/api/reservations/:id/cancel` | cancel hold or booking (aliases: `/holds/:id/cancel`, `/bookings/:id/cancel`) |
| GET | `/api/my/reservations` | `{reservations, holds, bookings}` (also `/api/my/bookings`) |
| GET | `/api/events/:id/reconcile` | G5 audit |

Status codes: `409 sold_out` (with `available`), `410 hold_expired`, `403 forbidden`, `404`, `422 idempotency_key_reused`.

## Run locally

```bash
npm install
export DATABASE_URL=postgres://user:pass@localhost:5432/booking   # schema is created on boot
npm start                       # http://localhost:3000
```
Env: `HOLD_TTL_SECONDS` (default 120), `MAX_SEATS_PER_HOLD` (6), `SWEEP_INTERVAL_MS` (5000), `PORT`.

## Test the guarantees

```bash
HOLD_TTL_SECONDS=3 SWEEP_INTERVAL_MS=1000 npm start &
DATABASE_URL=... npm test       # 41 checks: 60 concurrent users vs 20 seats, 25 parallel confirms, ownership, expiry, SQL audit
```

## Deploy (Render + free Postgres)

1. Push this repo to GitHub.
2. Render → **New → Blueprint** → pick the repo (uses `render.yaml`; creates the web service and the database).
3. Open the `onrender.com` URL. Free instances sleep after inactivity, so open it once before submitting.

Alternative: any host + a free Neon/Supabase Postgres; just set `DATABASE_URL`.
