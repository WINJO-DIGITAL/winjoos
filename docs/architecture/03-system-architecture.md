# 03 — System architecture

Steps 7 and 9 of the brief: the complete architecture and the module boundaries.

## 1. Shape: one modular monolith

WINJO OS is **one TypeScript application, one Postgres database, and one background worker process**, using the same
codebase.

```
                    ┌────────────────────────────────────────────────────────────────┐
  Staff browser ──▶ │  WINJO OS web app (Next.js)                                    │
  (desktop/mobile)  │   UI ─▶ server actions / route handlers ─▶ module services     │
                    │                                              │                 │
  Website (wnjo) ──▶│  /api/ingest/* (signed)   /t (first-party analytics beacon)    │
                    └──────────────────────────────────────────────┼─────────────────┘
                                                                   ▼
                    ┌────────────────────────────────────────────────────────────────┐
                    │  PostgreSQL                                                    │
                    │   schema os    : WINJO OS tables, outbox, jobs, audit          │
                    │   schema public: website tables (read through views only)      │
                    └──────────────────────────────────────────────▲─────────────────┘
                                                                   │
                    ┌──────────────────────────────────────────────┴─────────────────┐
                    │  Worker: runTick() — claims jobs (SKIP LOCKED), processes      │
                    │  outbox events, runs due workflow steps, polls IMAP, crawls.   │
                    │  Driven by Vercel Cron every minute OR a loop on a server.     │
                    └───────┬──────────────┬──────────────┬──────────────┬───────────┘
                            ▼              ▼              ▼              ▼
                       AI providers   SMTP / IMAP     Public data    SMSGate
                       (Claude, …)    (IONOS)         (CH, FSA, OSM) (optional)
```

### Why this shape

- **No microservices.** One team, one deployable, one database transaction boundary. Every requirement in the brief
  (workflows, queues, scheduling, analytics) can be met inside Postgres at WINJO's scale (thousands of leads, not
  millions).
- **No Redis and no external queue.** Jobs and events are Postgres tables claimed with `FOR UPDATE SKIP LOCKED`. One
  less service to host, back up and pay for.
- **No separate analytics store.** Analytics are SQL over the event and activity tables, plus materialised summary
  tables refreshed by the worker. If volume ever needs it, a columnar store can be added later, but not before.
- **Same stack as the website** (Next.js, TypeScript, Vitest, Playwright, Postgres), so one person can maintain both.

## 2. Module boundaries

Each module is a folder under `src/modules/<name>` with the same layout:

```
src/modules/<name>/
  domain/      pure functions and types: no I/O, fully unit-tested
  store.ts     the only code that runs SQL for this module's tables
  service.ts   use cases: validate → domain → store → emit events (one transaction)
  events.ts    the events this module emits and the ones it handles
  ui/          pages and components
```

**Rules:** a module never queries another module's tables. It calls the other module's `service.ts`, or reacts to its
events. Cross-module reporting goes through read-only SQL views owned by `analytics`. A lint rule enforces imports.

| Module | Owns | Depends on |
|---|---|---|
| `platform` | ventures, users, sessions, roles, settings, secrets, audit log, job queue, outbox, scheduler | — |
| `crm` | organisations, people, contact points, deals, pipelines, stages, activities (timeline), notes, tasks, appointments, custom fields, duplicate detection, import/export | platform |
| `consent` | consent records, lawful basis, suppression list, communication preferences, legitimate-interest assessments, PECR classification | platform, crm |
| `comms` | messages (out and in), threads, channels (email, SMS), sending guards, delivery and bounce tracking, mailbox polling | platform, crm, consent |
| `automation` | sequences and workflows, enrolments, scheduled steps, trigger rules, cancellation | platform, crm, comms, consent, ai |
| `ai` | providers, models, prices, prompts, calls log, budgets, structured output, approvals for AI output | platform |
| `prospecting` | discovery runs, source records, candidate businesses, website audits, scoring, review queue | platform, crm, consent, ai |
| `campaigns` | campaigns, calendar, content assets and approval, offers, landing pages, CTAs, experiments, templates, costs | platform, crm, ai |
| `attribution` | visitors, sessions, touchpoints, identity stitching, attribution models | platform, crm, campaigns |
| `analytics` | reporting views, metric definitions, dashboards, reconciliation checks | read-only views over all |
| `intelligence` | daily priorities, intent signals, next best action, human-intervention alerts, consistency checker | crm, comms, ai, analytics |
| `integrations` | website ingest, Stripe revenue import (read-only from the website DB), CSV importers for GBP and Meta, optional APIs | platform, crm, attribution |

