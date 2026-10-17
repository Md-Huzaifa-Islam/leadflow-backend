# Architecture

```mermaid
flowchart LR
  subgraph Sources
    F[Web forms / embed snippet]
    W[Partner webhooks]
    C[CSV import]
  end
  F & W -->|POST /intake/* · 202 in ms| API
  C -->|upload + mapping| API
  API[(NestJS API)] -->|raw IntakeEvent| PG[(PostgreSQL)]
  API -->|intake job| Q{{BullMQ on Redis}}
  Q --> I[intake: dedup + merge] --> E[enrich] --> S[score: LLM + repair + fallback] --> R[route: transactional assignment]
  R -->|HOT| SLA[SLA check, delayed job]
  R & S & I -->|events| PUB((Redis pub/sub))
  PUB -->|SSE /stream| WEB[Next.js web app]
  PUB -->|fan-out| WH[webhooks: signed, retried] & CRM[crm-sync: push + 10-min pull]
  CRM <--> HS[(HubSpot or mock)]
  WH --> EXT[Slack / n8n / Zapier]
```

## Processes

One codebase, one Docker image, two entrypoints:

| Process | Entry | Role |
|---|---|---|
| API | `dist/main.js` | REST + OpenAPI (`/api/docs`), auth, intake (validate → store raw → enqueue), CRM endpoints, SSE |
| Worker | `dist/worker.js` | BullMQ processors: `intake`, `import`, `enrich`, `score`, `route` (+ unassigned sweep), `sla`, `crm-sync` (+ pull schedule), `webhooks` |

Workers scale horizontally (`docker compose up --scale worker=N`); correctness never depends on how many there are.

## Pipeline

1. **Intake** (API, synchronous): rate limit (Redis fixed window per source + IP), `Idempotency-Key`, field mapping + validation, raw `IntakeEvent` row, `intake` job. Answers 202.
2. **Dedup** (worker): advisory locks on the normalized email and the domain + name key, then create or gap-fill merge (`DUPLICATE_MERGED`).
3. **Enrich**: `EnrichmentProvider` (mock directory + heuristics, or LLM over the SSRF-guarded homepage fetch).
4. **Score**: `LlmProvider` (OpenAI, Anthropic or deterministic mock) must return strict JSON; up to two repair prompts, then the rule-based scorer. Every attempt is a `ScoreAttempt` row.
5. **Route**: see below. No eligible rep → `UNASSIGNED` with a reason, retried every minute.
6. **After**: HOT leads get a delayed SLA job; events go to SSE, webhooks and CRM sync.

Every job is idempotent (it checks what is already done), retried with exponential backoff, and kept in `failed` with its error after the last attempt (visible and retryable in `/ops`).

## Assignment guarantee

One assignment = one transaction:

1. Evaluate enabled rules by priority → rule, team, strategy.
2. `SELECT … FROM rotation_cursors WHERE team_id = $1 FOR UPDATE SKIP LOCKED`; a busy cursor means a 1–4 ms jittered retry, then a blocking `FOR UPDATE` (fair hand-off under contention).
3. The strategy orders eligible reps (active, on shift in their own time zone).
4. Reserve capacity: `UPDATE users SET open_lead_count = open_lead_count + 1 WHERE id = $1 AND open_lead_count < max_open_leads`; first rep that gets a row wins.
5. Claim: `UPDATE leads SET owner_id = $1 … WHERE id = $2 AND owner_id IS NULL`; zero rows → roll everything back (the reservation too).
6. Insert the `Assignment`; the partial unique index `assignments(lead_id) WHERE active` rejects a second active one.
7. Advance the cursor and store the explanation (“Rule 'EU Enterprise' (…) → Territory DE → Sara Ahmed”).

Stage changes, manual assignment, reassignment and CRM pulls lock the lead row and move the capacity counter in the same transaction, so the counter always equals the number of open leads.

## Data

Prisma schema in `prisma/schema.prisma`; guarantees that live in SQL are in `prisma/migrations/*assignment_guarantees*` (partial unique index, non-negative counter, owner/status CHECK).
