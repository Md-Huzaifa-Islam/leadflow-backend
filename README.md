# LeadFlow — Backend (API + worker)

**AI lead scoring and routing CRM.** Inbound leads are captured from anywhere, enriched and
scored by an LLM, and routed to the right rep within milliseconds, with **no lost or
double-assigned leads, ever**, even with many workers racing.

> The web app is in the companion repository **`leadflow-frontend`** (Next.js 15).

NestJS 11 · PostgreSQL 16 + Prisma 6 · BullMQ 5 on Redis 7 · OpenAI / Anthropic (or a deterministic mock) · HubSpot (or a mock) · Docker · Jest + Supertest on real Postgres and Redis

```mermaid
flowchart LR
  A[Form / webhook / CSV] -->|202 in ms| B[Intake API]
  B --> Q{{BullMQ}}
  Q --> D[Dedup] --> E[Enrich] --> S[AI score] --> R[Route]
  R --> SSE[Live UI via SSE]
  R --> W[Signed webhooks]
  R --> H[HubSpot sync]
```

## Highlights

- **Assignment guarantee.** One transaction per assignment: `FOR UPDATE SKIP LOCKED` on the team's rotation cursor, a conditional capacity reservation, a conditional `owner_id IS NULL` claim, and a partial unique index as the last line of defence. [How it works](docs/architecture.md#assignment-guarantee).
- **Load-tested** at 10,000 concurrent leads: 0 double assignments, 0 lost, capacity exact, round robin split exactly even ([report](docs/load-test-report.md), summary below).
- **Explainable.** Every assignment stores the rule and a sentence such as *“Rule 'North America — Hot' (country is one of US, CA AND (tier equals HOT OR score ≥ 75)) → Least loaded → Mike Johnson (37 open leads)”*. A simulator dry-runs any sample lead.
- **Validated AI output.** Strict Zod contract `{score, tier, reasons[3], suggestedNextAction}`, two repair prompts, then a rule-based fallback. Every attempt is stored with model, prompt version, latency and tokens.
- **Four strategies:** round robin, smooth weighted, least loaded, territory, plus capacity, working hours per time zone, an unassigned queue that drains automatically, and a HOT-lead SLA that reassigns and alerts.
- **Integrations:** two-way-lite HubSpot sync (push on change, pull every 10 min), HMAC-signed outbound webhooks with exponential backoff and redelivery, an [n8n example](integrations/n8n/).
- **Operable:** correlation id from intake to assignment in every log line, `/ops` endpoints for queue stats, failed-job retry and intake replay, SSE live stream.
- **Speed-to-lead follow-up.** New leads with SMS/WhatsApp consent get an AI-written first text within seconds of routing, then template follow-ups until they reply, book or opt out. Replies stop the sequence, are classified (meeting, question, not interested, opt-out) and a meeting request gets the booking link back. Quiet hours follow the lead's time zone; WhatsApp respects the 24-hour window. [Details](#follow-up-sms--whatsapp--booking).
- **Runs with zero API keys.** Every external service sits behind a provider interface with a deterministic mock.

Portfolio material (case study, Upwork copy, Loom script, live demo and API-key checklist): [`docs/portfolio.md`](docs/portfolio.md).

## Quick start

```bash
cp .env.example .env              # optional; every value has a working default
docker compose up -d --build      # postgres :5434, redis :6380, api :4000, worker
pnpm seed                         # demo data: 8 users, 2 teams, 5 rules, 300 leads over 30 days, follow-up conversations
pnpm simulate                     # a realistic lead every 2 s (Ctrl+C to stop)
```

- API docs: http://localhost:4000/api/docs
- Demo logins (password `Demo1234!`): `admin@leadflow.dev`, `manager@leadflow.dev`, `rep1…rep6@leadflow.dev`
- Web app: start `leadflow-frontend` with `docker compose up -d --build` → http://localhost:3000
- More workers: `docker compose up -d --scale worker=4`

Real providers switch on when their keys are set: `OPENAI_API_KEY` or `ANTHROPIC_API_KEY` (scoring, optional `ENRICH_WITH_LLM`), `HUBSPOT_ACCESS_TOKEN` (private app with contact read/write). See [`.env.example`](.env.example).

## Load test

`pnpm loadtest` resets the target database, fires 10,000 leads at the intake API with 50-way
HTTP concurrency through the full pipeline (intake → dedup → enrich → score → route) and
asserts the guarantees in SQL. Latest run, from [`docs/load-test-report.md`](docs/load-test-report.md):

| Check | Result |
|---|---|
| Requests accepted | 10,000 / 10,000 (202) |
| Lost leads | **0** (7,300 assigned, 2,700 queued with a reason, 0 stuck) |
| Leads with more than one active assignment | **0** |
| Owner always equals the active assignment | ✅ |
| Reps over capacity | **0** (the capacity-limited team filled to exactly 100/100/100) |
| Capacity counters equal actual open leads | ✅ |
| Round robin over 4 reps | 1,750 each (0.00% deviation, limit ±2%) |
| End-to-end throughput | 104 leads/s on one machine (4 workers), with CRM push and webhook fan-out enabled |
| Steady state: intake HTTP p95 / intake → assigned p95 | 8.6 ms / 26 ms |

The capacity overflow is deliberate: 3,000 leads target a team with room for 300, and the
other 2,700 wait in the unassigned queue with the reason “all eligible reps are at capacity”.

```bash
# INTAKE_RATE_LIMIT_PER_MINUTE raised in .env first
# isolated stack with its own volumes, so demo data is untouched (stop the dev stack first: same ports)
COMPOSE_PROJECT_NAME=leadflow-load docker compose up -d --build --scale worker=4 --wait
LOADTEST_CONFIRM=wipe pnpm loadtest
COMPOSE_PROJECT_NAME=leadflow-load docker compose down -v
```

