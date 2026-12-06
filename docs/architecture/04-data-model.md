# 04 — Data model

Step 8 of the brief: the database schema. Everything lives in schema `os`. Website tables are only ever read, through
views in `os_src`.

## 1. Conventions

- Primary keys: `uuid` (`gen_random_uuid()`).
- Every business table has `venture_id uuid not null` and `created_at`/`updated_at timestamptz`.
- Money is **integer pence** (`bigint`), with currency `GBP` unless stated, as the website already does.
- Soft delete is **not** used for personal data: erasure is a real delete plus a tombstone in `os.erasure_log` (no
  personal data in the tombstone). Business records that must stay for accounts (revenue) are anonymised instead.
- Timelines are **append-only**: `os.activities` and `os.audit_log` have no UPDATE or DELETE grants, except the
  erasure routine, which runs as a dedicated role.
- Enumerations are `text` with `CHECK` constraints, so they can be extended by a migration without type juggling.
- Custom fields live in `custom jsonb`, validated in the service layer against `os.custom_field_defs`.
- Every row that came from outside records `source` and `source_ref`, so lineage can be traced.

## 2. Platform

```sql
create table os.ventures (
  id uuid primary key default gen_random_uuid(),
  slug text unique not null,             -- 'winjo-digital'
  name text not null,
  tenant_id uuid,                        -- link to public.tenants when the website knows this venture
  timezone text not null default 'Europe/London',
  settings jsonb not null default '{}',  -- quiet hours, daily send caps, default pipeline …
  created_at timestamptz not null default now()
);

create table os.users (
  id uuid primary key default gen_random_uuid(),
  email citext unique not null,
  display_name text not null,
  password_hash text not null,           -- argon2id
  totp_secret_enc bytea,                 -- AES-256-GCM, key from env; required before first sign-in completes
  status text not null default 'active' check (status in ('active','disabled')),
  created_at timestamptz not null default now()
);

create table os.memberships (
  user_id uuid references os.users on delete cascade,
  venture_id uuid references os.ventures on delete cascade,
  role text not null check (role in ('owner','admin','sales','marketing','viewer')),
  primary key (user_id, venture_id)
);

create table os.sessions (id uuid primary key, user_id uuid not null references os.users on delete cascade,
  token_hash bytea not null unique, created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(), expires_at timestamptz not null, ip_prefix text, user_agent_class text);

create table os.secrets (                -- SMTP passwords, AI keys, API keys; never returned to the browser
  id uuid primary key default gen_random_uuid(), venture_id uuid references os.ventures,
  name text not null, value_enc bytea not null, rotated_at timestamptz not null default now(),
  unique (venture_id, name));

create table os.audit_log (
  id bigserial primary key, at timestamptz not null default now(),
  actor_type text not null check (actor_type in ('user','system','ai','integration')),
  actor_id text, venture_id uuid, action text not null,   -- 'deal.stage_changed', 'message.approved', …
  entity_type text not null, entity_id uuid, diff jsonb, ip_prefix text);
```

## 3. CRM

