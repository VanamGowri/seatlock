# PROMPTS.md — where the AI was wrong, and what I did about it

## Prompt 1 — the full challenge brief
Pasted the Snovasys problem statement into Claude and asked it to build the backend.
Stack chosen: Node.js + Express + PostgreSQL (matches my skills; deploys free on Render).

### Where the AI was wrong (or nearly wrong)

1. **My-bookings alias route.** To expose `/api/my/bookings` as well as `/api/my/reservations`, the first draft re-entered the Express router with `app._router.handle(...)`, mutating `req.url`. It worked in a syntax check but is a private-API hack that breaks middleware ordering.
   **Fix:** moved the handler into one named function and registered it on both paths.

2. **PowerShell command that needed admin rights.** When my machine could not resolve the Neon database host (DNS timeout), the AI suggested changing DNS with `Set-DnsClientServerAddress`. It failed with "Access to a CIM resource was not available" because I was not running PowerShell as administrator.
   **Fix:** I re-ran `nslookup`; it resolved on retry, so the DNS server had only been flaky. `npm start` then connected to Neon.

3. **Wrong format pasted into PowerShell.** I copied Neon's `.env` text (`DATABASE_URL="..."`), which PowerShell cannot run. The command must be `$env:DATABASE_URL="..."`.
   **Fix:** used the `$env:` form and the app started.

4. **Placeholder used as if it was real.** I ran the AI's example connection string (`ep-xxxx.neon.tech`) and got `ENOTFOUND`.
   **Fix:** replaced it with my real Neon connection string.

5. **A secret leaked into the chat.** I pasted my real database password while asking for help.
   **Fix:** reset the `neondb_owner` password in Neon and used the new connection string on Render, so the leaked one no longer works.

6. **Render preselected a paid plan.** The Render form had the $7/month instance selected.
   **Fix:** changed it to Free before deploying.

### Traps I checked the AI's design against (so they didn't become bugs)

7. **`now()` vs `clock_timestamp()`.** In Postgres `now()` is frozen at transaction start. A hold request that waits on the event row lock would compute its TTL and expiry checks from a time that may be seconds old. All expiry logic uses `clock_timestamp()`.
8. **Check-then-insert race (G1).** The obvious "SELECT used seats; if enough, INSERT" is exactly the oversell bug under READ COMMITTED. It is only safe because the event row is locked `FOR UPDATE` before the SELECT. Verified with a test: 60 concurrent users, 20 seats → exactly 20 winners; 40 users, 1 seat → exactly 1.
9. **Idempotency ordering (G3).** Looking up the key *before* locking the hold lets two parallel retries both miss and both try to confirm. The hold row is locked first, then the key is read. Verified with 25 parallel confirms → one `201`, twenty-four `200` replays, one booking.
10. **Expired hold on confirm.** Must be refused (`410`) even if the sweeper hasn't run yet; the check is on `expires_at`, not on the stored status.

### Result
Deployed on Render (Free plan) with a Neon Postgres database. Local test suite: 41 checks pass (concurrency, idempotency, ownership, expiry, reconcile).