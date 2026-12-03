'use strict';
// Black-box test of G1-G5 against a running server.
//   BASE_URL=http://localhost:3000 HOLD_TTL_SECONDS must be small (e.g. 3) on the server under test.
//   DATABASE_URL (optional) lets us audit the books directly in SQL at the end.
const BASE = process.env.BASE_URL || 'http://localhost:3000';
const TTL = parseInt(process.env.TEST_TTL || '3', 10);
let failed = 0, passed = 0;
const ok = (cond, msg) => { if (cond) { passed++; console.log('  PASS', msg); } else { failed++; console.log('  FAIL', msg); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(token, method, path, body, headers = {}) {
  const r = await fetch(BASE + '/api' + path, {
    method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, body: await r.json().catch(() => ({})), headers: r.headers };
}
const run = Date.now();
async function mkUser(i) {
  const r = await call(null, 'POST', '/signup', { email: `u${i}_${run}@t.dev`, password: 'secret123', name: 'U' + i });
  if (r.status !== 201) throw new Error('signup failed ' + JSON.stringify(r.body));
  return r.body.token;
}
const mkEvent = async (t, name, capacity) => (await call(t, 'POST', '/events', { name, capacity })).body.event;
const avail = async (t, id) => (await call(t, 'GET', '/events/' + id)).body.event;

(async () => {
  const N = 60;
  const users = await Promise.all(Array.from({ length: N }, (_, i) => mkUser(i)));
  const [A, B, C] = users;
  console.log(`\nSetup: ${N} users created`);

  console.log('\nAccounts / auth');
  const login = await call(null, 'POST', '/login', { email: `u0_${run}@t.dev`, password: 'secret123' });
  ok(login.status === 200 && login.body.token, 'login works');
  ok((await call(null, 'POST', '/login', { email: `u0_${run}@t.dev`, password: 'nope' })).status === 401, 'bad password -> 401');
  ok((await call(null, 'GET', '/events')).status === 401, 'browsing without sign-in -> 401');

  console.log('\nG1 - no oversell');
  const e1 = await mkEvent(A, 'Rush 20', 20);
  const rs = await Promise.all(users.map((t) => call(t, 'POST', `/events/${e1.id}/holds`, { seats: 1 })));
  const won = rs.filter((r) => r.status === 201).length;
  ok(won === 20, `60 concurrent 1-seat holds on capacity 20 -> exactly 20 succeeded (got ${won})`);
  ok(rs.filter((r) => r.status === 409).length === 40, 'the other 40 were refused with 409');
  let s = await avail(A, e1.id);
  ok(s.available === 0 && s.active_holds === 20, 'availability reads 0 / 20 held');

  const e2 = await mkEvent(A, 'Last seat', 1);
  const r2 = await Promise.all(users.slice(0, 40).map((t) => call(t, 'POST', `/events/${e2.id}/holds`, { seats: 1 })));
  ok(r2.filter((r) => r.status === 201).length === 1, 'last seat, 40 simultaneous claims -> exactly 1 winner');

  const e3 = await mkEvent(A, 'Mixed sizes', 50);
  const sizes = users.map((_, i) => 1 + (i % 6));
  const r3 = await Promise.all(users.map((t, i) => call(t, 'POST', `/events/${e3.id}/holds`, { seats: sizes[i] })));
  const taken = r3.filter((r) => r.status === 201).reduce((a, r) => a + r.body.hold.seats, 0);
  s = await avail(A, e3.id);
  ok(taken <= 50, `mixed 1-6 seat holds: ${taken} seats granted, capacity 50`);
  ok(s.available === 50 - taken && s.available >= 0, `available (${s.available}) == capacity - granted`);

  console.log('\nG3 - confirm is idempotent');
  const e4 = await mkEvent(A, 'Idem', 10);
  const h = (await call(B, 'POST', `/events/${e4.id}/holds`, { seats: 3 })).body.hold;
  const key = 'key-' + run;
  const cs = await Promise.all(Array.from({ length: 25 }, () => call(B, 'POST', `/holds/${h.id}/confirm`, null, { 'Idempotency-Key': key })));
  ok(cs.every((r) => r.status === 200 || r.status === 201), '25 parallel confirms, same key -> all 2xx');
  ok(new Set(cs.map((r) => r.body.booking.id)).size === 1, 'all returned the same booking id');
  ok(cs.filter((r) => r.status === 201).length === 1, 'exactly one created it (201), rest are replays (200)');
  const retry = await call(B, 'POST', `/holds/${h.id}/confirm`, null, { 'Idempotency-Key': key });
  ok(retry.status === 200 && retry.headers.get('idempotent-replay') === 'true', 'later retry replays stored result');
  const mine = (await call(B, 'GET', '/my/reservations')).body;
  ok(mine.bookings.filter((x) => x.event_id === e4.id).length === 1, 'My bookings shows exactly one booking for it');
  s = await avail(A, e4.id);
  ok(s.confirmed_bookings === 3 && s.available === 7, 'inventory counts the booking once (3 booked, 7 free)');
  const other = await call(B, 'POST', `/holds/${h.id}/confirm`, null, { 'Idempotency-Key': 'different-key' });
  ok(other.status === 200 && other.body.booking.id === h.id, 'new key on an already-confirmed hold -> same booking, no second one');
  ok((await call(B, 'POST', `/holds/${h.id}/confirm`)).status === 400, 'missing Idempotency-Key -> 400');
  const h2 = (await call(B, 'POST', `/events/${e4.id}/holds`, { seats: 1 })).body.hold;
  ok((await call(B, 'POST', `/holds/${h2.id}/confirm`, null, { 'Idempotency-Key': key })).status === 422, 'reusing a key for a different hold -> 422');

  console.log('\nG4 - owners only');
  ok((await call(C, 'POST', `/holds/${h2.id}/confirm`, null, { 'Idempotency-Key': 'steal' })).status === 403, "confirming someone else's hold -> 403");
  ok((await call(C, 'POST', `/reservations/${h2.id}/cancel`)).status === 403, "cancelling someone else's hold -> 403");
  ok((await call(C, 'POST', `/bookings/${h.id}/cancel`)).status === 403, "cancelling someone else's booking -> 403");
  ok((await call(B, 'POST', `/holds/999999999/confirm`, null, { 'Idempotency-Key': 'x' })).status === 404, 'unknown id -> 404');
  s = await avail(A, e4.id);
  ok(s.confirmed_bookings === 3 && s.active_holds === 1, 'refused attempts changed nothing');

  console.log('\nCancel returns seats');
  const cx = await call(B, 'POST', `/reservations/${h2.id}/cancel`);
  ok(cx.status === 200 && cx.body.reservation.status === 'cancelled', 'cancel own hold');
  s = await avail(A, e4.id);
  ok(s.available === 7, 'hold seat returned (7 free)');
  await call(B, 'POST', `/reservations/${h.id}/cancel`);
  s = await avail(A, e4.id);
  ok(s.available === 10 && s.confirmed_bookings === 0, 'cancelling the booking returns its 3 seats (10 free)');
  ok((await call(B, 'POST', `/reservations/${h.id}/cancel`)).status === 200, 'cancel twice is harmless');
  s = await avail(A, e4.id);
  ok(s.available === 10, 'double cancel did not double-return seats');

  console.log(`\nG2 - holds release themselves (TTL ${TTL}s)`);
  const e5 = await mkEvent(A, 'Expiry', 2);
  const hx = (await call(B, 'POST', `/events/${e5.id}/holds`, { seats: 2 })).body;
  ok(hx.ttl_seconds === TTL && hx.hold.ttl_seconds > 0 && hx.hold.expires_at, `hold carries a visible TTL (${hx.hold.ttl_seconds}s) and expires_at`);
  ok((await call(C, 'POST', `/events/${e5.id}/holds`, { seats: 1 })).status === 409, 'while held, others are refused');
  await sleep((TTL + 1) * 1000);
  s = await avail(A, e5.id);
  ok(s.available === 2 && s.active_holds === 0, 'after TTL the seats are available again');
  const late = await call(B, 'POST', `/holds/${hx.hold.id}/confirm`, null, { 'Idempotency-Key': 'late' });
  ok(late.status === 410, 'confirming an expired hold -> 410');
  ok((await call(C, 'POST', `/events/${e5.id}/holds`, { seats: 2 })).status === 201, 'someone else can now book those seats');
  const my = (await call(B, 'GET', '/my/reservations')).body.reservations.find((x) => x.id === hx.hold.id);
  ok(my && my.status === 'expired', 'My bookings reports it as expired');

  console.log('\nValidation');
  ok((await call(A, 'POST', `/events/${e5.id}/holds`, { seats: 0 })).status === 400, 'seats=0 -> 400');
  ok((await call(A, 'POST', `/events/${e5.id}/holds`, { seats: 1.5 })).status === 400, 'seats=1.5 -> 400');
  ok((await call(A, 'POST', `/events`, { name: 'x', capacity: -3 })).status === 400, 'negative capacity -> 400');

  console.log('\nG5 - the books reconcile');
  const evs = (await call(A, 'GET', '/events')).body.events.filter((e) => [e1.id, e2.id, e3.id, e4.id, e5.id].includes(e.id));
  ok(evs.every((e) => e.available === e.capacity - e.active_holds - e.confirmed_bookings), 'available == capacity - holds - confirmed for every event');
  ok(evs.every((e) => e.active_holds + e.confirmed_bookings <= e.capacity), 'never above capacity');
  for (const e of evs) {
    const rc = (await call(A, 'GET', `/events/${e.id}/reconcile`)).body;
    if (!rc.balanced || rc.oversold) ok(false, `reconcile ${e.id}`);
  }
  ok(true, 'reconcile endpoint balanced, nothing oversold');

  if (process.env.DATABASE_URL) {
    const { Pool } = require('pg');
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    const bad = await pool.query(`
      SELECT e.id, e.capacity, COALESCE(SUM(r.seats),0) AS used
      FROM events e LEFT JOIN reservations r ON r.event_id = e.id
        AND (r.status='confirmed' OR (r.status='held' AND r.expires_at > clock_timestamp()))
      GROUP BY e.id HAVING COALESCE(SUM(r.seats),0) > e.capacity`);
    ok(bad.rowCount === 0, 'SQL audit across ALL events: zero events above capacity');
    await pool.end();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
