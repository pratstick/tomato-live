# Tomato Live — Architecture & Trade-offs

## 1. System Architecture (Vercel Serverless)

```mermaid
flowchart LR
    Client["Clients & Eval Harness"] --> CDN["Vercel CDN (public/ Live Ops UI)"]
    Client --> API["Vercel Function (api/index.ts -> Fastify)"]
    API --> Auth["JWT Auth, RBAC, Zod & Rate Limit"]
    Auth --> Orders["Orders (State Machine + Idempotency)"]
    Auth --> Payments["Payments (Raw-Body HMAC + Replay Guard)"]
    Auth --> Loc["Locations (Upstash Redis GEO + 60s TTL)"]
    Auth --> Track["SSE Tracking (Redis Streams)"]
    Auth --> Support["AI Support (Gemini Tool-Calling)"]

    Orders --> PG[("Neon PostgreSQL (Source of Truth)")]
    Payments --> PG
    Orders -- "async publish" --> QStash["Upstash QStash"]
    QStash -- "POST /api/internal/dispatch" --> Worker["Dispatch Handler"]
    QStash -- "30s delay POST /api/internal/offer-timeout" --> Worker
    Worker --> Loc
    Worker --> PG
    Worker --> Redis[("Upstash Redis")]
    Loc --> Redis
    Track --> Redis
```

---

## 2. Walkthrough Core Questions

### How do we prevent double assignment under concurrency?
Three independent defense-in-depth layers inside `src/modules/dispatch/service.ts` and `src/db/migrations/001_init.sql`:
1. **Row-level locking**: `acceptDispatchOffer()` opens one Postgres transaction and runs `SELECT ... FROM orders WHERE id = $1 FOR UPDATE` followed by `SELECT ... FROM riders WHERE id = $1 FOR UPDATE` (deterministic lock order prevents deadlocks).
2. **Conditional atomic update**: `UPDATE dispatch_offers SET status = 'ACCEPTED' WHERE id = $1 AND status = 'PENDING' AND expires_at > NOW()` ensures only one concurrent request succeeds.
3. **Database storage invariants**:
   - `UNIQUE (order_id) WHERE status = 'ACTIVE'` on `order_assignments`
   - `UNIQUE (order_id) WHERE status = 'ACCEPTED'` on `dispatch_offers`
   - `CHECK (active_load >= 0 AND active_load <= capacity)` on `riders`

### What happens when a rider accepts after the 30-second timeout?
Even if the delayed QStash `/api/internal/offer-timeout` webhook hasn't fired yet, `acceptDispatchOffer()` checks `expires_at > NOW()` inside PostgreSQL itself. The late acceptance is rejected immediately with `409 OFFER_EXPIRED`, and when the timeout callback arrives it transitions the offer `PENDING → EXPIRED` and dispatches to the next nearest rider.

### How do 5-second rider location writes scale?
Location pings go to **Redis**, never blocking on heavy Postgres queries:
- One Redis pipeline executes `GEOADD riders:geo <lng> <lat> <id>`, `SET rider:alive:<id> <ts> EX 60`, and `HSET rider:meta:<id> ...`.
- `GEOSEARCH` is O(log N + M). Riders silent for >60s automatically lose their `rider:alive:<id>` key and are lazily evicted from `riders:geo`.
- At 100 riders × 1 ping/5s = 20 writes/s; at 2,000 active riders = 400 writes/s — well within single-node Upstash Redis throughput.

---

## 3. Key Trade-offs

| Decision | Benefit | Trade-off |
|---|---|---|
| **Upstash QStash instead of BullMQ daemon** | 100% Vercel-native, zero idle server cost, truly async outside the HTTP request | Adds HTTP hop (~50ms) and relies on QStash retries instead of Redis-local workers |
| **Redis Streams for SSE instead of TCP Pub/Sub** | No leaked subscriber connections on serverless; supports `Last-Event-ID` reconnects | ~1.5s polling interval inside the SSE loop instead of instant push |
| **Plain SQL (`pg`) instead of an ORM** | Explicit `FOR UPDATE` locks, partial unique indexes, zero bloat, easy to explain | Slightly more SQL boilerplate (mitigated by small, clean modules) |
| **Zero-build static console (`public/`)** | Instant CDN load, visually appealing map & SSE UI, 0 frontend build dependencies | Simpler UI state management than React (ideal for an ops console) |
