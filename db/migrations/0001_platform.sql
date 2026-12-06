-- WINJO OS, Phase 0: platform foundations.
-- Everything lives in schema "os". The website's own tables in "public" are never touched by this migration.
-- Written for plain PostgreSQL 15+ so the same file runs on Supabase, a VPS or a laptop.

create schema if not exists os;

create extension if not exists citext with schema public;
create extension if not exists pgcrypto with schema public;

-- On Supabase the API roles must never see this schema, even if someone later exposes it to the Data API.
do $$
declare r text;
begin
  foreach r in array array['anon', 'authenticated', 'service_role'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on schema os from %I', r);
      execute format('alter default privileges in schema os revoke all on tables from %I', r);
      execute format('alter default privileges in schema os revoke all on sequences from %I', r);
      execute format('alter default privileges in schema os revoke all on functions from %I', r);
    end if;
  end loop;
end $$;
revoke all on schema os from public;

-- Shared trigger: keep updated_at honest.
create or replace function os.touch_updated_at() returns trigger language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end $$;

-- ───────────────────────────── Ventures ─────────────────────────────
create table os.ventures (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  name text not null check (length(trim(name)) > 0),
  tenant_id uuid,
  timezone text not null default 'Europe/London',
  settings jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create trigger ventures_touch before update on os.ventures for each row execute function os.touch_updated_at();

insert into os.ventures (slug, name) values ('winjo-digital', 'WINJO Digital');

-- ───────────────────────────── Users and access ─────────────────────────────
create table os.users (
  id uuid primary key default gen_random_uuid(),
  email citext not null unique check (email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  display_name text not null check (length(trim(display_name)) > 0),
  password_hash text not null,
  totp_secret_enc bytea,
  totp_enabled_at timestamptz,
  totp_last_step bigint,
  failed_attempts int not null default 0,
  locked_until timestamptz,
  status text not null default 'active' check (status in ('active', 'disabled')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create trigger users_touch before update on os.users for each row execute function os.touch_updated_at();

create table os.recovery_codes (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references os.users on delete cascade,
  code_hash bytea not null unique,
  used_at timestamptz,
  created_at timestamptz not null default now()
);
create index on os.recovery_codes (user_id);

create table os.memberships (
  user_id uuid not null references os.users on delete cascade,
  venture_id uuid not null references os.ventures on delete cascade,
  role text not null check (role in ('owner', 'admin', 'sales', 'marketing', 'viewer')),
  created_at timestamptz not null default now(),
  primary key (user_id, venture_id)
);

create table os.sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references os.users on delete cascade,
  token_hash bytea not null unique,
  stage text not null check (stage in ('mfa_setup', 'mfa_verify', 'active')),
  venture_id uuid references os.ventures on delete set null,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  ip_prefix text,
  device_class text
);
create index on os.sessions (user_id);
create index on os.sessions (expires_at);

-- ───────────────────────────── Secrets ─────────────────────────────
-- Values are AES-256-GCM ciphertext made by the application. The key never reaches the database.
create table os.secrets (
  id uuid primary key default gen_random_uuid(),
  venture_id uuid references os.ventures on delete cascade,
  name text not null check (name ~ '^[a-z0-9_.-]+$'),
  value_enc bytea not null,
  rotated_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);
create unique index secrets_scope_name on os.secrets (coalesce(venture_id, '00000000-0000-0000-0000-000000000000'::uuid), name);

-- ───────────────────────────── Audit log (append-only) ─────────────────────────────
create table os.audit_log (
  id bigserial primary key,
  at timestamptz not null default now(),
  actor_type text not null check (actor_type in ('user', 'system', 'ai', 'integration')),
  actor_id text,
  venture_id uuid,
  action text not null,
  entity_type text not null,
  entity_id text,
  detail jsonb not null default '{}'::jsonb,
  ip_prefix text
);
create index on os.audit_log (at desc);
create index on os.audit_log (entity_type, entity_id);

create or replace function os.audit_log_is_append_only() returns trigger language plpgsql as $$
begin
  raise exception 'os.audit_log is append-only (% refused)', tg_op using errcode = '42501';
end $$;
create trigger audit_log_no_update before update or delete on os.audit_log
  for each row execute function os.audit_log_is_append_only();
create trigger audit_log_no_truncate before truncate on os.audit_log
  for each statement execute function os.audit_log_is_append_only();

-- ───────────────────────────── Outbox (domain events) ─────────────────────────────
create table os.outbox (
  id bigserial primary key,
  venture_id uuid,
  type text not null check (type ~ '^[a-z_]+(\.[a-z_]+)+$'),
  subject_id text,
  payload jsonb not null default '{}'::jsonb,
  occurred_at timestamptz not null default now(),
  dispatched_at timestamptz,
  dispatch_attempts int not null default 0,
  dispatch_error text
);
create index outbox_pending on os.outbox (id) where dispatched_at is null;

-- ───────────────────────────── Job queue ─────────────────────────────
create table os.jobs (
  id uuid primary key default gen_random_uuid(),
  queue text not null check (queue ~ '^[a-z_]+(\.[a-z_]+)*$'),
  payload jsonb not null default '{}'::jsonb,
  idempotency_key text unique,
  run_at timestamptz not null default now(),
  priority int not null default 5 check (priority between 0 and 9),
  status text not null default 'queued' check (status in ('queued', 'running', 'done', 'dead')),
  attempts int not null default 0,
  max_attempts int not null default 5 check (max_attempts between 1 and 50),
  locked_until timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz
);
create index jobs_due on os.jobs (priority, run_at) where status = 'queued';
create index jobs_running on os.jobs (locked_until) where status = 'running';
create index jobs_dead on os.jobs (finished_at desc) where status = 'dead';

-- ───────────────────────────── Recurring schedules ─────────────────────────────
create table os.schedules (
  name text primary key check (name ~ '^[a-z_]+(\.[a-z_]+)*$'),
  queue text not null,
  payload jsonb not null default '{}'::jsonb,
  interval_seconds int not null check (interval_seconds >= 60),
  next_run_at timestamptz not null default now(),
  enabled boolean not null default true,
  last_enqueued_at timestamptz
);

-- ───────────────────────────── Rate limits (fixed window) ─────────────────────────────
create table os.rate_limits (
  key text not null,
  window_start timestamptz not null,
  hits int not null default 0,
  primary key (key, window_start)
);

-- ───────────────────────────── Worker heartbeats ─────────────────────────────
create table os.worker_ticks (
  id bigserial primary key,
  driver text not null check (driver in ('cron', 'loop', 'manual', 'test')),
  started_at timestamptz not null,
  finished_at timestamptz not null,
  jobs_run int not null default 0,
  jobs_failed int not null default 0,
  events_dispatched int not null default 0,
  recovered int not null default 0,
  error text
);
create index on os.worker_ticks (started_at desc);

-- Second line of defence: row-level security on, no policies. The application connects as the schema owner, which
-- bypasses RLS; any other role (for example Supabase's API roles) sees nothing even if granted access by mistake.
alter table os.ventures enable row level security;
alter table os.users enable row level security;
alter table os.recovery_codes enable row level security;
alter table os.memberships enable row level security;
alter table os.sessions enable row level security;
alter table os.secrets enable row level security;
alter table os.audit_log enable row level security;
alter table os.outbox enable row level security;
alter table os.jobs enable row level security;
alter table os.schedules enable row level security;
alter table os.worker_ticks enable row level security;
alter table os.rate_limits enable row level security;

insert into os.schedules (name, queue, interval_seconds) values
  ('maintenance.prune_sessions', 'maintenance.prune_sessions', 86400),
  ('maintenance.prune_finished_jobs', 'maintenance.prune_finished_jobs', 86400),
  ('maintenance.prune_rate_limits', 'maintenance.prune_rate_limits', 3600);
