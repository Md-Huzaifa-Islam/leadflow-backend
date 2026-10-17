# LeadFlow: AI Lead Routing & Enrichment CRM
> Build spec and PRD. Place this file in an empty repo as `SPEC.md`.

---

## 0. Prompts

### Master Prompt (paste into Claude Code)
```
You are a senior full-stack engineer. Read SPEC.md in this repository completely before writing any code.

Build the entire LeadFlow project exactly as specified, following the phases in section 12 (Build Plan) in order.

Rules:
- Do not ask me questions. When something is ambiguous, choose the simplest production-sensible option and record it in DECISIONS.md (one line per decision with a reason).
- After each phase: run install, lint, typecheck and tests. Fix every failure before starting the next phase. Then append a short entry to PROGRESS.md.
- Every external service (LLM, enrichment, HubSpot, email) must sit behind a provider interface with a deterministic "mock" implementation used by default when keys are missing. The app must fully run with `docker compose up` and zero API keys.
- The assignment engine's concurrency guarantee (section 4.4) is the core of this project. It must be proven by the load test in section 10.
- Never commit secrets. Provide a documented .env.example.
- Finish by completing every item in section 13, then write README.md per section 14.

Start now with Phase 1.
```

### Resume Prompt
```
Read SPEC.md, PROGRESS.md and DECISIONS.md. Continue from the next unfinished phase in section 12, with the same rules: tests green after each phase, log progress and decisions, no questions.
```

---

## 1. Product Overview
**One-liner:** A CRM for B2B sales teams. Inbound leads are captured from anywhere, enriched and scored by AI, then routed to the right rep instantly, with a guarantee of no lost or double-assigned leads.

**Portfolio story:** "In production I fixed a lead pipeline where assignment kept failing because of poor relational design. LeadFlow is that lesson turned into a product. Assignment is transactional, observable and load-tested."

## 2. Tech Stack (fixed)
- **Monorepo:** pnpm + Turborepo
- **Web:** Next.js 15 App Router, TypeScript, Tailwind, shadcn/ui, TanStack Query, Recharts, dnd-kit (pipeline board)
- **API:** NestJS, REST + OpenAPI. Server-Sent Events for live updates.
- **Worker:** separate NestJS app using **BullMQ** on Redis (enrichment, scoring, sync jobs)
- **DB:** PostgreSQL 16 + Prisma
- **AI:** `LlmProvider` interface with `OpenAIProvider`, `AnthropicProvider` and `MockLlmProvider` (rule-based, deterministic)
- **Integrations:** `CrmSyncProvider` with `HubSpotProvider` and `MockCrmProvider`; outbound webhooks; optional n8n example workflow JSON in `/integrations/n8n/`
- **Infra:** Docker Compose (postgres, redis, api, worker, web), GitHub Actions CI
- **Tests:** Jest + Supertest (real Postgres and Redis), k6 or autocannon load test, Playwright smoke tests

## 3. Users & Roles
- **Admin (sales ops):** configures routing rules, scoring criteria, integrations, team capacity.
- **Manager:** sees all leads and reports, can reassign.
- **Rep:** sees their own leads, updates status, logs activities.

Single organization (no multi-tenancy). Keep it focused.

## 4. Features

### 4.1 Lead Intake
- **Public form endpoint** `POST /intake/form/:formKey`, plus an embeddable HTML snippet generator.
- **Generic webhook** `POST /intake/webhook/:sourceKey`, with a field-mapping config per source (JSON path to lead field).
- **CSV import:** upload, map columns, preview, import as a background job with a per-row error report.
- **Dedup:** match on normalized email (lowercase, strip `+tags` for Gmail), then domain plus name. A duplicate merges into the existing lead and logs a `DUPLICATE_MERGED` activity.
- Intake always responds quickly (202) and does the rest async. Every intake is stored raw in `IntakeEvent` for replay.

### 4.2 Enrichment (async job)
From the email domain, derive company name, industry, size band, country and a website title. The mock uses a seeded lookup table of about 50 fake domains plus heuristics. The real version uses an LLM over fetched homepage text (optional, behind a flag).

### 4.3 AI Scoring (async job)
- The LLM returns strict JSON validated with Zod: `{score 0-100, tier: HOT|WARM|COLD, reasons: string[3], suggestedNextAction}`.
- Scoring criteria are editable in Settings as an Ideal Customer Profile: target industries, sizes, countries, keywords. They are injected into the prompt.
- Invalid LLM output triggers a retry with a repair prompt (max 2 retries), then a fallback to the rule-based scorer. Every attempt is recorded.
- Each score stores `model`, `promptVersion`, `latencyMs` and token usage.

