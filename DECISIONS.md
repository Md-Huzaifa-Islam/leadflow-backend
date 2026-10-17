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
