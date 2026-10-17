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
- Intake validates mapped fields synchronously (422 with issues for bad submissions) but always stores the raw event first, so failures are visible and replayable in ops.
- The intake rate limit is a Redis fixed window per source key + IP, so it holds across API replicas (the in-memory throttler is only used for login).
- CSV uploads are stored in the database (`csv_imports.content`, cleared after processing) because the API and workers run in different containers; files are capped at 5 MB / 10,000 rows.
- CSV rows go through the normal intake pipeline (raw event + intake job), so imported leads are deduplicated, enriched, scored and routed like any other lead.
- The web app authenticates with an httpOnly `lf_session` cookie; cookie-authenticated writes must send `X-Requested-With` (a cross-site form can't), which blocks CSRF. API clients can use the Bearer token from `/auth/login`.
- Claude is called through the official `@anthropic-ai/sdk` (default model `claude-opus-5-5`, configurable via `ANTHROPIC_MODEL`) with `output_config.effort: "low"` for this short classification, and server-side refusal fallbacks (`fallbacks: "default"`) so a policy decline doesn't fail the job. `temperature` is not sent (rejected by current Claude models). OpenAI is called over HTTP with JSON mode.
- The scoring contract is enforced by our own strict Zod schema plus repair prompts rather than provider-specific structured-output features, so the same repair/fallback path covers every provider (and is what the spec asks to demonstrate).
- The mock LLM injects deterministic faults by email hash (~10% malformed once, ~4% always) so repair and fallback are visible in demos; `MOCK_LLM_FAULTS=false` turns it off.
- Homepage fetching for LLM enrichment is SSRF-guarded (HTTPS only, all resolved IPs must be public, no redirects, 5 s timeout, 200 KB cap) because the domain comes from an untrusted email address.
- Enrichment never overwrites values the lead supplied (company name, country).
- When the team cursor is locked (`SKIP LOCKED` returns no row), the worker retries up to 3 times with a 1–4 ms jitter, then queues on a blocking `FOR UPDATE`. Load testing showed long sleep-based backoff wasted time under contention (29 leads/s) while queueing on the lock hands it over as soon as it is released.
- Rotation order is alphabetical by rep name (id tie-break), so explanations and demos are predictable.
- Unassigned leads are retried every minute by a repeatable sweep job; an activity is logged only when the reason changes.
- SLA reassignment keeps the current owner (and records the breach) when no other rep is available, rather than pushing a HOT lead into the unassigned queue.
- Manual and SLA reassignments enforce capacity like automatic ones.
- Closing a lead (WON/LOST) keeps its owner and active assignment (history) but releases the capacity slot; reopening re-reserves the slot with the same conditional update and fails with 409 when the owner is full, so capacity is never exceeded by a reopen.
- Stage changes, manual assignment and reassignment lock the lead row (`FOR UPDATE`), so they serialise with the routing engine's conditional claims.
- A logged call or email (or any stage past NEW) sets `firstContactedAt`, which drives speed-to-lead and the HOT SLA; notes don't count as contact.
- Users are deactivated, never deleted, so assignment history and analytics stay intact. Intake sources with events are deactivated instead of deleted so they stay replayable.
- SSE events carry ids and display fields only and go to every signed-in user; clients refetch through the normal (role-filtered) endpoints, so reps never see leads they couldn't query.
- Replaying an intake event clears its result and reprocesses it with the source's current field map; dedup merges it if the lead already exists, so replay never duplicates leads.
- Webhook secrets are returned only on creation or rotation; listings show a short hint.
