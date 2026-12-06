-- WINJO OS, Phase 1: the CRM core and the read-only link to the website's data.
-- Conventions (docs/architecture/04-data-model.md): uuid keys, venture_id on every business row, money in integer
-- pence, text enumerations with CHECK constraints, source/source_ref on everything that came from outside.

create extension if not exists pg_trgm with schema public;

-- WINJO Digital is tenant "wnjo" on the website (its fixed id comes from the website's own migrations).
update os.ventures set tenant_id = '00000000-0000-4000-8000-000000000001' where slug = 'winjo-digital' and tenant_id is null;

-- ───────────────────────────── Normalisation helpers (immutable, so indexes can use them) ─────────────────────────────
-- Organisation names for matching: lower case, "&" as "and", legal suffixes and punctuation removed.
create or replace function os.norm_org_name(n text) returns text language sql immutable parallel safe as $$
  select nullif(trim(regexp_replace(regexp_replace(regexp_replace(
    lower(replace(coalesce(n, ''), '&', ' and ')),
    '[^a-z0-9 ]+', ' ', 'g'),
    '\m(the|ltd|limited|plc|llp|llc|inc|co|company|uk|group)\M', ' ', 'g'),
    '\s+', ' ', 'g')), '')
$$;

-- Person names for matching: lower case, letters, digits and single spaces only.
create or replace function os.norm_person_name(n text) returns text language sql immutable parallel safe as $$
  select nullif(trim(regexp_replace(regexp_replace(lower(coalesce(n, '')), '[^a-z0-9 ]+', ' ', 'g'), '\s+', ' ', 'g')), '')
$$;

-- ───────────────────────────── Organisations ─────────────────────────────
create table os.organizations (
  id uuid primary key default gen_random_uuid(),
  venture_id uuid not null references os.ventures on delete cascade,
  name text not null check (length(trim(name)) > 0),
  name_norm text generated always as (os.norm_org_name(name)) stored,
  legal_name text,
  company_number text check (company_number ~ '^[A-Z0-9]{8}$'),
  legal_form text not null default 'unknown' check (legal_form in ('ltd', 'plc', 'llp', 'lp', 'scottish_partnership',
    'partnership', 'sole_trader', 'charity', 'public_body', 'other', 'unknown')),
  -- PECR subscriber type, derived from the legal form so the two can never disagree. Unknown is treated as an
  -- individual by the sending rules (Phase 2): only a known corporate body may receive unsolicited B2B email.
  subscriber_type text generated always as (case
    when legal_form in ('ltd', 'plc', 'llp', 'scottish_partnership', 'public_body') then 'corporate'
    when legal_form in ('sole_trader', 'partnership', 'lp') then 'individual'
    else 'unknown' end) stored,
  website text,
  domain text check (domain = lower(domain)),
  phone_e164 text check (phone_e164 ~ '^\+[1-9][0-9]{6,14}$'),
  address_line1 text,
  address_line2 text,
  town text,
  postcode text check (postcode ~ '^[A-Z0-9]{2,4} [0-9][A-Z]{2}$'),
  category text,
  sic_codes text[] not null default '{}',
  lifecycle text not null default 'prospect' check (lifecycle in ('prospect', 'lead', 'qualified', 'opportunity',
    'customer', 'former_customer', 'disqualified')),
  owner_user_id uuid references os.users on delete set null,
  source text not null check (source ~ '^[a-z_]+$'),
  source_ref text,
  custom jsonb not null default '{}'::jsonb check (jsonb_typeof(custom) = 'object'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create trigger organizations_touch before update on os.organizations for each row execute function os.touch_updated_at();
create unique index organizations_company_number on os.organizations (venture_id, company_number) where company_number is not null;
create unique index organizations_domain on os.organizations (venture_id, domain) where domain is not null;
create index organizations_name_trgm on os.organizations using gin (name_norm gin_trgm_ops);
-- text_pattern_ops so the search box's "starts with" lookups use an index whatever the database's collation.
create index organizations_postcode on os.organizations (venture_id, postcode text_pattern_ops);
create index organizations_domain_prefix on os.organizations (venture_id, domain text_pattern_ops) where domain is not null;
create index organizations_phone on os.organizations (venture_id, phone_e164) where phone_e164 is not null;
create index organizations_owner on os.organizations (venture_id, owner_user_id);
create index organizations_recent on os.organizations (venture_id, updated_at desc);

-- ───────────────────────────── People ─────────────────────────────
create table os.people (
  id uuid primary key default gen_random_uuid(),
  venture_id uuid not null references os.ventures on delete cascade,
  organization_id uuid references os.organizations on delete set null,
  full_name text not null check (length(trim(full_name)) > 0),
  name_norm text generated always as (os.norm_person_name(full_name)) stored,
  role_title text,
  lifecycle text not null default 'lead' check (lifecycle in ('prospect', 'lead', 'qualified', 'customer',
    'former_customer', 'disqualified')),
  owner_user_id uuid references os.users on delete set null,
  source text not null check (source ~ '^[a-z_]+$'),
  source_ref text,
  custom jsonb not null default '{}'::jsonb check (jsonb_typeof(custom) = 'object'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create trigger people_touch before update on os.people for each row execute function os.touch_updated_at();
create index people_org on os.people (organization_id);
create index people_name_trgm on os.people using gin (name_norm gin_trgm_ops);
create index people_recent on os.people (venture_id, updated_at desc);

-- One row per email address or phone number. Consent (Phase 2) attaches here.
create table os.contact_points (
  id uuid primary key default gen_random_uuid(),
  venture_id uuid not null references os.ventures on delete cascade,
  person_id uuid references os.people on delete cascade,
  organization_id uuid references os.organizations on delete cascade,
  kind text not null check (kind in ('email', 'phone')),
  value text not null,
  value_norm text not null,
  is_role_address boolean not null default false,
  is_primary boolean not null default false,
  status text not null default 'unverified' check (status in ('unverified', 'valid', 'bounced', 'invalid')),
  source text not null check (source ~ '^[a-z_]+$'),
  source_ref text,
  created_at timestamptz not null default now(),
  check (person_id is not null or organization_id is not null),
  check ((kind = 'email' and value_norm ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$') or (kind = 'phone' and value_norm ~ '^\+[1-9][0-9]{6,14}$')),
  unique (venture_id, kind, value_norm)
);
create index contact_points_person on os.contact_points (person_id);
create index contact_points_org on os.contact_points (organization_id);
create index contact_points_prefix on os.contact_points (venture_id, kind, value_norm text_pattern_ops);

-- ───────────────────────────── Pipelines and deals ─────────────────────────────
create table os.pipelines (
  id uuid primary key default gen_random_uuid(),
  venture_id uuid not null references os.ventures on delete cascade,
  name text not null,
  is_default boolean not null default false,
  created_at timestamptz not null default now(),
  unique (venture_id, name)
);
create unique index pipelines_one_default on os.pipelines (venture_id) where is_default;

create table os.pipeline_stages (
  id uuid primary key default gen_random_uuid(),
  pipeline_id uuid not null references os.pipelines on delete cascade,
  key text not null check (key ~ '^[a-z_]+$'),
  name text not null,
  position int not null,
  kind text not null check (kind in ('open', 'won', 'lost')),
  probability_pct int not null default 0 check (probability_pct between 0 and 100),
  sla_hours int check (sla_hours > 0),          -- a deal longer than this in the stage is "stuck"
  unique (pipeline_id, key),
  unique (pipeline_id, position) deferrable initially deferred
);

create table os.deals (
  id uuid primary key default gen_random_uuid(),
  venture_id uuid not null references os.ventures on delete cascade,
  organization_id uuid references os.organizations on delete set null,
  person_id uuid references os.people on delete set null,
  pipeline_id uuid not null references os.pipelines,
  stage_id uuid not null references os.pipeline_stages,
  title text not null check (length(trim(title)) > 0),
  value_pence bigint check (value_pence >= 0),
  expected_close date,
  status text not null default 'open' check (status in ('open', 'won', 'lost')),
  lost_reason_code text check (lost_reason_code in ('price', 'timing', 'no_response', 'competitor', 'not_fit',
    'no_budget', 'went_elsewhere', 'duplicate', 'other')),
  lost_reason text,
  owner_user_id uuid references os.users on delete set null,
  source text not null check (source ~ '^[a-z_]+$'),
  source_ref text,
  stage_entered_at timestamptz not null default now(),
  opened_at timestamptz not null default now(),
  closed_at timestamptz,
  custom jsonb not null default '{}'::jsonb check (jsonb_typeof(custom) = 'object'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((status = 'open') = (closed_at is null)),
  check (status <> 'lost' or lost_reason_code is not null)
);
create trigger deals_touch before update on os.deals for each row execute function os.touch_updated_at();
create unique index deals_source on os.deals (venture_id, source, source_ref) where source_ref is not null;
create index deals_board on os.deals (venture_id, pipeline_id, stage_id) where status = 'open';
create index deals_org on os.deals (organization_id);
create index deals_person on os.deals (person_id);
create index deals_title_trgm on os.deals using gin (lower(title) gin_trgm_ops);

create table os.deal_stage_history (
  id bigserial primary key,
  deal_id uuid not null references os.deals on delete cascade,
  from_stage uuid references os.pipeline_stages,
  to_stage uuid not null references os.pipeline_stages,
  changed_at timestamptz not null default now(),
  changed_by text not null
);
create index on os.deal_stage_history (deal_id, changed_at);

-- ───────────────────────────── The timeline (append-only) ─────────────────────────────
create table os.activities (
  id uuid primary key default gen_random_uuid(),
  venture_id uuid not null references os.ventures on delete cascade,
  occurred_at timestamptz not null default now(),
  recorded_at timestamptz not null default now(),
  type text not null check (type ~ '^[a-z_]+$'),
  person_id uuid,
  organization_id uuid,
  deal_id uuid,
  actor_type text not null check (actor_type in ('user', 'system', 'ai', 'integration')),
  actor_id text,
  summary text not null,
  body text,
  data jsonb not null default '{}'::jsonb,
  ref_table text,
  ref_id uuid,
  dedupe_key text unique,                     -- makes imported entries idempotent
  check (person_id is not null or organization_id is not null or deal_id is not null)
);
create index activities_person on os.activities (person_id, occurred_at desc) where person_id is not null;
create index activities_org on os.activities (organization_id, occurred_at desc) where organization_id is not null;
create index activities_deal on os.activities (deal_id, occurred_at desc) where deal_id is not null;
create index activities_recent on os.activities (venture_id, occurred_at desc);

-- Entries are never edited. The only permitted change is re-pointing links when records are merged; the only
-- permitted deletes are the import rollback and erasure routines, which set os.timeline_delete for their transaction.
create or replace function os.activities_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    if current_setting('os.timeline_delete', true) = 'on' then return old; end if;
    raise exception 'os.activities is append-only (DELETE refused)' using errcode = '42501';
  end if;
  if (new.id, new.venture_id, new.occurred_at, new.recorded_at, new.type, new.actor_type, new.actor_id, new.summary,
      new.body, new.data, new.ref_table, new.ref_id, new.dedupe_key)
     is distinct from
     (old.id, old.venture_id, old.occurred_at, old.recorded_at, old.type, old.actor_type, old.actor_id, old.summary,
      old.body, old.data, old.ref_table, old.ref_id, old.dedupe_key) then
    raise exception 'os.activities is append-only (only links may change, when records merge)' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger activities_append_only before update or delete on os.activities
  for each row execute function os.activities_guard();
create trigger activities_no_truncate before truncate on os.activities
  for each statement execute function os.audit_log_is_append_only();

-- ───────────────────────────── Tasks and appointments ─────────────────────────────
create table os.tasks (
  id uuid primary key default gen_random_uuid(),
  venture_id uuid not null references os.ventures on delete cascade,
  title text not null check (length(trim(title)) > 0),
  notes text,
  due_at timestamptz,
  priority int not null default 2 check (priority between 1 and 3),   -- 1 high, 2 normal, 3 low
  status text not null default 'open' check (status in ('open', 'done', 'cancelled')),
  assigned_to uuid references os.users on delete set null,
  person_id uuid references os.people on delete cascade,
  organization_id uuid references os.organizations on delete cascade,
  deal_id uuid references os.deals on delete cascade,
  origin text not null check (origin in ('manual', 'system', 'sequence', 'ai_suggestion', 'sla_breach', 'import')),
  completed_at timestamptz,
  created_by text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((status = 'done') = (completed_at is not null))
);
create trigger tasks_touch before update on os.tasks for each row execute function os.touch_updated_at();
create index tasks_open on os.tasks (venture_id, due_at) where status = 'open';
create index tasks_org on os.tasks (organization_id);
create index tasks_person on os.tasks (person_id);
create index tasks_deal on os.tasks (deal_id);

create table os.appointments (
  id uuid primary key default gen_random_uuid(),
  venture_id uuid not null references os.ventures on delete cascade,
  title text not null,
  person_id uuid references os.people on delete cascade,
  organization_id uuid references os.organizations on delete cascade,
  deal_id uuid references os.deals on delete cascade,
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  location text,
  status text not null default 'booked' check (status in ('booked', 'attended', 'no_show', 'cancelled')),
  booked_via text not null default 'manual',
  created_by text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (ends_at > starts_at),
  check (person_id is not null or organization_id is not null or deal_id is not null)
);
create trigger appointments_touch before update on os.appointments for each row execute function os.touch_updated_at();
create index appointments_upcoming on os.appointments (venture_id, starts_at) where status = 'booked';

-- ───────────────────────────── Custom fields ─────────────────────────────
create table os.custom_field_defs (
  id uuid primary key default gen_random_uuid(),
  venture_id uuid not null references os.ventures on delete cascade,
  entity text not null check (entity in ('organization', 'person', 'deal')),
  key text not null check (key ~ '^[a-z][a-z0-9_]{0,39}$'),
  label text not null,
  type text not null check (type in ('text', 'number', 'date', 'bool', 'select', 'url')),
  options text[] not null default '{}',
  position int not null default 0,
  created_at timestamptz not null default now(),
  unique (venture_id, entity, key),
  check (type <> 'select' or cardinality(options) > 0)
);

-- ───────────────────────────── Duplicates and merges ─────────────────────────────
create table os.duplicate_candidates (
  id uuid primary key default gen_random_uuid(),
  venture_id uuid not null references os.ventures on delete cascade,
  entity text not null check (entity in ('organization', 'person')),
  a_id uuid not null,
  b_id uuid not null,
  score int not null check (score between 1 and 100),
  rule text not null,
  status text not null default 'open' check (status in ('open', 'merged', 'dismissed')),
  decided_by text,
  decided_at timestamptz,
  created_at timestamptz not null default now(),
  check (a_id < b_id),
  unique (entity, a_id, b_id)
);
create index duplicate_candidates_open on os.duplicate_candidates (venture_id, score desc) where status = 'open';

create table os.merges (
  id uuid primary key default gen_random_uuid(),
  venture_id uuid not null references os.ventures on delete cascade,
  entity text not null check (entity in ('organization', 'person')),
  survivor_id uuid not null,
  merged_id uuid not null,
  merged_snapshot jsonb not null,             -- the removed record as it was, for the record
  moved jsonb not null,                       -- how many rows of each kind were re-pointed
  merged_by text not null,
  merged_at timestamptz not null default now()
);

-- ───────────────────────────── CSV import ─────────────────────────────
create table os.imports (
  id uuid primary key default gen_random_uuid(),
  venture_id uuid not null references os.ventures on delete cascade,
  filename text not null,
  status text not null default 'previewed' check (status in ('previewed', 'committing', 'committed', 'rolling_back',
    'rolled_back', 'failed')),
  headers text[] not null,
  mapping jsonb not null,
  row_count int not null,
  created_count int not null default 0,
  duplicate_count int not null default 0,
  possible_duplicate_count int not null default 0,
  error_count int not null default 0,
  error text,
  rollback_report jsonb,
  created_by text not null,
  created_at timestamptz not null default now(),
  committed_at timestamptz,
  rolled_back_at timestamptz
);

create table os.import_rows (
  import_id uuid not null references os.imports on delete cascade,
  row_no int not null,
  data jsonb not null,
  outcome text check (outcome in ('created', 'duplicate', 'possible_duplicate', 'error')),
  message text,
  organization_id uuid,
  person_id uuid,
  created_ids jsonb not null default '{}'::jsonb,   -- what this row created, so rollback removes exactly that
  org_name_norm text,                               -- the organisation name as written in this row, normalised
  primary key (import_id, row_no)
);
create index import_rows_pending on os.import_rows (import_id, row_no) where outcome is null;
create index import_rows_org_name on os.import_rows (import_id, org_name_norm) where org_name_norm is not null;

-- ───────────────────────────── Revenue ─────────────────────────────
create table os.revenue_entries (
  id uuid primary key default gen_random_uuid(),
  venture_id uuid not null references os.ventures on delete cascade,
  deal_id uuid references os.deals on delete set null,
  organization_id uuid references os.organizations on delete set null,
  person_id uuid references os.people on delete set null,
  amount_pence bigint not null check (amount_pence >= 0),
  currency text not null default 'GBP' check (currency = 'GBP'),
  kind text not null check (kind in ('deposit', 'balance', 'subscription', 'one_off', 'manual')),
  received_at timestamptz not null,
  link_basis text not null check (link_basis in ('quote_enquiry', 'subscription_enquiry', 'email', 'manual', 'none')),
  source text not null check (source ~ '^[a-z_]+$'),
  source_ref text not null,
  created_at timestamptz not null default now(),
  unique (source, source_ref)                -- the same payment can never be counted twice
);
create index revenue_deal on os.revenue_entries (deal_id);
create index revenue_venture on os.revenue_entries (venture_id, received_at desc);

-- What has been taken in from outside (website rows), so a re-run never imports twice even after merges.
create table os.ingested (
  source text not null,
  source_ref text not null,
  venture_id uuid not null references os.ventures on delete cascade,
  result jsonb not null default '{}'::jsonb,
  ingested_at timestamptz not null default now(),
  primary key (source, source_ref)
);

-- ───────────────────────────── Default pipeline ─────────────────────────────
insert into os.pipelines (venture_id, name, is_default)
select id, 'Sales', true from os.ventures where slug = 'winjo-digital';

insert into os.pipeline_stages (pipeline_id, key, name, position, kind, probability_pct, sla_hours)
select p.id, s.key, s.name, s.position, s.kind, s.probability, s.sla
from os.pipelines p
cross join (values
  ('new', 'New enquiry', 1, 'open', 10, 24),
  ('contacted', 'Contacted', 2, 'open', 20, 72),
  ('qualified', 'Qualified', 3, 'open', 40, 168),
  ('proposal', 'Proposal sent', 4, 'open', 60, 336),
  ('won', 'Won', 5, 'won', 100, null),
  ('lost', 'Lost', 6, 'lost', 0, null)
) as s(key, name, position, kind, probability, sla)
where p.is_default;

-- ───────────────────────────── Website data, read-only ─────────────────────────────
-- Views in schema os_src over the website's own tables. They are (re)created by os.refresh_source_views(), which
-- does nothing for a table that does not exist, so the same migration runs on a database without the website (a
-- laptop, Docker, tests) and on the shared Supabase database. Nothing in WINJO OS writes to the website's tables.
create schema if not exists os_src;
revoke all on schema os_src from public;
do $$
declare r text;
begin
  foreach r in array array['anon', 'authenticated', 'service_role'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on schema os_src from %I', r);
    end if;
  end loop;
end $$;

create or replace function os.refresh_source_views() returns text[] language plpgsql as $$
declare
  made text[] := '{}';
  has_answers boolean := exists (select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'enquiries' and column_name = 'answers');
  has_handled boolean := exists (select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'enquiries' and column_name = 'handled_at');
  has_kind boolean := exists (select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'deposits' and column_name = 'kind');
begin
  if to_regclass('public.enquiries') is not null then
    execute format($v$
      create or replace view os_src.enquiries as
      select id, tenant_id, reference, kind, name, email, company, topic, budget, timeline, subject, body,
             %s as answers, %s as handled_at, created_at
      from public.enquiries$v$,
      case when has_answers then 'answers' else 'null::jsonb' end,
      case when has_handled then 'handled_at' else 'null::timestamptz' end);
    made := array_append(made, 'enquiries');
  end if;

  if to_regclass('public.quotes') is not null then
    execute $v$
      create or replace view os_src.quotes as
      select id, tenant_id, reference, enquiry_id, status, created_at, updated_at from public.quotes$v$;
    made := array_append(made, 'quotes');
  end if;

  if to_regclass('public.deposits') is not null and to_regclass('public.quote_acceptances') is not null
     and to_regclass('public.quotes') is not null then
    execute format($v$
      create or replace view os_src.quote_payments as
      select d.id, d.tenant_id, %s as kind, d.amount_pence, d.paid_at, q.id as quote_id, q.reference as quote_reference,
             q.enquiry_id
      from public.deposits d
      join public.quote_acceptances a on a.id = d.quote_acceptance_id
      join public.quotes q on q.id = a.quote_id
      where d.status = 'paid'$v$,
      case when has_kind then 'd.kind' else '''deposit''::text' end);
    made := array_append(made, 'quote_payments');
  end if;

  if to_regclass('public.website_subscription_payments') is not null then
    execute $v$
      create or replace view os_src.subscription_payments as
      select p.id, p.tenant_id, p.amount_pence, p.paid_at, p.billing_reason, s.id as subscription_id,
             s.reference as subscription_reference, s.kind as subscription_kind, s.enquiry_reference,
             s.email, s.name, s.business_name
      from public.website_subscription_payments p
      join public.website_subscriptions s on s.id = p.subscription_id$v$;
    made := array_append(made, 'subscription_payments');
  end if;
  return made;
end $$;

select os.refresh_source_views();

-- Row-level security on, no policies (see 0001).
alter table os.organizations enable row level security;
alter table os.people enable row level security;
alter table os.contact_points enable row level security;
alter table os.pipelines enable row level security;
alter table os.pipeline_stages enable row level security;
alter table os.deals enable row level security;
alter table os.deal_stage_history enable row level security;
alter table os.activities enable row level security;
alter table os.tasks enable row level security;
alter table os.appointments enable row level security;
alter table os.custom_field_defs enable row level security;
alter table os.duplicate_candidates enable row level security;
alter table os.merges enable row level security;
alter table os.imports enable row level security;
alter table os.import_rows enable row level security;
alter table os.revenue_entries enable row level security;
alter table os.ingested enable row level security;

insert into os.schedules (name, queue, interval_seconds) values
  ('crm.website_ingest', 'crm.website_ingest', 300),
  ('crm.duplicate_scan', 'crm.duplicate_scan', 86400);
