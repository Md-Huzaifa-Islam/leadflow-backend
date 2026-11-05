# LeadFlow — portfolio material

Everything here is real and measured except the items marked **TODO (owner)**, which need
accounts, keys or recordings and are filled in later.

## Upwork title

LeadFlow: AI Lead Scoring & Routing CRM | Next.js, NestJS, PostgreSQL, BullMQ, OpenAI, HubSpot

## Live demo

**https://leadflow.huzaifaswe.com** (password `Demo1234!` for every account): `admin@leadflow.dev`, `manager@leadflow.dev`, `rep1@leadflow.dev` … `rep6@leadflow.dev`.

Runs on the owner's VPS with seeded demo data and mock providers (no real SMS, email, payments or LLM calls).

## Case study

**Problem.** Sales teams lose revenue when inbound leads sit unassigned, go to the wrong rep,
or get assigned twice. Naive round-robin breaks under concurrent traffic.

**Approach.** An event-driven pipeline: instant intake (202 in milliseconds, stored raw for
replay), async AI enrichment and scoring with validated JSON output (repair prompts, then a
rule-based fallback), and a transactional routing engine using row-level locks
(`FOR UPDATE SKIP LOCKED`), conditional updates and a partial unique index. Includes HubSpot
sync, signed outbound webhooks and a live ops dashboard.

**Result.** Load-tested with 10,000 leads at 50-way concurrency and 4 workers:
**zero double assignments and zero lost leads**, capacity never exceeded, round robin split
exactly even (1,750 × 4). Median lead-to-rep time **0.017 s** (p95 0.026 s) in steady state,
104 leads/s end to end on one machine. Every routing decision is stored with a plain-English
explanation. Source: [`load-test-report.md`](load-test-report.md) (2026-10-17).

## Loom script (90 s)

1. Run `pnpm simulate`: leads stream into `/leads` live with AI scores.
2. Open a HOT lead: score reasons, timeline, “Why <rep>?” assignment explanation, scoring attempts.
3. `/settings/routing`: edit a rule, run the simulator.
4. `/pipeline`: drag a lead to Contacted.
5. `/dashboard`: speed-to-lead, intake → rep latency, workload.
6. `/ops`: queues, failed-job retry, intake replay.
7. Show `docs/load-test-report.md`.

## TODO (owner)

| Item | Where it goes | Status |
|---|---|---|
| Live demo URL | here | Done (2026-11-06): https://leadflow.huzaifaswe.com |
| Hero GIF of leads arriving live | `leadflow-frontend/docs/hero.gif`, top of both READMEs | TODO (owner) |
| Loom video URL | here + Upwork | TODO (owner) |
| OpenAI or Anthropic API key | backend `.env`: `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` (mock scorer used until then) | TODO (owner) |
| HubSpot private-app token (contacts read/write) | backend `.env`: `HUBSPOT_ACCESS_TOKEN` (mock CRM used until then) | TODO (owner) |
| Frontend CI e2e on private repos | frontend repo: secret `BACKEND_REPO_TOKEN` (read access to `leadflow-backend`) + variable `E2E_WITH_TOKEN=true` | TODO (owner) |
| Repo visibility (public for the portfolio) | GitHub settings, both repos | TODO (owner) |

With real keys set, re-check: a lead's scoring attempts show the real provider/model, and
`/settings/integrations` shows HubSpot as the provider with successful pushes.
