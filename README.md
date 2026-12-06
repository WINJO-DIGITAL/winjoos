# WINJO OS

WINJO Digital's own marketing and sales operating system: CRM, lead discovery, follow-up automation, attribution,
analytics and AI assistance, owned outright and running on infrastructure WINJO Digital controls.

- **Architecture and decisions:** [`docs/architecture/`](docs/architecture/README.md)
- **What is built so far:** [`docs/architecture/09-implementation-status.md`](docs/architecture/09-implementation-status.md)
- **External services allowed:** only those in [the dependency register](docs/architecture/02-dependency-register.md).

## Run it on your machine

Needs Node.js 22 and PostgreSQL 15+ (or Docker).

```sh
npm ci
cp .env.example .env          # fill in DATABASE_URL, WINJO_OS_DATA_KEY and CRON_SECRET
set -a; . ./.env; set +a
npm run db:migrate
npm run owner:create -- --email you@example.com --name "Your Name"   # asks for a password
npm run dev                   # http://localhost:3000; sign in and enrol your authenticator app
npm run worker                # in a second terminal: background jobs
```

Or the whole system in Docker (fill in `.env` first, including `POSTGRES_PASSWORD`):

```sh
docker compose up --build
docker compose run --rm migrate npm run owner:create -- --email you@example.com --name "Your Name"
```

## Checks

```sh
npm run typecheck && npm run lint
npm test                      # unit + integration; starts a throwaway PostgreSQL if TEST_ADMIN_DATABASE_URL is unset
npm run build && npm run e2e  # browser tests against the production build
```

Integration and browser tests need PostgreSQL binaries installed locally (they start their own server in a temporary
folder) or an admin connection in `TEST_ADMIN_DATABASE_URL` / `E2E_ADMIN_DATABASE_URL`.

## Deploying (Vercel)

One Vercel project, separate from the website. Environment variables: `DATABASE_URL` (Supabase transaction pooler,
port 6543), `DATABASE_PREPARE=false`, `WINJO_OS_DATA_KEY`, `CRON_SECRET`. `vercel.json` runs the worker every
minute through Vercel Cron. Run migrations from your machine or CI with `MIGRATION_DATABASE_URL` set to the session
pooler (port 5432) before deploying code that needs them.

## Layout

```
db/migrations/        numbered SQL files (schema "os")
src/lib/              env, database pool, crypto, logging, migration runner
src/modules/<name>/   one folder per module; import only through its index.ts
src/server/           wiring shared by pages, routes and the worker
src/app/              screens and HTTP routes
scripts/              migrate, create-owner, worker
tests/                unit, integration (real Postgres), e2e (Playwright)
```