```sql
create table os.organizations (
  id uuid primary key default gen_random_uuid(), venture_id uuid not null references os.ventures,
  name text not null, legal_name text,
  company_number text,                    -- Companies House
  legal_form text check (legal_form in ('ltd','plc','llp','lp','scottish_partnership','partnership',
                                        'sole_trader','charity','public_body','other','unknown')) default 'unknown',
  subscriber_type text not null default 'unknown'
    check (subscriber_type in ('corporate','individual','unknown')),   -- PECR classification, derived from legal_form
  website text, domain text,              -- domain normalised: lowercase, no www, punycode
  phone_e164 text, address jsonb, postcode text, geo point,
  category text, sic_codes text[],
  lifecycle text not null default 'prospect'
    check (lifecycle in ('prospect','lead','qualified','opportunity','customer','former_customer','disqualified')),
  owner_user_id uuid references os.users,
  source text not null, source_ref text,  -- 'website_enquiry', 'companies_house', 'osm', 'manual', 'csv_import' …
  first_touch_id uuid,                    -- os.touchpoints
  custom jsonb not null default '{}',
  search tsvector generated always as (to_tsvector('simple', coalesce(name,'')||' '||coalesce(domain,'')||' '||coalesce(postcode,''))) stored,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create unique index on os.organizations (venture_id, company_number) where company_number is not null;
create unique index on os.organizations (venture_id, domain) where domain is not null;
create index on os.organizations using gin (search);
create index on os.organizations using gin (name gin_trgm_ops);

create table os.people (
  id uuid primary key default gen_random_uuid(), venture_id uuid not null references os.ventures,
  organization_id uuid references os.organizations on delete set null,
  full_name text, role_title text,
  lifecycle text not null default 'lead' check (lifecycle in ('prospect','lead','qualified','customer','former_customer','disqualified')),
  owner_user_id uuid references os.users, source text not null, source_ref text,
  custom jsonb not null default '{}', created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);

create table os.contact_points (          -- one row per email, phone, …; consent attaches here
  id uuid primary key default gen_random_uuid(), venture_id uuid not null,
  person_id uuid references os.people on delete cascade,
  organization_id uuid references os.organizations on delete cascade,
  kind text not null check (kind in ('email','phone','mobile')),
  value text not null, value_norm text not null,   -- lowercased email / E.164 phone
  is_role_address boolean not null default false,  -- info@, sales@ …
  status text not null default 'unverified' check (status in ('unverified','valid','bounced','invalid')),
  source text not null, source_ref text, created_at timestamptz not null default now(),
  check (person_id is not null or organization_id is not null),
  unique (venture_id, kind, value_norm)
);

create table os.pipelines (id uuid primary key default gen_random_uuid(), venture_id uuid not null, name text not null, is_default boolean not null default false);
create table os.pipeline_stages (id uuid primary key default gen_random_uuid(), pipeline_id uuid not null references os.pipelines on delete cascade,
  name text not null, position int not null, kind text not null check (kind in ('open','won','lost')),
  probability_pct int check (probability_pct between 0 and 100), sla_hours int);   -- sla drives "stuck deal" alerts

create table os.deals (
  id uuid primary key default gen_random_uuid(), venture_id uuid not null,
  organization_id uuid references os.organizations, person_id uuid references os.people,
  pipeline_id uuid not null references os.pipelines, stage_id uuid not null references os.pipeline_stages,
  title text not null, value_pence bigint, expected_close date,
  status text not null default 'open' check (status in ('open','won','lost')),
  lost_reason text, lost_reason_code text,          -- coded for analysis: price, timing, no_response, competitor, not_fit …
  owner_user_id uuid references os.users,
  source text not null, source_ref text, campaign_id uuid, first_touch_id uuid, last_touch_id uuid,
  opened_at timestamptz not null default now(), closed_at timestamptz,
  custom jsonb not null default '{}', updated_at timestamptz not null default now()
);
create table os.deal_stage_history (deal_id uuid references os.deals on delete cascade, from_stage uuid, to_stage uuid not null,
  changed_at timestamptz not null default now(), changed_by text not null);

create table os.activities (               -- the single timeline; append-only
  id uuid primary key default gen_random_uuid(), venture_id uuid not null,
  occurred_at timestamptz not null,
  type text not null,                      -- note, email_out, email_in, sms_out, sms_in, call, meeting, task_completed,
                                           -- stage_changed, form_submitted, page_viewed, consent_changed, ai_summary,
                                           -- sequence_enrolled, sequence_cancelled, prospect_approved, revenue_received …
  person_id uuid, organization_id uuid, deal_id uuid,
  actor_type text not null, actor_id text,
  summary text not null, body text, data jsonb not null default '{}',
  ref_table text, ref_id uuid             -- the message, task, appointment … this entry refers to
);
create index on os.activities (venture_id, person_id, occurred_at desc);
create index on os.activities (venture_id, organization_id, occurred_at desc);
create index on os.activities (venture_id, deal_id, occurred_at desc);

create table os.tasks (id uuid primary key default gen_random_uuid(), venture_id uuid not null,
  title text not null, notes text, due_at timestamptz, priority int not null default 2,
  status text not null default 'open' check (status in ('open','done','cancelled')),
  assigned_to uuid references os.users, person_id uuid, organization_id uuid, deal_id uuid,
  origin text not null,                    -- manual, sequence, ai_suggestion, sla_breach
  completed_at timestamptz, created_at timestamptz not null default now());

create table os.appointments (id uuid primary key default gen_random_uuid(), venture_id uuid not null,
  person_id uuid, organization_id uuid, deal_id uuid, starts_at timestamptz not null, ends_at timestamptz not null,
  location text, status text not null default 'booked' check (status in ('booked','attended','no_show','cancelled','rescheduled')),
  booked_via text, created_at timestamptz not null default now());

create table os.custom_field_defs (id uuid primary key default gen_random_uuid(), venture_id uuid not null,
  entity text not null check (entity in ('organization','person','deal')), key text not null, label text not null,
  type text not null check (type in ('text','number','date','bool','select','multiselect','url')), options jsonb,
  unique (venture_id, entity, key));
```

