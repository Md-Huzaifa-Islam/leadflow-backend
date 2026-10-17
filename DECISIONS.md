# Decisions

One line per decision, with the reason.

- Frontend and backend are separate repositories that share no code (owner's layout). The spec's `apps/api` and `apps/worker` live in this backend repo as two entrypoints (`dist/main.js`, `dist/worker.js`) of one codebase and one Docker image; `packages/shared` became `src/shared/` here, with the pieces the UI needs copied into the frontend.
- The spec is at `requirements/PROJECT_REQUIREMENTS.md` (owner's layout).
- BullMQ is used directly through a small `QueueService` and a `Processor` interface instead of `@nestjs/bullmq`: processors are plain classes that are easy to unit-test and run in any process.
- Pinned majors: NestJS 11, Prisma 6, BullMQ 5, ioredis 5, Zod 3.25, TypeScript 5.9: proven together; newer majors are too fresh for the ecosystem.
- Compose host ports default to Postgres 5434 / Redis 6380 / API 4000, so they don't clash with other local projects.
- Worker containers report liveness through a Redis heartbeat key (TTL 30 s) checked by `dist/scripts/worker-health.js`, since workers expose no HTTP port.
- Public intake routes answer CORS for any origin without credentials (forms embedded on customer sites); every other route uses the credentialed allowlist.
- Tests use database `leadflow_test`, Redis db 1 and a per-run queue prefix, so they never touch dev data.
- `User.openLeadCount` is a maintained counter changed only by conditional updates (`… WHERE open_lead_count < max_open_leads`); this makes capacity a single atomic row operation instead of a count-then-insert race. A CHECK keeps it non-negative.
- `RotationCursor.state` (JSON) stores strategy state; WEIGHTED uses smooth weighted round-robin (nginx algorithm) for exact, burst-free shares.
- Lead `status` is the system lifecycle (NEW → ASSIGNED/UNASSIGNED → CLOSED) and `stage` is the sales pipeline (NEW → CONTACTED → QUALIFIED → PROPOSAL → WON/LOST); "open" means ASSIGNED.
- TERRITORY falls back to round robin within the team when the territory owner is unavailable, rather than leaving the lead unassigned.
- Seeded reps work 06:00–22:00 local every day, so the live demo routes leads whatever time it is run.
- Dedup uses a unique `email_normalized` (Gmail dots/+tags stripped) plus a domain + first/last-name match.
