# Payment Processing System

A resilient payment-processing service that simulates real-world payment-gateway behavior. Built to demonstrate strong backend fundamentals: idempotency, optimistic + pessimistic concurrency control, retries with exponential backoff, circuit breaking, webhook handling with deduplication, and a complete audit trail.

Stack: **Node.js 18+, TypeScript, Express, SQLite (WAL), Jest.** Zero external services required to run or test.

---

## Table of Contents

1. [Quick Start](#quick-start)
2. [Architecture](#architecture)
3. [Payment Lifecycle](#payment-lifecycle)
4. [API Reference](#api-reference)
5. [Design Decisions](#design-decisions)
6. [Edge Cases Handled](#edge-cases-handled)
7. [Testing](#testing)
8. [Configuration](#configuration)
9. [Production Hardening (what would change)](#production-hardening)

---

## Quick Start

```bash
# 1. Install
npm install

# 2. Run the test suite (uses in-memory SQLite, no setup needed)
npm test

# 3. Boot the server
cp .env.example .env
npm run dev          # ts-node-dev, hot reload
# or
npm run build && npm start

# 4. Run the in-process end-to-end demo
npm run demo
```

The server listens on `http://localhost:3000` by default.

---

## Architecture

```
┌──────────────┐   POST /payments         ┌────────────────────┐
│   Client     │ ───────────────────────▶ │  PaymentService    │
│              │   (Idempotency-Key)      │                    │
└──────────────┘                          │  - validate        │
        ▲                                 │  - reserve key     │
        │                                 │  - INSERT payment  │
        │                                 └─────────┬──────────┘
        │                                           │
        │                                           ▼
        │                                  ┌────────────────┐
        │  GET /payments/:id               │  payments DB   │
        │ ◀──────────────────────────────  │  (SQLite WAL)  │
        │                                  └────────┬───────┘
        │                                           │
        │                          poll due rows    │
        │                                           ▼
        │                                  ┌────────────────────┐
        │                                  │  PaymentQueue      │
        │                                  │  (N async workers) │
        │                                  │                    │
        │                                  │  acquire lock      │
        │                                  │      │             │
        │                                  │      ▼             │
        │                                  │  ┌──────────────┐  │
        │                                  │  │CircuitBreaker│  │
        │                                  │  └──────┬───────┘  │
        │                                  │         ▼          │
        │                                  │  ┌──────────────┐  │
        │                                  │  │  Gateway     │  │
        │                                  │  │  (mocked)    │  │
        │                                  │  └──────┬───────┘  │
        │                                  │         │          │
        │                                  │  CAS update status │
        │                                  │  schedule retry    │
        │                                  │  or finalize       │
        │                                  └────────────────────┘
        │
        │   POST /webhooks/gateway
        │ ◀───────────────────────────────  WebhookService
                                            (HMAC verify, dedupe by event_id,
                                             apply external status transition)
```

### Layered structure

| Layer       | Folder            | Responsibility                                                   |
| ----------- | ----------------- | ---------------------------------------------------------------- |
| API         | `src/api`         | HTTP, validation, rate limiting, error mapping                   |
| Service     | `src/services`    | Business logic: payments, webhooks, retry, circuit breaker, gw   |
| Queue       | `src/queue`       | Worker pool, polling, lock reaping                               |
| Repository  | `src/models`      | SQL access; one repo per aggregate                               |
| DB          | `src/db`          | Connection, schema, transaction helper                           |
| Utils       | `src/utils`       | Logger, error hierarchy                                          |

Dependencies flow inward only: `api → services → models → db`. Services never call HTTP code; repos never call services.

---

## Payment Lifecycle

```
                ┌─────────┐
                │ PENDING │ ◀──────────┐
                └────┬────┘            │
                     │                 │ retry scheduled
       acquire lock  │                 │ (next_retry_at = now + backoff)
                     ▼                 │
               ┌────────────┐          │
               │ PROCESSING │──────────┘
               └─────┬──────┘
                     │
        ┌────────────┼────────────┐
        │ success    │ retryable  │ non-retryable / max attempts
        ▼            │  failure   ▼
   ┌─────────┐       │       ┌────────┐
   │ SUCCESS │       │       │ FAILED │
   └─────────┘       ▼       └────────┘
                (back to PENDING)
```

`SUCCESS` and `FAILED` are terminal — no further state changes are allowed (a webhook trying to flip a terminal payment is rejected as a 409 conflict and logged).

Every transition is recorded in `payment_events` with `from_status`, `to_status`, attempt number, and structured metadata. That table is your audit log.

---

## API Reference

### `POST /payments`

Initiate a payment. **Requires the `Idempotency-Key` header** (≥ 8 chars).

```http
POST /payments
Idempotency-Key: order-2026-05-05-abc123
Content-Type: application/json

{
  "amount": 1999,           // smallest currency unit (cents)
  "currency": "USD",
  "customerId": "cus_abc",
  "description": "Pro plan",
  "metadata": { "orderId": "ord_123" },
  "maxAttempts": 3          // optional; default from config
}
```

**Responses**

| Status | Meaning                                                                                       |
| ------ | --------------------------------------------------------------------------------------------- |
| `201`  | Created, returns `{ payment, reused: false }`                                                 |
| `200`  | Replay of a prior request with the same key + body, returns the cached response               |
| `400`  | Validation error (missing key, bad amount, unknown currency)                                  |
| `422`  | `IDEMPOTENCY_CONFLICT` — same key reused with a different request body                        |
| `429`  | Rate limited                                                                                  |

The response body shape:

```json
{
  "payment": {
    "id": "pay_…",
    "status": "PENDING",
    "amount": 1999,
    "currency": "USD",
    "customerId": "cus_abc",
    "attempts": 0,
    "maxAttempts": 3,
    "nextRetryAt": null,
    "createdAt": 1730800000000,
    "updatedAt": 1730800000000
  },
  "reused": false
}
```

### `GET /payments/:id`

Fetch the latest state of a payment.

### `GET /payments/:id/events`

Full audit log for the payment — every state transition, retry, gateway call, webhook application.

### `POST /payments/:id/process`

**Synchronous** processing — bypasses the queue and runs one attempt immediately. Useful for tests and demos. In production you'd typically rely on the queue worker, not this endpoint.

### `POST /webhooks/gateway`

Inbound webhook from the (simulated) gateway. Required header `X-Signature: t=<unix_ms>,v1=<hex_hmac_sha256>` over `${t}.${rawBody}`. The signing helper `signPayload(body, secret)` is exported from `src/services/webhookService.ts` for convenience.

Payload shape:

```json
{
  "event_id": "evt_…",            // primary key for dedupe — REQUIRED
  "event_type": "payment.succeeded" | "payment.failed",
  "gateway_payment_id": "gw_…",
  "payment_id": "pay_…",          // optional; we look up by gateway id otherwise
  "occurred_at": 1730800000000,
  "data": {
    "status": "SUCCESS" | "FAILED",
    "failure_reason": "card_declined"   // optional
  }
}
```

Always returns `200 OK` for accepted, duplicate, or unknown-payment cases (so the gateway stops retrying). Returns `400` only for malformed or unsigned payloads.

### `GET /health`

Health check + per-status counts.

---

## Design Decisions

### 1. Idempotency

**Two layers** of idempotency keep the system safe under client retries:

1. **Client-supplied `Idempotency-Key` header.** Stored in `idempotency_keys` (PRIMARY KEY = key) along with a SHA-256 hash of the canonicalized request body and a pointer to the resulting payment. Replay returns the original response byte-for-byte. Reuse with a different body returns `422`.

2. **Gateway-side idempotency.** When the worker calls the gateway it passes the payment's idempotency key back, so retries from our worker don't double-charge if the *first* call actually went through and we just didn't get a response.

Request bodies are canonicalized (sorted keys, recursive) before hashing, so `{a:1,b:2}` and `{b:2,a:1}` are treated as the same request.

### 2. Concurrency control

Two distinct mechanisms layer on top of each other:

- **Pessimistic claim** — `paymentRepo.acquireProcessingLock()` does a single `UPDATE … WHERE id = ? AND status = 'PENDING' AND (locked_at IS NULL OR locked_at < ?)`. The atomic UPDATE is the lock — if `changes === 0`, somebody else got it. Equivalent to `SELECT … FOR UPDATE SKIP LOCKED` on Postgres. The lock has a TTL (`PROCESSING_LOCK_TTL_MS`) so a crashed worker doesn't strand the row forever.
- **Optimistic CAS** — every state-changing update is gated on `version`. If the CAS loses (e.g. a webhook updated the row while the worker was in flight), the worker re-reads and accepts the winner's outcome. This is what handles the race between the worker finishing a successful charge and a webhook arriving for the same payment.

The state machine in `src/models/types.ts` rejects illegal transitions before they ever hit SQL, so corrupt sequences (`SUCCESS → FAILED`, `FAILED → PENDING`, `PENDING → PENDING`) raise `StateTransitionError`.

### 3. Retry strategy

**Exponential backoff with full jitter.** `delay = random_between(0, min(cap, base * 2^(attempt-1)))`. Full jitter (rather than equal/decorrelated) spreads thundering herds best when many independent payments retry in parallel after a downstream blip — see [the AWS Architecture Blog post](https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/).

The DB *is* the queue: PENDING rows with `next_retry_at <= now()` are picked up by the next poll. There is no separate retry timer per row, so a process restart doesn't lose scheduled retries.

### 4. Circuit breaker

Per-gateway breaker with three states: `CLOSED → OPEN → HALF_OPEN → CLOSED`. Failure threshold trips it open; after `timeoutMs` it transitions to half-open and admits probe calls; `successThreshold` consecutive successes close it. Any failure in half-open re-opens immediately.

While open, calls are rejected with `CircuitOpenError` *without* hitting the gateway, which is treated as a retryable error by `PaymentService.handleGatewayError` — the payment goes back to PENDING with a backoff delay rather than being marked failed.

### 5. Webhooks

- **Dedupe by `event_id`** as the PRIMARY KEY of `webhook_events`. `INSERT OR IGNORE` makes duplicate delivery a cheap no-op.
- **HMAC-SHA256 signature** with timestamp tolerance (5 min) limits replay.
- **Conflicting state** — webhook says `SUCCESS` but row is already `FAILED` (or vice versa) — is *rejected* with a 409 and logged loudly. We never silently flip a terminal payment, because that would corrupt your books.
- **Early callback** — webhook arrives before the worker has even started — is accepted and short-circuits the worker (its lock acquisition will fail because status is no longer `PENDING`).
- **Unknown payment** — webhook references a payment we have no record of — is parked (recorded with `error = 'unknown_payment'`) for offline reconciliation rather than dropped.

### 6. Crash recovery

A worker crash mid-processing leaves a row stuck in `PROCESSING` with a stale `locked_at`. The same poll loop that dispatches new work also reaps these: any `PROCESSING` row whose `locked_at < now - lockTtlMs` is reset to `PENDING` and a `STUCK_LOCK_REAPED` event is recorded.

### 7. Observability

- Structured JSON logs (`logger.info('payment.created', { paymentId, amount })`) — easy to ship to ELK/Datadog/Loki.
- Every state transition is an event in `payment_events`. `GET /payments/:id/events` is a complete audit timeline.
- `/health` exposes per-status counts.

### 8. Why SQLite (and not Postgres) for the demo?

SQLite with WAL mode supports the exact concurrency primitives we need (atomic `UPDATE … WHERE`, transactions with `BEGIN IMMEDIATE`) and runs in-process with zero setup. Every repository method maps 1:1 to a Postgres equivalent — swapping is mechanical. For a real deployment you'd use Postgres (better concurrency for parallel writers) and Redis-backed BullMQ for the queue.

---

## Edge Cases Handled

| Scenario                                                               | What happens                                                                                                  |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Client sends two `POST /payments` simultaneously with same key         | DB UNIQUE on `idempotency_keys.key` serializes; loser returns the winner's payment                            |
| Same key reused with different body                                    | `422 IDEMPOTENCY_CONFLICT`, no payment created                                                                |
| Gateway times out mid-charge                                           | Treated as retryable; retry uses same gateway-side idempotency key — won't double-charge                      |
| Worker crashes after gateway succeeded but before DB update            | Row stays `PROCESSING`, lock TTL expires, reaper resets to `PENDING`. Next attempt hits gateway idempotency cache and gets the same `success` result. No double charge. |
| Webhook arrives before our worker processes                            | Webhook applies the terminal state directly; worker's lock acquisition no-ops                                 |
| Webhook delivered twice                                                | Second insert into `webhook_events` is ignored; response says `duplicate: true`                               |
| Webhook says `succeeded` for a payment already `FAILED`                | `409 CONFLICT`; row is not modified. The conflict event is preserved for audit.                               |
| Gateway has 50% failure rate for 30 seconds                            | Circuit breaker trips open; pending payments are scheduled for retry past the timeout window without slamming the gateway |
| Worker pool restarts mid-batch                                         | All in-flight rows are still `PROCESSING` with a lock — reaper picks them up after TTL                        |
| API hammered with requests                                             | Token-bucket rate limiter returns `429` with a `retryAfterMs`                                                 |

---

## Testing

```bash
npm test                  # all tests
npm run test:coverage     # with coverage report
```

Test files (in `tests/`):

| File                       | What it covers                                                          |
| -------------------------- | ----------------------------------------------------------------------- |
| `idempotency.test.ts`      | Same-key replay, different-body conflict, key-order-independent hashing |
| `retry.test.ts`            | Exhausted retries → FAILED, eventual success, event log, `next_retry_at`|
| `concurrency.test.ts`      | Parallel `processPayment`, idempotent `createPayment`, stuck-lock detection |
| `circuitBreaker.test.ts`   | OPEN trip, HALF_OPEN probe, re-open on probe failure                    |
| `webhook.test.ts`          | Apply, dedupe, bad signature, terminal conflict, early callback, unknown payment |
| `queue.test.ts`            | End-to-end queue drains a batch; reaper resurrects stuck rows           |
| `gateway.test.ts`          | Each gateway behavior (success / failure / timeout / gw idempotency)    |
| `api.test.ts`              | HTTP-layer happy paths and validation errors                            |

All tests run against a fresh in-memory SQLite DB per case (`freshDb()` helper).

---

## Configuration

All configuration is environment-driven (see `.env.example`).

| Variable                  | Default                | Description                                                  |
| ------------------------- | ---------------------- | ------------------------------------------------------------ |
| `PORT`                    | `3000`                 | HTTP port                                                    |
| `DB_PATH`                 | `./data/payments.db`   | Path to SQLite file. Use `:memory:` for ephemeral.           |
| `MAX_RETRY_ATTEMPTS`      | `3`                    | Default cap on retries per payment                           |
| `RETRY_BASE_DELAY_MS`     | `1000`                 | Backoff base                                                 |
| `RETRY_MAX_DELAY_MS`      | `30000`                | Backoff cap                                                  |
| `IDEMPOTENCY_TTL_SECONDS` | `86400`                | How long an idempotency key is honored                       |
| `WORKER_CONCURRENCY`      | `4`                    | Parallel in-flight charges                                   |
| `WORKER_POLL_INTERVAL_MS` | `500`                  | Queue poll cadence                                           |
| `GATEWAY_SUCCESS_RATE`    | `0.7`                  | Mock gateway: probability of success                         |
| `GATEWAY_FAILURE_RATE`    | `0.2`                  | Mock gateway: probability of declined                        |
| `GATEWAY_TIMEOUT_RATE`    | `0.1`                  | Mock gateway: probability of timeout                         |
| `GATEWAY_TIMEOUT_MS`      | `2000`                 | Hard deadline on a single charge                             |
| `CB_FAILURE_THRESHOLD`    | `5`                    | Failures before breaker opens                                |
| `CB_TIMEOUT_MS`           | `10000`                | Cool-down before breaker probes again                        |
| `WEBHOOK_SECRET`          | `dev-webhook-secret`   | HMAC secret. **Override in production.**                     |
| `PROCESSING_LOCK_TTL_MS`  | `60000`                | How long a worker's claim on a payment is honored            |

---

## Production Hardening

This system is designed to be a faithful demo of the *patterns*, not a drop-in production service. To productionize:

1. **Database** — swap `better-sqlite3` for Postgres. Repository methods map 1:1; replace `BEGIN IMMEDIATE` with `BEGIN`, the lock query becomes `SELECT … FOR UPDATE SKIP LOCKED`. Add `pgcrypto` for UUIDs and consider table partitioning on `created_at` for `payment_events` once volume warrants it.
2. **Queue** — swap the in-process queue for BullMQ/Redis or SQS+Lambda. The interface is intentionally small (`processPayment(id)`); the migration is a worker-only change.
3. **Rate limiting** — the in-memory token bucket is per-process. Use Redis (`INCR` + TTL) for a fleet.
4. **Secrets** — `WEBHOOK_SECRET` should come from a secret manager, not env vars. Support key rotation by checking against a small list of valid current+previous secrets.
5. **Tracing** — wrap repository and gateway calls with OpenTelemetry spans; correlate to `paymentId` via baggage.
6. **Real gateways** — `PaymentGateway` is an interface. Drop in Stripe/Adyen/Razorpay implementations behind it; the rest of the system is gateway-agnostic.
7. **Reconciliation job** — a daily cron that pulls gateway-side records and compares against ours; surfaces drift (especially webhooks parked as `unknown_payment`).
8. **PCI scope** — this service stores no card data. Card collection should happen via the gateway's hosted/SDK collection so this service only ever sees opaque tokens.
