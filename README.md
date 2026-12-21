# 🍅 Tomato Live

**Real-time food delivery order dispatch, high-frequency rider tracking, signed payment webhooks, and tool-grounded Gemini AI support.**  
Built for **India AI Open — Round 2 (Software Engineer, Backend)** · Deployed on **Vercel**.

[![Stack](https://img.shields.io/badge/Stack-TypeScript%20%7C%20Fastify%20%7C%20PostgreSQL%20%7C%20Redis-ff4d4f)](./ARCHITECTURE.md)
[![Queue](https://img.shields.io/badge/Async%20Dispatch-Upstash%20QStash-10b981)](./src/modules/dispatch/queue.ts)
[![AI](https://img.shields.io/badge/AI%20Support-Gemini%20Tool--Calling-38bdf8)](./src/modules/support/service.ts)
[![Docs](https://img.shields.io/badge/OpenAPI-%2Fdocs-a78bfa)](/docs)

---

## Feature Status

| Area | Requirement | Status | Key File |
|---|---|---|---|
| **M1** | JWT auth, RBAC (`customer`, `restaurant`, `rider`, `admin`), Zod validation, uniform errors, `/docs` | ✅ Done | `src/middleware/auth.ts`, `src/utils/errors.ts` |
| **M2** | Strict order state machine + `Idempotency-Key` order creation | ✅ Done | `src/modules/orders/stateMachine.ts`, `src/modules/orders/routes.ts` |
| **M3** | High-frequency Redis GEO pings + 60s TTL offline detection | ✅ Done | `src/modules/locations/service.ts` |
| **M4** | Async dispatch queue (QStash), 30s timeout escalation, zero double assignment, strict rider capacity | ✅ Done | `src/modules/dispatch/service.ts`, `src/db/migrations/001_init.sql` |
| **M5** | Live SSE tracking (`GET /api/orders/:id/track`) with dynamic ETA & auto-reconnect | ✅ Done | `src/modules/tracking/routes.ts`, `src/utils/geo.ts` |
| **M6** | Raw-body HMAC-SHA256 payment webhook + timestamp skew & replay guard | ✅ Done | `src/modules/payments/routes.ts` |
| **M7** | Grounded Gemini AI support (`POST /api/support/ask`) with DB tool calls + ops delay classifier | ✅ Done | `src/modules/support/service.ts`, `src/modules/support/tools.ts` |
| **G1** | Integration test for concurrent dispatch accept races | ✅ Done | `tests/dispatch-races.integration.test.ts` |
| **G2** | 100-rider / 200–300 order load simulator | ✅ Done | `scripts/simulate.ts` |
| **Bonus** | 2-order route batching, surge-aware scoring & radius, Redis rate limiting | ✅ Done | `src/modules/dispatch/service.ts`, `src/middleware/rateLimit.ts` |
| **UI** | Zero-build dark-mode Live Ops Map & SSE Tracking Console at `/` | ✅ Done | `public/index.html`, `public/styles.css`, `public/app.js` |

---

## Required Contract

| Endpoint | Purpose |
|---|---|
| `POST /api/orders` | Create order (requires `Idempotency-Key` header) |
| `GET /api/orders/:id` | Get order JSON (`id`, `status`, `total`, `eta_seconds`, `events`) |
| `POST /api/orders/:id/status` | Transition status (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` / `CANCELLED`) |
| `POST /api/riders/:id/location` | Ingest 5s rider GPS ping into Redis GEO + 60s TTL |
| `GET /api/riders/:id/offers` | Returns `{"offers": [{"offer_id", "order_id", ...}]}` |
| `POST /api/riders/:id/offers/:offerId/accept` | Race-safe transactional offer accept |
| `GET /api/orders/:id/track` | Real-time SSE stream (`snapshot`, `status`, `location`, `rider_assigned`, `offer_sent`) |
| `POST /api/payments/webhook` | Signed webhook (`X-Signature: t=<unix>,v1=<hex HMAC-SHA256>`) |
| `POST /api/support/ask` | Tool-grounded Gemini AI support + delay classification |
| `POST /api/eval/actors` | Test actor factory (gated by `ENABLE_EVAL_HOOKS=true`) |
| `GET /docs` | Interactive OpenAPI / Swagger UI |

---

## Quick Start (Local)

```bash
npm install
cp .env.example .env   # fill DATABASE_URL & REDIS_URL (Neon + Upstash free tiers work great)
npm run migrate        # applies src/db/migrations/001_init.sql
npm run dev            # starts server at http://localhost:3000
```

Run tests & build:
```bash
npm run build
npm test
# Optional race integration test against live URL:
LIVE_TEST_URL=http://localhost:3000 npm test
# Stress simulator (100 moving riders, 300 orders):
npm run simulate -- --base-url http://localhost:3000 --riders 100 --orders 300
```

---

## Vercel Deployment Checklist

1. Import this GitHub repository in Vercel.
2. Add Environment Variables (do **not** commit `.env`):
   - `DATABASE_URL` (Neon pooled Postgres URL)
   - `REDIS_URL` (Upstash Redis `rediss://` URL)
   - `QSTASH_TOKEN`, `QSTASH_CURRENT_SIGNING_KEY`, `QSTASH_NEXT_SIGNING_KEY` (Upstash QStash)
   - `JWT_SECRET` (strong random string)
   - `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`
   - `ENABLE_EVAL_HOOKS=true`
   - `GEMINI_API_KEY` (your Gemini API key)
   - `PUBLIC_BASE_URL=https://<your-project>.vercel.app`
3. Run `npm run migrate` once against your production `DATABASE_URL`.
4. Open `https://<your-project>.vercel.app` in an incognito window to verify the Live Ops Console and `/docs`.

---

## AI Usage Log

Built solo using **Antigravity** as a pair-programming tool, with all architecture decisions, invariants, verification, and final code review owned by me:

- **Architecture & Constraints (My Design)**: Chose a minimal-bloat Vercel-native stack (Fastify + Neon PostgreSQL + Upstash Redis GEO + Upstash QStash), explicit plain SQL over an ORM so locking/uniqueness invariants stay visible, and Redis Streams over TCP Pub/Sub for serverless-safe SSE reconnects.
- **Pair-Programming with Antigravity**: Accelerated scaffolding of boilerplate route schemas, Zod validators, unit test harnesses, OpenAPI annotations, and the zero-build Live Ops Console UI.
- **Debugging & Verification (My Review)**: Verified Dark/Light mode rendering and `/docs` in the browser (caught and fixed watermarked CARTO map tiles by switching to keyless OpenStreetMap tiles, added toast error feedback, and tightened responsive spacing), audited every `FOR UPDATE` lock, partial unique index, and HMAC-SHA256 verification path line by line so I can explain and defend the entire codebase in the walkthrough.