## 3. Multi-venture design

Every row in `os.*` carries `venture_id`. A **venture** is a business WINJO runs or markets: WINJO Digital first, then,
for example, EV Exec or True Fit Flooring. Ventures share code, users (with per-venture roles), AI providers and the
suppression list. A global opt-out is honoured across every venture. Each venture has its own pipelines, sequences,
campaigns, sending mailbox, budgets and dashboards.

`os.ventures.tenant_id` links a venture to the website's `public.tenants` row where one exists, so enquiries and
payments the website already records map to the right venture without duplication.

## 4. Key mechanisms

### 4.1 Commands, events, jobs

1. A user action or an inbound webhook calls a **service**.
2. The service validates input, writes its rows **and** appends an event to `os.outbox`, all in one transaction.
3. The worker reads new outbox rows and fans them out to handlers. Handlers create jobs; the automation module reacts.
4. **Jobs** (`os.jobs`) carry an idempotency key, `run_at`, attempts with exponential backoff, a dead-letter state, and
   `locked_until` so a crashed tick's jobs are picked up again.

Nothing is lost if a tick dies halfway: every step is either committed with its event or not at all. Full detail is in
`05-events-and-workflows.md`.

### 4.2 Worker tick

`runTick({ budgetMs })` claims and runs work until its time budget is spent, then returns. Two drivers call the same
function:

- **Serverless:** Vercel Cron calls `POST /api/worker/tick` every minute with a bearer secret; `budgetMs` is about
  50 seconds.
- **Server:** `node worker.js` loops `runTick` continuously. It is used in Docker Compose and on a VPS.

Long work (crawling a site, a batch import) is split into small jobs that each finish well inside one tick.

### 4.3 Website integration (no duplication)

- **Read:** WINJO OS reads the website's `enquiries`, `site_enquiries`, `organizations`, `quotes`, `deposits`,
  `website_subscriptions` and `website_subscription_payments` through **read-only views** in schema `os_src`. A
  dedicated database role holds `SELECT` only. The website remains the owner of those rows.
- **Ingest:** an `integrations` job runs every minute, picks up new enquiries by `created_at` cursor, and creates or
  updates the CRM person, organisation, deal, activity and attribution touchpoint. Re-running it is idempotent (keyed
  by the website row id).
- **Revenue:** paid deposits, balances and subscription payments become `os.revenue_entries` linked to the deal, keyed
  by the Stripe-backed row id. Revenue is **observed** data.
- **Attribution capture (needs a website change, Phase 5):** a small first-party script on winjodigital.co.uk stores
  UTMs, referrer, landing page and a random visitor id in a first-party cookie, only after analytics consent; the
  enquiry form sends them along. A strictly-necessary, cookieless mode records only page and UTM at submit time when
  consent is refused.

If WINJO OS is ever put on a separate database, the same views become a pull from the website's database over a
read-only connection. The services do not change.

### 4.4 Email

- `comms` has a `Transport` interface with `send(message)`, `poll(since)` and `health()`. The first adapter is
  **SMTP + IMAP** (nodemailer + imapflow) against the venture's mailbox.
- Outbound messages get a WINJO `Message-ID`. Replies are matched by `In-Reply-To`/`References`, then by sender
  address and thread subject. A matched reply writes an inbound message and an `inbound_message.received` event, which
  **cancels any active sequence for that person, organisation and deal**.
- Bounces (DSNs) and auto-replies are parsed, classified and handled separately: a bounce marks the address invalid
  and suppresses it; an out-of-office pauses the sequence until its return date if one can be read, otherwise 7 days.
- A copy of each sent message is appended to the mailbox's Sent folder, so the mailbox stays the human record too.

### 4.5 Prospecting pipeline

`discover → normalise → dedupe → enrich (Companies House) → audit website → score → summarise (AI) → review queue →
(human approves) → CRM organisation with status 'prospect'`. Contact is a separate decision governed by `consent`;
approval to *discover* is never approval to *contact*.

### 4.6 AI

All model calls go through `ai.run(purpose, input, schema)`. No module imports a provider SDK. See
`06-ai-orchestration.md`.

### 4.7 First-party analytics

