-- SeatLock schema (idempotent; applied on every boot)

CREATE TABLE IF NOT EXISTS users (
  id            BIGSERIAL PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  user_id    BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS events (
  id         BIGSERIAL PRIMARY KEY,
  name       TEXT NOT NULL,
  capacity   INTEGER NOT NULL CHECK (capacity > 0),
  organiser_id BIGINT NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One row per hold. A hold becomes a booking by flipping status to 'confirmed'.
--   held      -> counts against capacity only while expires_at > now()
--   confirmed -> counts against capacity forever (until cancelled)
--   cancelled / expired -> counts for nothing
CREATE TABLE IF NOT EXISTS reservations (
  id           BIGSERIAL PRIMARY KEY,
  event_id     BIGINT NOT NULL REFERENCES events(id),
  user_id      BIGINT NOT NULL REFERENCES users(id),
  seats        INTEGER NOT NULL CHECK (seats > 0),
  status       TEXT NOT NULL CHECK (status IN ('held','confirmed','cancelled','expired')),
  expires_at   TIMESTAMPTZ NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  confirmed_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ
);

-- Fast capacity sums: only rows that can possibly count.
CREATE INDEX IF NOT EXISTS reservations_live_idx
  ON reservations (event_id) WHERE status IN ('held','confirmed');
CREATE INDEX IF NOT EXISTS reservations_user_idx ON reservations (user_id, created_at DESC);

-- Idempotency: (user, key) can only ever map to ONE confirm result.
CREATE TABLE IF NOT EXISTS idempotency_keys (
  user_id        BIGINT NOT NULL REFERENCES users(id),
  key            TEXT   NOT NULL,
  reservation_id BIGINT NOT NULL REFERENCES reservations(id),
  response       JSONB  NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, key)
);