## 4. Consent and compliance

```sql
create table os.consents (                 -- full history; the current state is the latest row per (contact_point, channel, purpose)
  id uuid primary key default gen_random_uuid(), venture_id uuid not null,
  contact_point_id uuid not null references os.contact_points on delete cascade,
  channel text not null check (channel in ('email','sms','phone')),
  purpose text not null check (purpose in ('marketing','service','research')),
  basis text not null check (basis in ('consent','soft_opt_in','corporate_legitimate_interest','contract','none')),
  state text not null check (state in ('granted','withdrawn','not_permitted')),
  evidence jsonb not null,                 -- form id, wording shown, url, ip prefix, message id …
  recorded_at timestamptz not null default now(), recorded_by text not null);

create table os.suppressions (             -- global across ventures; checked before every send
  value_hash bytea primary key,            -- sha256 of normalised email/phone, so it survives erasure of the person
  kind text not null, reason text not null check (reason in ('unsubscribe','bounce','complaint','erasure','manual')),
  created_at timestamptz not null default now());

create table os.lia_assessments (id uuid primary key default gen_random_uuid(), venture_id uuid not null,
  scope text not null, purpose text not null, necessity text not null, balancing text not null, safeguards text not null,
  outcome text not null, approved_by uuid references os.users, approved_at timestamptz, review_due date);

create table os.erasure_log (id uuid primary key default gen_random_uuid(), requested_at timestamptz not null,
  completed_at timestamptz, request_kind text not null, subject_hash bytea not null, notes text);
```

## 5. Duplicate detection

Matching runs on create, on import and nightly. Keys are tried in order of strength:

| Rule | Score |
|---|---|
| Same `company_number` | 100 (auto-merge candidate) |
| Same normalised email (`contact_points.value_norm`) | 95 |
| Same normalised `domain` (ignoring free-mail domains such as gmail.com) | 90 |
| Same E.164 phone | 85 |
| Same postcode **and** name trigram similarity ≥ 0.6 | 70 |
| Name trigram similarity ≥ 0.8 within the same town | 50 |

A score of 90 or more is blocked at insert (the service returns the existing record). From 50 to 89 a row lands in
`os.duplicate_candidates` for a human to merge or dismiss. A merge rewrites foreign keys in one transaction and
records an activity on the surviving record. Nothing is auto-merged without a key match at 95 or above.

## 6. Communications and automation

