# LeadFlow — Backend (API + worker)

AI lead routing & enrichment CRM backend: instant intake, async enrichment and LLM scoring,
and a transactional routing engine that never double-assigns or loses a lead.

> Work in progress: see [`PROGRESS.md`](PROGRESS.md) and [`docs/CHECKLIST.md`](docs/CHECKLIST.md).
> The web app lives in the separate `leadflow-frontend` repository.

```bash
docker compose up -d --build                     # postgres, redis, api (:4000), worker
docker compose up -d --scale worker=4            # more workers
curl localhost:4000/api/v1/health/ready
```
