# Progress

## Phase 1 — Scaffold (2026-10-17)
- Done: NestJS API + worker entrypoint sharing one codebase, env validation, pino logs with correlation ids (`x-correlation-id`), error format, OpenAPI, health/readiness (Postgres + Redis), BullMQ queue registry and worker runtime with heartbeat, Dockerfile (one image, two roles), compose (postgres, redis, api, scalable worker) on `leadflow-net`, CI with Postgres + Redis services.
- Verified: lint, typecheck, 4 tests; `docker compose up` → api and worker healthy, readiness reports DB and Redis up.
- Next: Phase 2 — Prisma schema, partial unique index, seed.

## Phase 2 — Data model & seed (2026-10-17)
- Done: Prisma schema (spec §5 plus `User.openLeadCount`, `RotationCursor.state`, `CsvImport`, `MockCrmContact`, `SavedView`, `Setting`), guarantee migration (partial unique index `assignments_one_active_per_lead`, non-negative counter CHECK, owner/status CHECK), pure domain logic (email normalizer, rule evaluator + describer, 50-company enrichment directory + heuristics, strict score schema + rule-based scorer, 4 strategies + working hours), seed producing 300 leads through that same logic.
- Verified: 44 unit tests; seed invariants checked in SQL (counters = actual open leads, all under capacity, no lead with two active assignments, all 5 rules/4 strategies used, readable explanations).
- Next: Phase 3 — intake endpoints, dedup, idempotency, CSV import.

## Phase 3 — Intake (2026-10-17)
- Done: auth (login → httpOnly session cookie or Bearer; CSRF header check for cookie writes; role guard; `/me`), Redis-published lead events, public form + webhook intake (202, raw event stored first, JSON or urlencoded, alias/JSON-path field mapping, open CORS for embedded forms), `Idempotency-Key` (incl. concurrent duplicates), Redis fixed-window limiter per source key + IP, intake processor with atomic dedup (advisory locks on email + domain/name keys, gap-filling merge, `DUPLICATE_MERGED`), CSV preview + background import with per-row errors (file handed to the worker via the database).
- Verified: 60 tests (16 new: intake flows through a real in-process BullMQ worker, idempotency races, 20-way concurrent duplicate burst → 1 lead, CSV row errors, roles, rate limit).
- Next: Phase 4 — enrichment and LLM scoring.

## Phase 4 — Enrichment & scoring (2026-10-17)
- Done: `EnrichmentProvider` (mock directory + heuristics; optional LLM-over-homepage with an SSRF-guarded fetch), `LlmProvider` (OpenAI via HTTP JSON mode, Anthropic via the official SDK with low effort + server-side refusal fallbacks, deterministic mock with fault injection), versioned scoring prompt with untrusted-input fencing, scorer with strict Zod validation, 2 repair retries, rule-based fallback and a ScoreAttempt row per attempt; enrich and score processors (idempotent, chain to routing).
- Verified: 86 tests (scripted-LLM unit tests for repair/fallback/errors/strict keys, SSRF guard, fault buckets; e2e intake → enrich → score through the real worker incl. repaired and fallback leads).
- Not verified: live OpenAI/Anthropic calls (no keys here); request shapes follow the official docs/SDK.
- Next: Phase 5 — transactional routing engine and SLA.

## Phase 5 — Routing engine (2026-10-17)
- Done: transactional `AssignmentService` (cursor `FOR UPDATE SKIP LOCKED` with jittered retry then blocking fallback, conditional capacity reservation, conditional owner claim, partial unique index backstop, cursor/state update, explanation), unassigned queue with reasons + live alert + 1-minute sweeper, reassignment mode, rule simulator, HOT-lead SLA check (delayed job → breach activity, live event, reassignment or keep owner when no alternative).
- Verified: 102 tests; routing suite (16) incl. 150 leads × 3 concurrent routers → 150 assignments, 0 doubles, exact 50/50/50 rotation, counters equal actual open leads; capacity overflow; weighted 30/10; territory fallback; working hours; SLA with fake timers.
- Next: Phase 6 — 10,000-lead load test.

## Phase 6 — Load test (2026-10-17)
- Done: `load-test/run.ts` (resets DB, two-team scenario incl. deliberate capacity overflow, 10,000 intakes at concurrency 50, waits for the pipeline to drain, SQL assertions, steady-state probe of 200 leads, writes `docs/load-test-report.md`).
- Verified (4 Docker workers on one 8 GB machine): 10,000/10,000 accepted, 0 lost, 0 double assignments, owners always match active assignments, DE reps exactly at capacity 100/100 with 2,700 queued with reasons, round robin 1750×4 (0.00% deviation), counters exact. Throughput 99 leads/s end to end (after tuning lock retries; first run 61, a sleep-heavy variant 29). Steady state: intake p95 ≈ 11 ms, intake → assigned p95 ≈ 29 ms.
- Next: Phase 7 — CRM API (leads, activities, rules, settings, analytics, SSE).

