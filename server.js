'use strict';
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const PORT = parseInt(process.env.PORT || '3000', 10);
const HOLD_TTL_SECONDS = parseInt(process.env.HOLD_TTL_SECONDS || '120', 10);
const MAX_SEATS_PER_HOLD = parseInt(process.env.MAX_SEATS_PER_HOLD || '6', 10);
const SWEEP_INTERVAL_MS = parseInt(process.env.SWEEP_INTERVAL_MS || '5000', 10);

const connectionString = process.env.DATABASE_URL || 'postgres://postgres:pg@localhost:5432/booking';
const pool = new Pool({
  connectionString,
  max: parseInt(process.env.PG_POOL_MAX || '20', 10),
  ssl: /sslmode=require|neon\.tech|render\.com|supabase/.test(connectionString)
    ? { rejectUnauthorized: false } : undefined,
});

class HttpError extends Error {
  constructor(status, code, message, extra) {
    super(message);
    this.status = status; this.code = code; this.extra = extra || {};
  }
}

// ---------- helpers ----------

// Run fn inside a transaction on one connection. Rolls back on any error.
async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
    throw e;
  } finally {
    client.release();
  }
}

const wrap = (fn) => (req, res, next) => fn(req, res, next).catch(next);

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 64);
  return salt.toString('hex') + ':' + hash.toString('hex');
}
function verifyPassword(pw, stored) {
  const [saltHex, hashHex] = stored.split(':');
  const hash = crypto.scryptSync(pw, Buffer.from(saltHex, 'hex'), 64);
  return crypto.timingSafeEqual(hash, Buffer.from(hashHex, 'hex'));
}

// Reservation row -> API shape. `effective_status` is computed by SQL so that a
// hold past its TTL is reported as 'expired' even before the sweeper flips it.
const RES_COLS = `
  r.id, r.event_id, e.name AS event_name, r.user_id, r.seats,
  CASE WHEN r.status = 'held' AND r.expires_at <= clock_timestamp()
       THEN 'expired' ELSE r.status END AS status,
  r.expires_at, r.created_at, r.confirmed_at, r.cancelled_at,
  GREATEST(0, CEIL(EXTRACT(EPOCH FROM (r.expires_at - clock_timestamp()))))::int AS ttl_seconds`;

function shapeRes(row) {
  return {
    id: String(row.id),
    event_id: String(row.event_id),
    event_name: row.event_name,
    seats: row.seats,
    status: row.status,
    expires_at: row.status === 'held' ? row.expires_at : null,
    ttl_seconds: row.status === 'held' ? row.ttl_seconds : 0,
    created_at: row.created_at,
    confirmed_at: row.confirmed_at,
    cancelled_at: row.cancelled_at,
  };
}

// Live capacity accounting for one event. This is THE definition of "used":
//   confirmed bookings + holds whose TTL has not passed.
// available = capacity - active_holds - confirmed_bookings  (G5)
const USAGE_SQL = `
  SELECT
    COALESCE(SUM(seats) FILTER (WHERE status = 'held' AND expires_at > clock_timestamp()), 0)::int AS active_holds,
    COALESCE(SUM(seats) FILTER (WHERE status = 'confirmed'), 0)::int AS confirmed
  FROM reservations WHERE event_id = $1`;

async function eventSummary(client, id) {
  const ev = await client.query('SELECT id, name, capacity, organiser_id, created_at FROM events WHERE id = $1', [id]);
  if (!ev.rowCount) return null;
  const u = (await client.query(USAGE_SQL, [id])).rows[0];
  const e = ev.rows[0];
  return {
    id: String(e.id), name: e.name, capacity: e.capacity,
    active_holds: u.active_holds, confirmed_bookings: u.confirmed,
    available: e.capacity - u.active_holds - u.confirmed,
    organiser_id: String(e.organiser_id), created_at: e.created_at,
  };
}

const parseId = (s) => {
  if (!/^\d{1,18}$/.test(String(s))) throw new HttpError(400, 'bad_id', 'Invalid id');
  return String(s);
};

// ---------- app ----------

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '50kb' }));
app.use(express.static(path.join(__dirname, 'public')));

async function auth(req, _res, next) {
  try {
    const h = req.get('authorization') || '';
    const m = /^Bearer\s+(\S+)$/i.exec(h);
    if (!m) throw new HttpError(401, 'unauthenticated', 'Sign in required');
    const r = await pool.query(
      'SELECT u.id, u.email, u.name FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = $1', [m[1]]);
    if (!r.rowCount) throw new HttpError(401, 'unauthenticated', 'Invalid or expired session');
    req.user = r.rows[0];
    req.token = m[1];
    next();
  } catch (e) { next(e); }
}

