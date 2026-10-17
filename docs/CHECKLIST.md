# LeadFlow Backend — Checklist

Spec: `requirements/PROJECT_REQUIREMENTS.md`. This repo holds the API, the BullMQ worker,
the load test and the n8n example. Companion repo: `leadflow-frontend`.
Legend: `[ ]` pending · `[~]` in progress · `[x]` done & verified · `[!]` blocked.

### Phase 1 — Scaffold
- [x] NestJS API + separate worker entrypoint (same codebase, two processes)
- [x] Health endpoints (DB + Redis), error format, pino logs with correlation id
- [x] Dockerfile + compose: postgres, redis, api, worker (scalable)
- [x] `.env.example`, CI (lint, typecheck, tests with Postgres + Redis, build, Docker)

### Phase 2 — Data model
- [x] Prisma schema (spec §5) + partial unique index (one active assignment per lead)
- [x] Seed: admin, manager, 6 reps, EU/US teams, 5 rules (all strategies), 300 historical leads

### Phase 3 — Intake
- [ ] `POST /intake/form/:key`, `POST /intake/webhook/:key` (field map), 202 + async
- [ ] `Idempotency-Key`, IntakeEvent stored raw, rate limit 60/min per source+IP
- [ ] CSV import job with per-row error report
- [ ] Dedup (normalized email incl. Gmail +tags, then domain + name) → `DUPLICATE_MERGED`
- [ ] Tests

### Phase 4 — Enrichment & scoring
- [ ] Enrichment (mock lookup of ~50 domains + heuristics; optional LLM over homepage)
- [ ] `LlmProvider`: OpenAI, Anthropic, Mock; strict Zod JSON; repair ×2 then rule-based fallback
- [ ] ScoreAttempt (model, promptVersion, latency, tokens), editable ICP profile
- [ ] Tests

### Phase 5 — Routing engine
- [x] Rule evaluator (AND/OR groups, operators)
- [~] Strategies: ROUND_ROBIN, WEIGHTED, LEAST_LOADED, TERRITORY (pure functions + tests done; transactional wiring in phase 5)
- [ ] Rep constraints: active, capacity, working hours + timezone
- [ ] Transactional assignment: cursor `FOR UPDATE SKIP LOCKED`, conditional owner update, partial unique index
- [ ] Unassigned queue + alert, readable explanation
- [ ] SLA: HOT lead not contacted in X min → reassign + notify manager
- [ ] Unit tests

### Phase 6 — Load test
- [ ] 10,000 leads, 4 workers, 50 concurrency
- [ ] Assertions (exactly-once, no index violations, capacity, RR ±2%)
- [ ] `docs/load-test-report.md` with throughput and p50/p95 latency

### Phase 7 — CRM API
- [ ] Leads list (filters, search, saved views), detail, patch, bulk, activities, reassign, rescore
- [ ] Routing rules CRUD/reorder/simulate, scoring profile, users, teams, sources, webhooks
- [ ] Analytics overview, SSE stream, tests

### Phase 8 — Integrations
- [ ] `CrmSyncProvider` (HubSpot + mock), push on change, pull every 10 min, mock HubSpot data
- [ ] Outbound webhooks with HMAC + exponential backoff
- [ ] n8n example workflow JSON

### Ops
- [ ] Queue stats, failed jobs + retry, intake events + replay

## Acceptance (spec §13, backend items)
- [ ] Runs with `docker compose up` + `pnpm seed`, no API keys
- [ ] Load test: 10,000 leads, 0 double assignments, 0 lost, capacity respected
- [ ] Every assignment has a readable explanation
- [ ] Simulator returns correct rule and rep
- [ ] Invalid LLM output repaired or falls back; attempts visible
- [ ] Failed jobs visible and retryable
- [ ] CI green; README complete
