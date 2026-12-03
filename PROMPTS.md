# PROMPTS.md — where the AI was wrong, and what I did about it

> Keep this log as you go. Newest entries at the bottom. Edit the entries below so they match what actually happened for you.

## Prompt 1 — the full challenge brief
Pasted the Snovasys problem statement into Claude and asked it to build the backend.
Stack chosen: Node.js + Express + PostgreSQL (matches my skills; deploys free on Render).

### Where the AI was wrong (or nearly wrong)

1. **My-bookings alias route.** To expose `/api/my/bookings` as well as `/api/my/reservations`, the first draft re-entered the Express router with `app._router.handle(...)`, mutating `req.url`. It worked in a syntax check but is a private-API hack that breaks middleware ordering.
   **Fix:** moved the handler into one named function and registered it on both paths.

### Traps I checked the AI's design against (so they didn't become bugs)

2. **`now()` vs `clock_timestamp()`.** In Postgres `now()` is frozen at transaction start. A hold request that waits on the event row lock would compute its TTL and expiry checks from a time that may be seconds old. All expiry logic uses `clock_timestamp()`.
3. **Check-then-insert race (G1).** The obvious "SELECT used seats; if enough, INSERT" is exactly the oversell bug under READ COMMITTED. It is only safe because the event row is locked `FOR UPDATE` before the SELECT. I verified this with a test: 60 concurrent users, 20 seats → exactly 20 winners; 40 users, 1 seat → exactly 1.
4. **Idempotency ordering (G3).** Looking up the key *before* locking the hold lets two parallel retries both miss and both try to confirm. The hold row is locked first, then the key is read. Verified with 25 parallel confirms → one `201`, twenty-four `200` replays, one booking.
5. **Expired hold on confirm.** Must be refused (`410`) even if the sweeper hasn't run yet; the check is on `expires_at`, not on the stored status.

### Add your own entries here
- (Prompt you gave → what the AI got wrong → how you noticed → what you changed.)