## Phase 7 — CRM API (2026-10-17)
- Done: leads list (filters, search incl. first + last name, sort, pagination; reps see only their own), pipeline board endpoint, detail (timeline, assignments with explanations, score attempts, intake events, CRM sync logs), patch with stage changes under a row lock (WON/LOST releases capacity, reopening re-reserves it or returns 409), notes/calls/emails (a call or email sets first contact), manual reassignment to a chosen rep (`AssignmentService.assignTo`, same capacity + lock guarantees) or rule-based reassignment, bulk stage/reassign with per-lead results, rescore, saved views; routing rules CRUD/reorder/simulate with territory validation; scoring profile + SLA minutes; users (deactivate, never delete), teams, intake sources with an embed snippet, webhook endpoints (secret shown once); analytics overview in SQL; SSE `/stream` (one Redis subscription per API process); ops (queue counts, live workers, failed jobs + retry, intake events + replay); `pnpm simulate`.
- Verified: 127 tests (25 new: filters/visibility, stage counters, reopen at capacity, manual/auto/bulk reassign with counter invariants, simulator before/after reorder, settings CRUD + roles, analytics numbers on a fixed dataset, poison job retry, replay after a field-map fix, SSE over a real HTTP connection); Docker: seed + `pnpm simulate` → leads assigned ~50 ms after intake, events visible on `/stream`.
- Next: Phase 8 — CRM sync and outbound webhooks.

## Phase 8 — Integrations (2026-10-17)
- Done: `CrmSyncProvider` with `HubSpotProvider` (v3 batch upsert by email, contact search on `lastmodifieddate`) and `MockCrmProvider` (`mock_crm_contacts`, editable through `/mock-crm/contacts` for the fake HubSpot page); stage ↔ lifecycle/lead-status mapping; push jobs on assignment, stage change and edits (coalesced by lead snapshot), repeatable pull every `CRM_PULL_INTERVAL_MINUTES` with a watermark, applied through the same locked stage change (capacity counters stay exact); sync logs + status endpoints; outbound webhooks (`lead.created`, `lead.assigned`, `lead.status_changed`): one delivery row and job per endpoint, `X-LeadFlow-Signature` HMAC-SHA256 with timestamp, exponential backoff, FAILED after the last attempt, redeliver and test-send endpoints; n8n workflow (verify signature → HOT lead → Slack).
- Verified: 141 tests (14 new: signature vectors/tamper/staleness, stage mapping round trip, HubSpot request shapes and errors; e2e signed delivery to a real local HTTP server, 500/503 → success with 100/200 ms backoff gaps, permanent failure → FAILED → redeliver, push on assign + update on stage change, CRM pull marks a lead WON and releases capacity, idempotent second pull). Docker: seed + `pnpm simulate` → contacts pushed.
- Not verified: live HubSpot calls (no token here); the 10,000-lead load test was not re-run after adding the integration fan-out (it wipes the dev database and needs the owner's go-ahead in this session).
- Next: Frontend phases 9–11.

## Phase 11 — Docs (2026-10-17)
- Done: README (highlights, quick start, load-test summary from `docs/load-test-report.md`, API overview, webhook signature), `docs/architecture.md` (pipeline + assignment guarantee with a mermaid diagram).
- Fixed: assignment latency overflowed the INT4 column for leads queued ~25+ days (seed data), which failed the unassigned sweeper; clamped, with a regression test (142 tests).

## Load test re-run with integrations (2026-10-17)
- Re-ran `pnpm loadtest` in an isolated compose project (own volumes, 4 workers) so the dev database was untouched: PASS, 10,000/10,000, 0 lost, 0 doubles, capacity exact, RR 1750×4, 104 leads/s, steady-state intake → assigned p95 26 ms, with 10,199 CRM pushes happening alongside. The report now counts only fresh worker heartbeats (the earlier "8 workers" included keys from replaced containers).
- Added `docs/portfolio.md` (case study with measured numbers, Upwork title, Loom script, owner TODOs for live demo, recordings and API keys).

## Follow-up: SMS / WhatsApp + booking (2026-12-24)
- Done: sequences (AI or template steps), Twilio + mock messaging, inbound replies with signature check, intent classification, STOP handling, rep takeover, quiet hours per lead time zone, WhatsApp 24-hour rule, native booking page + Cal.com webhook, stats (reply/booking rates, speed-to-lead p50/p90), seed conversations. 179 tests (27 new).