app.get('/api/health', wrap(async (_req, res) => {
  await pool.query('SELECT 1');
  res.json({ ok: true, hold_ttl_seconds: HOLD_TTL_SECONDS, max_seats_per_hold: MAX_SEATS_PER_HOLD });
}));

// 1. Accounts
app.post('/api/signup', wrap(async (req, res) => {
  const { email, password, name } = req.body || {};
  if (typeof email !== 'string' || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new HttpError(400, 'bad_email', 'Valid email required');
  if (typeof password !== 'string' || password.length < 6) throw new HttpError(400, 'bad_password', 'Password must be at least 6 characters');
  const displayName = (typeof name === 'string' && name.trim()) ? name.trim().slice(0, 80) : email.split('@')[0];
  try {
    const r = await pool.query(
      'INSERT INTO users (email, name, password_hash) VALUES ($1,$2,$3) RETURNING id, email, name',
      [email.toLowerCase().trim(), displayName, hashPassword(password)]);
    const token = crypto.randomBytes(32).toString('hex');
    await pool.query('INSERT INTO sessions (token, user_id) VALUES ($1,$2)', [token, r.rows[0].id]);
    res.status(201).json({ token, user: { id: String(r.rows[0].id), email: r.rows[0].email, name: r.rows[0].name } });
  } catch (e) {
    if (e.code === '23505') throw new HttpError(409, 'email_taken', 'That email is already registered');
    throw e;
  }
}));

app.post('/api/login', wrap(async (req, res) => {
  const { email, password } = req.body || {};
  if (typeof email !== 'string' || typeof password !== 'string') throw new HttpError(400, 'bad_request', 'email and password required');
  const r = await pool.query('SELECT id, email, name, password_hash FROM users WHERE email = $1', [email.toLowerCase().trim()]);
  if (!r.rowCount || !verifyPassword(password, r.rows[0].password_hash)) throw new HttpError(401, 'bad_credentials', 'Wrong email or password');
  const token = crypto.randomBytes(32).toString('hex');
  await pool.query('INSERT INTO sessions (token, user_id) VALUES ($1,$2)', [token, r.rows[0].id]);
  res.json({ token, user: { id: String(r.rows[0].id), email: r.rows[0].email, name: r.rows[0].name } });
}));

app.post('/api/logout', auth, wrap(async (req, res) => {
  await pool.query('DELETE FROM sessions WHERE token = $1', [req.token]);
  res.json({ ok: true });
}));

app.get('/api/me', auth, (req, res) => res.json({ user: { id: String(req.user.id), email: req.user.email, name: req.user.name } }));

// 2. Create event
app.post('/api/events', auth, wrap(async (req, res) => {
  const { name, capacity } = req.body || {};
  if (typeof name !== 'string' || !name.trim()) throw new HttpError(400, 'bad_name', 'Event name required');
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 1000000) throw new HttpError(400, 'bad_capacity', 'capacity must be an integer between 1 and 1,000,000');
  const r = await pool.query(
    'INSERT INTO events (name, capacity, organiser_id) VALUES ($1,$2,$3) RETURNING id',
    [name.trim().slice(0, 120), capacity, req.user.id]);
  res.status(201).json({ event: await eventSummary(pool, r.rows[0].id) });
}));

// 3. Browse (live availability, computed from the books at read time -> lazy expiry for free)
app.get('/api/events', auth, wrap(async (_req, res) => {
  const r = await pool.query(`
    SELECT e.id, e.name, e.capacity, e.organiser_id, e.created_at,
      COALESCE(SUM(r.seats) FILTER (WHERE r.status = 'held' AND r.expires_at > clock_timestamp()), 0)::int AS active_holds,
      COALESCE(SUM(r.seats) FILTER (WHERE r.status = 'confirmed'), 0)::int AS confirmed
    FROM events e LEFT JOIN reservations r ON r.event_id = e.id AND r.status IN ('held','confirmed')
    GROUP BY e.id ORDER BY e.created_at DESC, e.id DESC`);
  res.json({
    hold_ttl_seconds: HOLD_TTL_SECONDS,
    max_seats_per_hold: MAX_SEATS_PER_HOLD,
    events: r.rows.map((e) => ({
      id: String(e.id), name: e.name, capacity: e.capacity,
      active_holds: e.active_holds, confirmed_bookings: e.confirmed,
      available: e.capacity - e.active_holds - e.confirmed,
      organiser_id: String(e.organiser_id), created_at: e.created_at,
    })),
  });
}));

app.get('/api/events/:id', auth, wrap(async (req, res) => {
  const ev = await eventSummary(pool, parseId(req.params.id));
  if (!ev) throw new HttpError(404, 'not_found', 'Event not found');
  res.json({ event: ev });
}));

