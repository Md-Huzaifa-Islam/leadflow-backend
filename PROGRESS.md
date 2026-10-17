# Progress

## Phase 1 — Scaffold (2026-10-17)
- Done: NestJS API + worker entrypoint sharing one codebase, env validation, pino logs with correlation ids (`x-correlation-id`), error format, OpenAPI, health/readiness (Postgres + Redis), BullMQ queue registry and worker runtime with heartbeat, Dockerfile (one image, two roles), compose (postgres, redis, api, scalable worker) on `leadflow-net`, CI with Postgres + Redis services.
- Verified: lint, typecheck, 4 tests; `docker compose up` → api and worker healthy, readiness reports DB and Redis up.
- Next: Phase 2 — Prisma schema, partial unique index, seed.

## Phase 2 — Data model & seed (2026-10-17)
- Done: Prisma schema (spec §5 plus `User.openLeadCount`, `RotationCursor.state`, `CsvImport`, `MockCrmContact`, `SavedView`, `Setting`), guarantee migration (partial unique index `assignments_one_active_per_lead`, non-negative counter CHECK, owner/status CHECK), pure domain logic (email normalizer, rule evaluator + describer, 50-company enrichment directory + heuristics, strict score schema + rule-based scorer, 4 strategies + working hours), seed producing 300 leads through that same logic.
- Verified: 44 unit tests; seed invariants checked in SQL (counters = actual open leads, all under capacity, no lead with two active assignments, all 5 rules/4 strategies used, readable explanations).
- Next: Phase 3 — intake endpoints, dedup, idempotency, CSV import.