```sql
create table os.mailboxes (id uuid primary key default gen_random_uuid(), venture_id uuid not null, address citext not null,
  display_name text not null, smtp jsonb not null, imap jsonb not null, secret_id uuid references os.secrets,
  daily_cap int not null default 150, warmup_started date, status text not null default 'active');

create table os.messages (
  id uuid primary key default gen_random_uuid(), venture_id uuid not null,
  direction text not null check (direction in ('out','in')),
  channel text not null check (channel in ('email','sms')),
  person_id uuid, organization_id uuid, deal_id uuid, contact_point_id uuid,
  mailbox_id uuid, thread_key text, rfc_message_id text unique, in_reply_to text,
  subject text, body_text text not null, body_html text,
  status text not null check (status in ('draft','awaiting_approval','approved','scheduled','sending','sent',
                                         'failed','bounced','received','auto_reply')),
  origin text not null,                    -- manual, sequence, ai_draft, system
  enrollment_id uuid, step_id uuid, ai_call_id uuid, approved_by uuid, approved_at timestamptz,
  send_after timestamptz, sent_at timestamptz, idempotency_key text unique,
  error text, attempts int not null default 0, created_at timestamptz not null default now());

create table os.sequences (id uuid primary key default gen_random_uuid(), venture_id uuid not null, name text not null,
  version int not null, status text not null check (status in ('draft','active','retired')),
  definition jsonb not null,               -- validated step graph; see 05-events-and-workflows.md
  stop_on jsonb not null,                  -- reply, deal_won, deal_lost, appointment_booked, unsubscribe …
  requires_approval boolean not null default true, unique (venture_id, name, version));

create table os.enrollments (id uuid primary key default gen_random_uuid(), venture_id uuid not null,
  sequence_id uuid not null references os.sequences, person_id uuid not null, deal_id uuid,
  status text not null check (status in ('active','paused','completed','cancelled','failed')),
  current_step text, next_run_at timestamptz, cancel_reason text, enrolled_by text not null,
  enrolled_at timestamptz not null default now(), ended_at timestamptz);
create unique index one_active_enrollment on os.enrollments (sequence_id, person_id) where status in ('active','paused');
```

## 7. Platform plumbing

```sql
create table os.outbox (id bigserial primary key, venture_id uuid, type text not null, subject_id uuid,
  payload jsonb not null, occurred_at timestamptz not null default now(), dispatched_at timestamptz);
create index on os.outbox (id) where dispatched_at is null;

create table os.jobs (id uuid primary key default gen_random_uuid(), queue text not null, payload jsonb not null,
  idempotency_key text unique, run_at timestamptz not null default now(), priority int not null default 5,
  status text not null default 'queued' check (status in ('queued','running','done','failed','dead')),
  attempts int not null default 0, max_attempts int not null default 5, locked_until timestamptz,
  last_error text, created_at timestamptz not null default now(), finished_at timestamptz);
create index on os.jobs (queue, run_at) where status = 'queued';
```

## 8. Prospecting, campaigns, attribution, AI, revenue (summary)

Full DDL lands with each phase; the shape is:

- **Prospecting:** `discovery_runs` (source, parameters, counts), `source_records` (raw payload, source, licence,
  fetched_at), `prospect_candidates` (normalised business, match to `organizations`), `website_audits` (url,
  robots_allowed, fetched_at, checks jsonb, score, evidence), `prospect_scores` (model_version, total, factors jsonb,
  explanation), `prospect_reviews` (decision, reason, reviewer).
- **Campaigns:** `campaigns`, `campaign_assets` (versioned content with an approval state), `offers`, `landing_pages`
  (url, the offer and the promises they make), `ctas` (id used by the beacon), `experiments` and `variants`,
  `message_templates`, `campaign_costs` (manual spend entries in pence, with a date).
- **Attribution:** `visitors` (random id, first_seen, consent state), `sessions`, `touchpoints` (visitor, session,
  url, referrer, utm_*, cta_id, occurred_at, `observed boolean`), `identity_links` (visitor → person, with how and
  when). Attribution results are **views**, not stored: first-touch, last-touch and position-based, each labelled
  *observed* or *inferred*.
- **AI:** `ai_providers`, `ai_models` (price per million input and output tokens in pence, editable), `ai_prompts`
  (purpose, version, template, output schema), `ai_calls` (purpose, provider, model, prompt version, tokens, cost,
  latency, status, fallback_from, input hash, output, linked entity), `ai_budgets` (scope, period, limit, warn),
  `ai_reservations`.
- **Revenue:** `revenue_entries` (deal, amount_pence, received_at, kind: deposit, balance, subscription, manual,
  `source_ref` = website row id), unique on (`source`, `source_ref`) so imports cannot double-count.