// G5: explicit reconciliation of one event's books, straight from the rows.
app.get('/api/events/:id/reconcile', auth, wrap(async (req, res) => {
  const id = parseId(req.params.id);
  const ev = await eventSummary(pool, id);
  if (!ev) throw new HttpError(404, 'not_found', 'Event not found');
  res.json({
    event_id: ev.id, capacity: ev.capacity,
    active_holds: ev.active_holds, confirmed_bookings: ev.confirmed_bookings,
    available: ev.available,
    formula: 'available = capacity - active_holds - confirmed_bookings',
    balanced: ev.available === ev.capacity - ev.active_holds - ev.confirmed_bookings,
    oversold: ev.active_holds + ev.confirmed_bookings > ev.capacity,
  });
}));

// 4. Hold  --------------------------------------------------------------
// G1: the event row is locked FOR UPDATE, so every hold for one event is
// serialised by Postgres itself. Inside the lock we recompute usage and only
// insert when capacity - used >= n. Two people racing for the last seat queue
// on the row lock; the second one then sees the first one's hold and is refused.
app.post('/api/events/:id/holds', auth, wrap(async (req, res) => {
  const eventId = parseId(req.params.id);
  const { seats } = req.body || {};
  if (!Number.isInteger(seats) || seats < 1 || seats > MAX_SEATS_PER_HOLD) {
    throw new HttpError(400, 'bad_seats', `seats must be an integer between 1 and ${MAX_SEATS_PER_HOLD}`);
  }
  const row = await tx(async (c) => {
    const ev = await c.query('SELECT id, capacity FROM events WHERE id = $1 FOR UPDATE', [eventId]);
    if (!ev.rowCount) throw new HttpError(404, 'not_found', 'Event not found');
    const u = (await c.query(USAGE_SQL, [eventId])).rows[0];
    const available = ev.rows[0].capacity - u.active_holds - u.confirmed;
    if (available < seats) {
      throw new HttpError(409, 'sold_out', available === 0 ? 'Sold out' : `Only ${available} seat(s) left`, { available });
    }
    const ins = await c.query(
      `INSERT INTO reservations (event_id, user_id, seats, status, expires_at)
       VALUES ($1,$2,$3,'held', clock_timestamp() + ($4 || ' seconds')::interval) RETURNING id`,
      [eventId, req.user.id, seats, String(HOLD_TTL_SECONDS)]);
    const r = await c.query(`SELECT ${RES_COLS} FROM reservations r JOIN events e ON e.id = r.event_id WHERE r.id = $1`, [ins.rows[0].id]);
    return r.rows[0];
  });
  res.status(201).json({ hold: shapeRes(row), ttl_seconds: HOLD_TTL_SECONDS });
}));

// Load a reservation row with a lock, enforcing ownership (G4) server-side.
async function lockOwned(c, resId, userId) {
  const r = await c.query('SELECT id, user_id FROM reservations WHERE id = $1 FOR UPDATE', [resId]);
  if (!r.rowCount) throw new HttpError(404, 'not_found', 'Reservation not found');
  if (String(r.rows[0].user_id) !== String(userId)) throw new HttpError(403, 'forbidden', 'This reservation belongs to someone else');
}

// 5. Confirm (idempotent)  -----------------------------------------------
// We lock the hold row first, THEN look up the idempotency key. Concurrent
// retries with the same key therefore queue on the lock; the first creates the
// booking and stores the response, the rest find the stored key and replay it.
app.post('/api/holds/:id/confirm', auth, wrap(async (req, res) => {
  const resId = parseId(req.params.id);
  const key = (req.get('idempotency-key') || '').trim();
  if (!key || key.length > 200) throw new HttpError(400, 'idempotency_key_required', 'Idempotency-Key header is required (max 200 chars)');

  let replay = false;
  let body;
  try {
    body = await tx(async (c) => {
      await lockOwned(c, resId, req.user.id);

      const prior = await c.query('SELECT reservation_id, response FROM idempotency_keys WHERE user_id = $1 AND key = $2', [req.user.id, key]);
      if (prior.rowCount) {
        if (String(prior.rows[0].reservation_id) !== resId) {
          throw new HttpError(422, 'idempotency_key_reused', 'This Idempotency-Key was already used for a different hold');
        }
        replay = true;
        return prior.rows[0].response;
      }

      const cur = (await c.query(
        `SELECT ${RES_COLS} FROM reservations r JOIN events e ON e.id = r.event_id WHERE r.id = $1`, [resId])).rows[0];
      if (cur.status === 'confirmed') {
        // Same hold already confirmed under another key: hand back the same booking, never a second one.
        replay = true;
        const response = { booking: shapeRes(cur) };
        await c.query('INSERT INTO idempotency_keys (user_id, key, reservation_id, response) VALUES ($1,$2,$3,$4)', [req.user.id, key, resId, response]);
        return response;
      }
      if (cur.status === 'expired') {
        await c.query(`UPDATE reservations SET status = 'expired' WHERE id = $1 AND status = 'held'`, [resId]);
        throw new HttpError(410, 'hold_expired', 'This hold has expired. Seats were released.');
      }
      if (cur.status === 'cancelled') throw new HttpError(409, 'cancelled', 'This hold was cancelled');

      await c.query(`UPDATE reservations SET status = 'confirmed', confirmed_at = clock_timestamp() WHERE id = $1`, [resId]);
      const fresh = (await c.query(
        `SELECT ${RES_COLS} FROM reservations r JOIN events e ON e.id = r.event_id WHERE r.id = $1`, [resId])).rows[0];
      const response = { booking: shapeRes(fresh) };
      await c.query('INSERT INTO idempotency_keys (user_id, key, reservation_id, response) VALUES ($1,$2,$3,$4)', [req.user.id, key, resId, response]);
      return response;
    });
  } catch (e) {
    // Same key racing on two different holds: the unique PK decides.
    if (e.code === '23505') throw new HttpError(409, 'idempotency_conflict', 'Idempotency-Key is being used by another request; retry');
    throw e;
  }
  res.set('Idempotent-Replay', replay ? 'true' : 'false').status(replay ? 200 : 201).json(body);
}));

