-- ===========================================================================
-- Payment Processing System schema (SQLite)
-- All timestamps are unix epoch in milliseconds (INTEGER).
-- All amounts are in the smallest currency unit (e.g. cents) as INTEGER.
-- ===========================================================================

PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

-- ---------------------------------------------------------------------------
-- payments: source of truth for every payment
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS payments (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  amount INTEGER NOT NULL CHECK (amount > 0),
  currency TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  description TEXT,
  metadata TEXT,
  status TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'PROCESSING', 'SUCCESS', 'FAILED')),
  gateway_payment_id TEXT,
  gateway_name TEXT,
  failure_reason TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  next_retry_at INTEGER,
  version INTEGER NOT NULL DEFAULT 0,
  locked_at INTEGER,
  locked_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_payments_status ON payments(status);
CREATE INDEX IF NOT EXISTS idx_payments_customer ON payments(customer_id);
CREATE INDEX IF NOT EXISTS idx_payments_next_retry ON payments(next_retry_at);
CREATE INDEX IF NOT EXISTS idx_payments_gateway_payment_id ON payments(gateway_payment_id);

-- ---------------------------------------------------------------------------
-- payment_events: append-only audit log of every state change / lifecycle event
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS payment_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  payment_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT,
  metadata TEXT,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (payment_id) REFERENCES payments(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_payment_events_payment_id ON payment_events(payment_id);
CREATE INDEX IF NOT EXISTS idx_payment_events_created_at ON payment_events(created_at);

-- ---------------------------------------------------------------------------
-- idempotency_keys: makes POST /payments safely retryable by clients
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS idempotency_keys (
  key TEXT PRIMARY KEY,
  request_hash TEXT NOT NULL,
  payment_id TEXT NOT NULL,
  response_body TEXT,
  response_status INTEGER,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  FOREIGN KEY (payment_id) REFERENCES payments(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_idempotency_expires ON idempotency_keys(expires_at);

-- ---------------------------------------------------------------------------
-- webhook_events: every inbound webhook, deduped by (event_id) for at-least-once
-- delivery semantics. Allows replay/audit of conflicting / out-of-order events.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS webhook_events (
  id TEXT PRIMARY KEY,
  payment_id TEXT,
  gateway_payment_id TEXT,
  event_type TEXT NOT NULL,
  payload TEXT NOT NULL,
  signature TEXT,
  processed INTEGER NOT NULL DEFAULT 0,
  processed_at INTEGER,
  error TEXT,
  received_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_webhook_events_payment ON webhook_events(payment_id);
CREATE INDEX IF NOT EXISTS idx_webhook_events_processed ON webhook_events(processed);
CREATE INDEX IF NOT EXISTS idx_webhook_events_gateway_payment_id ON webhook_events(gateway_payment_id);
