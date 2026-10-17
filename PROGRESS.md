# Progress

## Phase 1 — Scaffold (2026-10-17)
- Done: NestJS API + worker entrypoint sharing one codebase, env validation, pino logs with correlation ids (`x-correlation-id`), error format, OpenAPI, health/readiness (Postgres + Redis), BullMQ queue registry and worker runtime with heartbeat, Dockerfile (one image, two roles), compose (postgres, redis, api, scalable worker) on `leadflow-net`, CI with Postgres + Redis services.
- Verified: lint, typecheck, 4 tests; `docker compose up` → api and worker healthy, readiness reports DB and Redis up.
- Next: Phase 2 — Prisma schema, partial unique index, seed.