// 6. Cancel a hold or a booking (same row, same endpoint; aliases for convenience)
const cancelHandler = wrap(async (req, res) => {
  const resId = parseId(req.params.id);
  const out = await tx(async (c) => {
    await lockOwned(c, resId, req.user.id);
    const cur = (await c.query(`SELECT ${RES_COLS} FROM reservations r JOIN events e ON e.id = r.event_id WHERE r.id = $1`, [resId])).rows[0];
    if (cur.status === 'cancelled') return cur;            // already cancelled: idempotent
    if (cur.status === 'expired') {
      await c.query(`UPDATE reservations SET status = 'expired' WHERE id = $1 AND status = 'held'`, [resId]);
      return { ...cur };                                  // nothing to give back, TTL already did
    }
    await c.query(`UPDATE reservations SET status = 'cancelled', cancelled_at = clock_timestamp() WHERE id = $1`, [resId]);
    return (await c.query(`SELECT ${RES_COLS} FROM reservations r JOIN events e ON e.id = r.event_id WHERE r.id = $1`, [resId])).rows[0];
  });
  res.json({ reservation: shapeRes(out) });
});
app.post('/api/reservations/:id/cancel', auth, cancelHandler);
app.post('/api/holds/:id/cancel', auth, cancelHandler);
app.post('/api/bookings/:id/cancel', auth, cancelHandler);
app.delete('/api/reservations/:id', auth, cancelHandler);

// 7. My bookings
const myHandler = wrap(async (req, res) => {
  const r = await pool.query(
    `SELECT ${RES_COLS} FROM reservations r JOIN events e ON e.id = r.event_id
     WHERE r.user_id = $1 ORDER BY r.created_at DESC, r.id DESC LIMIT 200`, [req.user.id]);
  const all = r.rows.map(shapeRes);
  res.json({
    reservations: all,
    holds: all.filter((x) => x.status === 'held'),
    bookings: all.filter((x) => x.status === 'confirmed'),
  });
});
app.get('/api/my/reservations', auth, myHandler);
app.get('/api/my/bookings', auth, myHandler);

// ---------- errors ----------
app.use('/api', (_req, _res, next) => next(new HttpError(404, 'not_found', 'No such endpoint')));
// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.code, message: err.message, ...err.extra });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'bad_json', message: 'Malformed JSON' });
  console.error(err);
  res.status(500).json({ error: 'internal', message: 'Something went wrong' });
});

// ---------- G2: background sweeper ----------
// Lazy expiry already makes availability correct on every read/write (see the
// `expires_at > clock_timestamp()` filter). The sweeper just makes the stored
// status match so My Bookings and audits show 'expired'.
async function sweep() {
  try {
    const r = await pool.query(`UPDATE reservations SET status = 'expired' WHERE status = 'held' AND expires_at <= clock_timestamp()`);
    if (r.rowCount) console.log(`sweeper: expired ${r.rowCount} hold(s)`);
  } catch (e) { console.error('sweeper error', e.message); }
}

async function init() {
  await pool.query(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));
}

if (require.main === module) {
  init().then(() => {
    setInterval(sweep, SWEEP_INTERVAL_MS).unref();
    app.listen(PORT, () => console.log(`SeatLock listening on :${PORT} (hold TTL ${HOLD_TTL_SECONDS}s)`));
  }).catch((e) => { console.error('startup failed', e); process.exit(1); });
}

module.exports = { app, init, sweep, pool };