- A beacon endpoint `/t` accepts page views and CTA clicks: `{visitor_id, session_id, url, referrer, utm_*, cta_id,
  ts}`. No third-party scripts and no fingerprinting. IPs are dropped after a coarse country lookup (or not used at
  all), and user agents are reduced to a device class.
- Without analytics consent, only aggregate counts are kept (no visitor id).
- Raw events are kept 13 months, then aggregated (see retention, `07-security-and-compliance.md`).

## 5. Technology choices

| Concern | Choice | Why (and what was rejected) |
|---|---|---|
| Frontend | Next.js App Router, React Server Components, plain CSS modules | Same as the website. Rejected: a separate SPA plus API (two deployables). |
| Backend | Next.js route handlers and server actions plus `src/modules` services; a separate worker entry point | One codebase. Rejected: NestJS and Express (extra framework, no gain). |
| Database | PostgreSQL 16+, plain SQL migrations (numbered files, applied by a small owned runner) | Portable, readable. Rejected: Prisma (engine binary, migration lock-in); Supabase-specific features. |
| Search | Postgres full-text search (`tsvector`) plus `pg_trgm` for fuzzy names | No Elasticsearch to host. |
| Duplicate detection | Normalised keys (domain, E.164 phone, email, company number, postcode plus name trigram) with a scored match | See `04-data-model.md` §5. |
| Auth | Own email + password (argon2id) **with mandatory TOTP**, server-side sessions in Postgres, httpOnly cookies | Few staff users; no vendor. Rejected: Supabase Auth (ties the OS to Supabase), Auth0/Clerk (paid). |
| Permissions | Role-based, per venture (owner, admin, sales, marketing, viewer), checked in services; Postgres row-level security as a second line on `os.*` | Defence in depth. |
| Queue and scheduler | `os.jobs` with SKIP LOCKED, `os.schedules` for recurring jobs | No Redis. Rejected: pg-boss (fine, but our own ~300 lines is simpler to own and audit). |
| Logging | Structured JSON logs (our own ~60-line logger with secret redaction) to stdout; `os.audit_log` for business actions; `os.ai_calls` and `os.job_runs` for operations | Platform log capture on Vercel or Docker, with no paid log service. |
| Monitoring | `/api/health` (DB, queue lag, dead jobs, mailbox health, AI budget), a "System" page, and a daily owner digest that flags failures | No paid APM. |
| Backups | Nightly `pg_dump` of the `os` schema, encrypted with `age`, kept in two places; monthly restore drill | Where the copies go is a decision for you (see §6). |
| Testing | Vitest (unit), integration tests against a real throwaway PostgreSQL 16 (one fresh database per test file), Playwright (E2E against a production build), fixture-based metric reconciliation | Same tools as the website. PGlite was dropped: it cannot test concurrent workers, which need real connections. |
| Deployment | Git push → CI (lint, typecheck, test, migrate dry-run) → deploy. Dockerfile and `docker-compose.yml` kept working at all times as the **exit route** | Avoids lock-in to any host. |

## 6. Hosting: decided — option A (6 December 2026)

WINJO OS cannot run on a genuinely free, always-on host without real reliability risk (`01-discovery.md` §4). The
code runs on any of these without changes:

| Option | New cost | Pros | Cons |
|---|---|---|---|
| **A. Existing Vercel Pro + website Postgres, separate `os` schema** *(recommended to start)* | **£0 new** | Already paid. Direct, observed lead-to-revenue joins with no sync. Per-minute cron covers the worker. | Uses two paid services you already have, so it needs your approval. The website DB's plan and size limits must be confirmed. Serverless time limits mean work is chunked (designed for). |
| B. One small VPS with Docker Compose (app, worker, Postgres, backups) | About £4–£8 a month | Most control, with no serverless limits. | New recurring cost; you maintain the server (patching). Website data is reached through a read-only remote connection. |
| C. Your own hardware + Cloudflare Tunnel | £0 | Fully owned. | Uptime depends on your home power and broadband. |

**Decision:** you chose **A** (a separate Vercel project on your Pro account, schema `os` in the website's free-plan
Supabase database). **Recommendation that stands:** keep B's Docker Compose working in CI so moving costs an afternoon, not a
rebuild. Backups go to two places you choose (for example an encrypted copy pulled to your own machine plus one other
location). Under the policy, the backup destination must also be free or approved.