### 4.4 Routing & Assignment Engine (core)
**Rules** are ordered and editable in the UI. Each rule has conditions (field operator value; AND/OR groups), a strategy and a target team.
- **Strategies:** `ROUND_ROBIN`, `WEIGHTED` (per-rep weight), `LEAST_LOADED` (fewest open leads), `TERRITORY` (country to rep map).
- **Rep constraints:** active/inactive, max open leads (capacity), working hours with timezone.
- **Fallback:** an unassigned queue if no rep is eligible, with an alert.
- **Concurrency guarantee:**
  - Assignment runs in a single transaction.
  - It uses `SELECT ... FOR UPDATE SKIP LOCKED` on the team's rotation cursor row.
  - It uses a conditional update `UPDATE leads SET owner_id=$1 WHERE id=$2 AND owner_id IS NULL`.
  - A unique partial index ensures one active assignment per lead.
  - Under N concurrent workers there must be zero double assignments and zero lost leads, and capacity is never exceeded.
- **SLA:** if a HOT lead isn't contacted within X minutes (configurable), auto-reassign and notify the manager.
- Each assignment stores the matched rule id and a human-readable explanation, e.g. "Rule 'EU Enterprise' → Round robin → Sara (next in rotation)".

### 4.5 CRM Core
- Leads table with saved views, filters (tier, status, owner, source, date), search and bulk actions (reassign, status change).
- Lead detail with an activity timeline: created, enriched, scored, assigned, status change, note, call, email, merged.
- Pipeline board with stages New → Contacted → Qualified → Proposal → Won/Lost, drag-and-drop.
- Live updates via SSE: new leads appear without refresh.

### 4.6 CRM Sync
- Two-way-lite HubSpot sync. Push new or updated leads as contacts. Pull status changes every 10 minutes (repeatable job).
- Mock provider writes to the `CrmSyncLog` table and a fake "HubSpot" viewer page.
- Outbound webhooks: `lead.created`, `lead.assigned` and `lead.status_changed`, with HMAC signature and retries with exponential backoff.

### 4.7 Analytics Dashboard
Leads per day by source, tier distribution, speed-to-lead (median minutes from intake to first contact), rep workload vs capacity, conversion by source, assignment latency p50/p95.

### 4.8 Ops / Observability
- `/ops` page: BullMQ queue stats (waiting, active, failed), failed jobs with retry buttons, last 50 intake events with a replay button.

## 5. Data Model (Prisma)
```
User(id, email, name, role enum[ADMIN,MANAGER,REP], active bool, maxOpenLeads int, timezone, workStart, workEnd, weight int)
Team(id, name) ; TeamMember(teamId, userId)
RotationCursor(teamId PK, lastAssignedUserId, version int)
Lead(id, email, emailNormalized, firstName, lastName, phone, companyName, domain, industry, sizeBand, country,
     source, status enum, stage enum, ownerId nullable, score int nullable, tier enum nullable,
     scoreReasons jsonb, nextAction text, firstContactedAt, createdAt, updatedAt)
  index(emailNormalized), index(ownerId, status)
Assignment(id, leadId, userId, ruleId, strategy, explanation, active bool, createdAt)
  unique partial index on (leadId) WHERE active = true
RoutingRule(id, name, priority int, conditions jsonb, strategy enum, teamId, enabled bool)
ScoringProfile(id, industries text[], sizes text[], countries text[], keywords text[], promptVersion)
ScoreAttempt(id, leadId, provider, model, promptVersion, rawOutput, valid bool, latencyMs, tokensIn, tokensOut, createdAt)
Activity(id, leadId, actorId nullable, type enum, payload jsonb, createdAt)
IntakeSource(id, key unique, type enum[FORM,WEBHOOK,CSV], name, fieldMap jsonb)
IntakeEvent(id, sourceId, rawPayload jsonb, leadId nullable, status, error, createdAt)
CrmSyncLog(id, leadId, direction, provider, status, externalId, error, createdAt)
WebhookEndpoint(id, url, secret, events text[], active) ; WebhookDelivery(id, endpointId, event, payload, status, attempts, lastError)
```

## 6. API (prefix `/api/v1`)
- Auth: `POST /auth/login`, `POST /auth/logout`, `GET /me` (simple JWT; seeded users)
- Intake: `POST /intake/form/:key`, `POST /intake/webhook/:key`, `POST /imports/csv`, `GET /imports/:id`
- Leads: `GET /leads`, `GET /leads/:id`, `PATCH /leads/:id`, `POST /leads/bulk`, `POST /leads/:id/activities`, `POST /leads/:id/reassign`, `POST /leads/:id/rescore`
- Routing: CRUD `/routing-rules`, `POST /routing-rules/reorder`, `POST /routing-rules/simulate` (dry-run a sample lead and return the matched rule and rep)
- Settings: `GET/PUT /scoring-profile`, CRUD `/users`, `/teams`, `/intake-sources`, `/webhooks`
- Analytics: `GET /analytics/overview?from=&to=`
- Ops: `GET /ops/queues`, `POST /ops/jobs/:id/retry`, `POST /ops/intake-events/:id/replay`
- Live: `GET /stream` (SSE)

## 7. Pages
`/login`, `/leads` (table + views), `/leads/[id]`, `/pipeline`, `/dashboard`, `/settings/routing` (rule builder + simulator), `/settings/scoring`, `/settings/team`, `/settings/sources` (with embed snippet), `/settings/integrations`, `/ops`, `/mock-hubspot`, plus a public demo landing form at `/demo-form` that submits to intake.