## API overview (`/api/v1`)

| Area | Endpoints |
|---|---|
| Auth | `POST /auth/login` (httpOnly cookie or Bearer), `POST /auth/logout`, `GET /me` |
| Intake | `POST /intake/form/:key`, `POST /intake/webhook/:key` (public, 202, `Idempotency-Key`), `POST /imports/csv/preview`, `POST /imports/csv`, `GET /imports/:id` |
| Leads | `GET /leads` (filters, search, sort, pages), `GET /leads/pipeline`, `GET/PATCH /leads/:id`, `POST /leads/bulk`, `POST /leads/:id/activities`, `POST /leads/:id/reassign`, `POST /leads/:id/rescore`, `/saved-views` |
| Routing | CRUD `/routing-rules`, `POST /routing-rules/reorder`, `POST /routing-rules/simulate` |
| Settings | `GET/PUT /scoring-profile`, CRUD `/users`, `/teams`, `/intake-sources` (+ `/:id/embed`), `/webhooks` (+ test, deliveries, redeliver) |
| CRM | `GET /crm/status`, `GET /crm/sync-logs`, `POST /crm/pull`, `GET/PATCH /mock-crm/contacts` |
| Analytics | `GET /analytics/overview?from=&to=` |
| Ops | `GET /ops/queues`, `GET /ops/jobs/failed`, `POST /ops/jobs/:id/retry`, `GET /ops/intake-events`, `POST /ops/intake-events/:id/replay` |
| Follow-up | `GET /leads/:id/conversation`, `POST /leads/:id/messages`, `POST/DELETE /leads/:id/followup`, CRUD `/sequences`, `GET/PATCH /followup/settings`, `GET /followup/stats` |
| Booking | `GET/POST /public/book/:token` (public), `POST /inbound/calcom` |
| Providers | `POST /inbound/twilio/messages`, `POST /inbound/twilio/status` (signed by Twilio) |
| Live | `GET /stream` (SSE) |

Errors are always `{ "error": { "code", "message", "details" } }`. Roles: admins configure, managers see everything and reassign, reps see and work their own leads.

## Follow-up: SMS / WhatsApp + booking

```mermaid
flowchart LR
  A[Lead assigned] --> E[Enroll: consent + phone + tier]
  E --> S0[Step 0: AI text, validated] --> S1[+1 day template] --> S2[+3 days template]
  IN[Lead replies] --> STOP[Sequence stops] --> C[Classify intent]
  C -->|meeting| L[Booking link sent] --> B[Native slots or Cal.com] --> Q[Meeting + stage QUALIFIED]
  C -->|STOP| O[Opted out for good]
```

- **Enrolment.** After routing, a lead with a phone number and `messagingConsent` joins the first enabled sequence that matches its tier. Phones are normalised to E.164 using the lead's country. One active enrolment per lead is enforced by a partial unique index.
- **Steps.** A step is `ai` or `template`. AI text must pass `validateAiMessage` (≤ 320 chars, the booking link exactly once, no other links, no prices, no leftover placeholders); one repair prompt, then the template is used and the fallback is recorded on the message.
- **Delivery is at most once.** The message row is created under a row lock before the provider call; a retried job that finds a queued message marks it failed instead of texting twice. Permanent provider errors stop the sequence.
- **Rules.** Quiet hours (`sendFrom`/`sendUntil`) in the lead's time zone defer a step; WhatsApp outside the 24-hour window only sends steps with an approved template (`whatsappContentSid`). `STOP`, `UNSUBSCRIBE`, etc. opt the lead out permanently.
- **Reps take over** by replying from the lead page: that stops the sequence. Every message is in the lead's conversation and timeline; `lead.replied`, `lead.meeting_booked` and `lead.opted_out` go out as webhooks.
- **Booking.** Each enrolment has a private link `${APP_URL}/book/:token`: the built-in picker offers the owner's free 30-minute slots in working hours (double bookings are a 409 from a unique index), or `BOOKING_PROVIDER=calcom` redirects to Cal.com and its signed `BOOKING_CREATED` webhook records the meeting.
- **Demo without Twilio.** The mock provider "delivers" every message; the lead page has *Simulate reply* so the whole loop can be shown live. Numbers ending `0100`–`0109` or `0199` fail permanently on purpose.

Twilio and Cal.com setup for the owner: see `.env.example` (webhook URLs listed there).

## Webhooks

Events `lead.created`, `lead.assigned`, `lead.status_changed`, `lead.replied`, `lead.meeting_booked`, `lead.opted_out`. Each request carries
`X-LeadFlow-Event`, `X-LeadFlow-Delivery` and `X-LeadFlow-Signature: t=<unix>,v1=<hex>` where
`v1 = HMAC-SHA256(secret, "<t>.<raw body>")`. Reject timestamps older than 5 minutes. The
reference verifier is `verifyWebhook` in [`src/shared/crm.ts`](src/shared/crm.ts).

## Development

```bash
pnpm install
docker compose up -d postgres redis
pnpm test          # 179 tests: unit + e2e on real Postgres/Redis (database leadflow_test, Redis db 1)
pnpm lint && pnpm typecheck && pnpm build
```

Project layout: `src/<module>` (intake, enrichment, llm, scoring, routing, leads, settings, crm,
webhooks, analytics, ops, stream), `src/shared` (schemas, enums, rule evaluator, normalizers;
copied into the frontend), `test/` (e2e suites), `load-test/`, `integrations/n8n/`, `docs/`.
Decisions are recorded one per line in [`DECISIONS.md`](DECISIONS.md); build history in [`PROGRESS.md`](PROGRESS.md).
