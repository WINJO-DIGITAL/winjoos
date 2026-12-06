# 09 — Implementation status

Updated 6 December 2026.

| Phase | State |
|---|---|
| 0. Foundations | **Built and tested; awaiting your sign-off.** Not yet deployed (see "To go live" below). |
| 1. CRM core and website ingest | **In progress.** Data model, services and every data acceptance test done and pushed; screens next. Built ahead of your Phase 0 sign-off under your instruction to work autonomously; nothing is deployed. |
| 2 onwards | Not started. |

## Phase 0: what was built

- **Repository scaffold:** Next.js 16, React 19, TypeScript strict, ESLint with a module-boundary rule (other code may
  import a module only through its `index.ts`).
- **Migration runner** (`src/lib/migrations.ts`, `npm run db:migrate`): numbered SQL files, one transaction each, under
  an advisory lock, with checksums so an applied file cannot be edited silently.
- **Schema `os`** (`db/migrations/0001_platform.sql`): ventures, users, recovery codes, memberships, sessions, secrets,
  audit log, outbox, jobs, schedules, rate limits and worker heartbeats. Supabase's API roles are revoked from the
  schema and row-level security is on for every table, so the website's public API can never reach WINJO OS data.
- **Sign-in:** email and password (argon2id), **mandatory authenticator app (TOTP)**, ten single-use recovery codes,
  server-side sessions (12 hours idle, 7 days at most), lockout after repeated failures, a per-network rate limit, and
  no record of full IP addresses (only the network prefix).
- **Roles** per venture: owner, admin, sales, marketing, viewer.
- **Append-only audit log**, enforced by the database itself.
- **Encrypted secrets store** (AES-256-GCM, key kept outside the database) and a logger that redacts secrets.
- **Background work:** job queue with retries, backoff, dead-lettering and stale-lock recovery; transactional outbox for
  events; recurring schedules; one `runTick` worker driven by Vercel Cron every minute or by `npm run worker`.
- **System page** (`/system`): health, failed jobs with a Retry button, worker runs and the audit log. Public
  `/api/health` reveals only `ok`, `degraded` or `down`.
- **Exit route:** `Dockerfile` and `docker-compose.yml` (Postgres, migrations, app, worker).
- **CI:** `.github/workflows/ci.yml` (typecheck, lint, unit, integration, build, browser tests, Docker build and start).

## Phase 0 acceptance criteria

| Criterion (from 08) | Evidence | Result |
|---|---|---|
| Migrations apply from empty on Postgres 16 | `tests/integration/migrations.test.ts`; also the scripted run of `npm run db:migrate` twice (second run: "up to date") | Pass |
| Sign-in requires TOTP | `tests/integration/auth.test.ts` (a password alone gives a pending session that cannot reach the app); `tests/e2e/platform.e2e.ts` in a real browser | Pass |
| Role matrix test passes | `tests/unit/permissions.test.ts` | Pass |
| 1,000 jobs across 4 concurrent workers each run exactly once | `tests/integration/jobs.test.ts` | Pass |
| A job killed mid-run is retried after its lock expires | `tests/integration/jobs.test.ts` (stale lock), plus a hung handler timed out and retried | Pass |
| A failing job goes dead after `max_attempts` and alerts | `tests/integration/jobs.test.ts` (a `job.dead` event is emitted); `audit-secrets-health.test.ts` (health turns *degraded* and names it) | Pass, with a limit: the "alert" today is the health status and the System page. An email alert to you comes with email in Phase 2. |
| The audit log rejects UPDATE and DELETE | `tests/integration/audit-secrets-health.test.ts` (also TRUNCATE) | Pass |
| Secrets round-trip encrypted and never appear in logs | `tests/integration/audit-secrets-health.test.ts`, `tests/unit/crypto-and-logs.test.ts` | Pass |
| `docker compose up` gives a working system | **Not run here: this build environment has no Docker daemon.** CI's `docker` job builds the image and starts the stack. Locally checked instead: the production install without dev dependencies starts the app (sign-in page 200, health `ok`), runs migrations and runs the worker. | **Unverified until CI runs it** |

Test totals on 6 December 2026: 21 unit, 44 integration (real PostgreSQL 16), 9 browser tests (Chromium, production
build, desktop and a 375 px phone screen). Typecheck, lint and `next build` clean.

## Known limitations of Phase 0

- **Backups do not exist yet.** The free Supabase plan gives no restorable backups, so a nightly encrypted `pg_dump`
  is needed before real lead data is stored (Phase 1). It needs a destination you approve (decision 4).
- **No email yet**, so no alert emails and **no password reset**. A lost authenticator is covered by the recovery
  codes; a lost password is not yet. Until a reset flow arrives (Phase 2, with email), the fallback is creating another
  owner account with `npm run owner:create`.
- **Single venture at launch** (WINJO Digital), though every table already carries the venture.
- **AI is off** (budget £0). Nothing in Phase 0 uses AI.

## Phase 1: progress so far

Done and tested (commit "Phase 1 (part 1)"):

- Migration `0002_crm`: organisations, people, contact details, pipeline and deals, an append-only timeline, tasks,
  appointments, custom fields, duplicate review, merges, CSV imports with rollback, revenue, and read-only views
  (schema `os_src`) over the website's enquiry, quote and payment tables. Those views are created only where the
  website's tables exist, and nothing in WINJO OS writes to the website's tables.
- Acceptance results (08, Phase 1):
  - website ingest, run twice: every agency enquiry appears exactly once with person, organisation, deal and
    activity; client-site enquiries are left alone; quote moves apply once; payments are linked and the total equals
    the website's paid rows (no double counting);
  - duplicate rules: all 200 labelled probes get their expected score and rule; no false blocks;
  - merge keeps every activity and records a snapshot of what was removed;
  - 5,000-row CSV import completes in about 27 s in the background worker, reports 100 duplicates, 50 possible
    duplicates and 49 unreadable rows exactly as labelled, and rolls back keeping the records worked on since;
  - search by partial name, domain, website, email, phone, postcode or deal title: under 10 ms median at 50,000
    organisations and people (target 300 ms).
- The tests found and fixed five real defects before any data was at risk (listed in the commit message), including
  one that would have stopped migration `0002` running on the shared Supabase database.

Still to do in Phase 1: the CRM screens (lists, detail pages, deals board, tasks, duplicate review, import and export,
settings), browser tests on desktop and phone, and the phase write-up.

**Needs you before Phase 1 holds real data:** the same go-live items below, plus your go-ahead to run migration
`0002` on the shared database, and an approved backup destination (decision 4), because the CRM is the first thing
that stores personal data.

## To go live on Vercel (needs you)

Nothing has been changed in your Supabase or Vercel accounts. To deploy:

1. **Database connection strings** for project `oqwkvrhkgmuhrrxfsahx` (Supabase dashboard → Connect): the
   **transaction pooler** URL (port 6543) for the app and the **session pooler** URL (port 5432) for migrations. They
   go into the Vercel project's environment variables, never into the repository or the chat.
2. **Your go-ahead to run migration `0001`** on that database. It only creates schema `os`; it does not touch the
   website's tables. (It also enables the `citext` and `pgcrypto` extensions if they are not already on.)
3. **Your go-ahead to create the Vercel project** (for example `winjo-os`) from this repository, with
   `DATABASE_URL`, `WINJO_OS_DATA_KEY`, `CRON_SECRET` and `DATABASE_PREPARE=false`.
4. Then create your owner account: `npm run owner:create -- --email <you> --name "<your name>"` with
   `DATABASE_URL` pointing at the database, and sign in to enrol your authenticator app.