**UI bar:**
- Professional CRM look: dense tables, keyboard shortcut `/` for search, skeletons, toasts, dark mode.
- Score shown as a colored badge with a reasons tooltip.

## 8. Non-Functional
- Intake endpoint p95 under 50 ms (it only enqueues). Lead assigned within 3 s of intake on the mock providers.
- Idempotent intake: `Idempotency-Key` header supported.
- All jobs are retried with backoff. Poison jobs go to failed with a visible error.
- Rate limit public intake (60/min per source key plus IP).
- Pino logs with a correlation id from intake through enrichment, scoring and assignment.

## 9. Seed / Demo Data
`pnpm seed`:
- Users: `admin@leadflow.dev`, `manager@leadflow.dev`, 6 reps (`rep1..rep6@leadflow.dev`), all with password `Demo1234!`. Reps have varied capacity, timezones and weights.
- Teams: EU Sales and US Sales.
- 5 routing rules covering every strategy.
- 300 historical leads over 30 days with activities, so the dashboard looks alive.
- A `pnpm simulate` script that posts a realistic lead every 2 s (for the demo video).

## 10. Testing Requirements
- **Concurrency load test (mandatory):**
  - Fire 10,000 leads at intake with 4 worker replicas and 50 concurrency.
  - Assert: every lead assigned exactly once (or in the unassigned queue for a stated reason), zero rows violating the active-assignment unique index, no rep over capacity, round-robin distribution within ±2% of expected.
  - Output a markdown report to `docs/load-test-report.md` with throughput and p50/p95 assignment latency.
- Unit tests: each routing strategy, rule condition evaluator (AND/OR, operators), dedup normalizer, scorer JSON repair/fallback.
- API e2e: intake → enrichment → scoring → assignment pipeline, CSV import with bad rows, webhook HMAC signature, SLA reassignment (use fake timers).
- Playwright: login → see live lead appear → drag on pipeline → edit routing rule → simulate.

## 11. Repo Structure
```
apps/web  apps/api  apps/worker
packages/shared (zod schemas, enums, rule evaluator, normalizers)
load-test/  integrations/n8n/  docs/architecture.md  docs/load-test-report.md
docker-compose.yml  .env.example  .github/workflows/ci.yml
```

## 12. Build Plan
1. Scaffold monorepo, compose (postgres, redis), CI, health checks.
2. Prisma schema, migrations (incl. partial unique index), seed.
3. Intake (form, webhook, CSV), dedup, IntakeEvent, queue producers, plus tests.
4. Worker: enrichment and scoring with provider interfaces and mocks, repair/fallback, plus tests.
5. Routing engine (rule evaluator, strategies, transactional assignment, SLA job), plus unit tests.
6. Concurrency load test and report. Fix until it passes.
7. Leads API, activities, reassign, bulk, analytics, SSE, plus tests.
8. CRM sync (mock + HubSpot) and outbound webhooks with retries.
9. Web: auth, leads table, lead detail timeline, pipeline board, live updates.
10. Web: routing rule builder + simulator, scoring, team, sources, integrations, ops, dashboard.
11. Playwright, polish, docs, README.

## 13. Acceptance Checklist
- [ ] Runs with `docker compose up` + `pnpm seed`, no API keys
- [ ] Load test report shows 10,000 leads, 0 double assignments, 0 lost, capacity respected
- [ ] Every assignment shows a readable explanation of which rule and why
- [ ] The routing simulator returns the correct rule and rep for sample input
- [ ] An invalid LLM output is repaired or falls back, and attempts are visible on the lead
- [ ] A new lead appears in the UI live within 3 s of `pnpm simulate` posting it
- [ ] Failed jobs are visible and retryable in `/ops`
- [ ] CI green. README complete.

## 14. Portfolio Deliverables
**README:**
- Hero GIF of leads arriving live, plus a mermaid diagram (intake → queue → enrich → score → route → CRM).
- An "Assignment guarantee" section explaining the locking strategy.
- An embedded load-test summary.

**Upwork title:** `LeadFlow: AI Lead Scoring & Routing CRM | Next.js, NestJS, PostgreSQL, BullMQ, OpenAI, HubSpot`

**Case study:**
> **Problem:** Sales teams lose revenue when inbound leads sit unassigned, go to the wrong rep, or get assigned twice. Naive round-robin breaks under concurrent traffic.
> **Approach:** An event-driven pipeline. Instant intake, async AI enrichment and scoring with validated JSON output, and a transactional routing engine using row-level locks plus a partial unique index. Includes HubSpot sync and a live ops dashboard.
> **Result:** Load-tested at 10,000 concurrent leads with **zero double assignments and zero lost leads**. Median lead-to-rep time __ s. Every routing decision is explainable.

**Loom script (90 s):** run `pnpm simulate` → leads stream in live with AI scores → open a HOT lead (reasons, timeline, assignment explanation) → edit a routing rule and simulate it → pipeline drag → dashboard → `/ops` → show the load-test report.
