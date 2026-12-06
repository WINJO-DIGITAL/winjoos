# 01 — Discovery: what exists today

Investigated 6 December 2026. Steps 1–3 of the brief's implementation approach: inspect the codebase, find what can
be reused, and establish the real infrastructure and deployment constraints.

## 1. Repositories

| Repository | What it is | Relevance to WINJO OS |
|---|---|---|
| `winjo-digital/winjoos` | This repository. Empty apart from `CLAUDE.md`. | Home of WINJO OS. |
| `winjo-digital/wnjo` | The WINJO Digital website (`winjodigital.co.uk`). Next.js 16, React 19, TypeScript, Vitest, Playwright. | **The main existing system.** It already captures enquiries, holds customers, quotes, projects, payments and an AI engine. WINJO OS must integrate with it, not duplicate it. |
| Client sites (`raengfitness`, `duratek`, `fystay`, `evexec*`, `trueflooringshop`, …) | Client and venture builds. | Each is a potential *venture* or a source of client-site enquiries (`site_enquiries`). Not inspected in depth. |

## 2. The website (`wnjo`) in detail

Read from `docs/ARCHITECTURE.md`, `docs/DATABASE_SCHEMA.md`, `docs/ENVIRONMENT_VARIABLES.md`, `src/lib`, and
`supabase/migrations` (74 migrations).

**Stack.** Next.js App Router on Vercel, Supabase (Postgres, Auth, Storage) with row-level security on every table,
Resend for email, Stripe for payments, Vercel Cron (`/api/cron/briefing` 07:30, `/api/cron/events` 07:45).

**Data already held in its database** (project `oqwkvrhkgmuhrrxfsahx`; confirmed by listing the tables the database
exposes):

- Tenancy: `tenants`, `tenant_members`, `tenant_settings`, … The agency is tenant `wnjo`. **This is the same concept as a
  WINJO OS "venture".**
- People and organisations: `profiles`, `organizations`, `organization_members`, `addresses`, `audit_logs`.
- Enquiries: `enquiries` (contact and brief forms on winjodigital.co.uk) and `site_enquiries` (booking requests from
  client template sites).
- Commercial: `quotes`, `quote_versions`, `deposits`, `orders`, `website_subscriptions`,
  `website_subscription_payments` (integer pence, Stripe-backed).
- Delivery: `projects`, `conversations`, `messages`, `approval_requests`, `notifications`.
- AI: `ai_agents`, `ai_tasks`, `ai_runs`, `ai_tool_calls`, `ai_budget_settings`, `ai_events`, `ai_approvals`,
  `ai_reports`. All agents are seeded off, with a global budget of £0.
- `rate_limit_hits`, a shared rate limiter.

**Reusable design, already proven in that codebase:**

| Piece | Where | Reuse in WINJO OS |
|---|---|---|
| Provider-neutral AI interface (`AiProvider`, `ProviderError` kinds) | `src/lib/ai/provider.ts` | Adopt the same interface and extend it with OpenAI and xAI adapters and structured output. |
| Pure budget gate (strictest limit wins, warn thresholds, pence) | `src/lib/ai/budget.ts` | Adopt and add reservation (pre-call hold, post-call settle). |
| Event → task routing with dedupe keys | `src/lib/ai/events.ts`, `event-worker.ts`, `task-queue.ts` | Same pattern for the WINJO OS outbox and job queue. |
| Notification outbox with bounded retries (`MAX_EMAIL_ATTEMPTS = 5`) | `src/lib/notify/outbox.ts` | Same pattern for outbound messages. |
| Multi-tenancy by `tenant_id` | migrations `step1a`–`step1e` | WINJO OS ventures map 1:1 to tenants. |
| House rules: integer pence, immutable snapshots, server-only secrets, "no feature assumes a credential exists" | `docs/ARCHITECTURE.md` | Carried over as WINJO OS engineering rules. |

**Gaps that matter for WINJO OS:**

- The website does **not** capture UTM parameters, referrer, landing page or CTA on enquiries (no matches for `utm_`
  in the form code). Without that, lead-to-revenue attribution has no source data. Fixing it is a small change in the
  `wnjo` repository (Phase 5).
- Enquiries are stored and emailed, then handled by hand. There is no pipeline, follow-up scheduling, sequence,
  or lost-lead record.
- No first-party analytics.

## 3. Infrastructure actually in place

| Service | Observed state | Cost status |
|---|---|---|
| **Vercel** | Team `winjodigital` on the **Pro** plan (active Stripe subscription). 13 projects, including `winjodigital` (the website, from `wnjo`). | **Already paid.** Using it for WINJO OS adds no new subscription but is still a paid hosting dependency, so it needs your explicit approval under §2.C. |
| **Supabase — website DB** | Project `oqwkvrhkgmuhrrxfsahx`, under a Supabase account this session cannot inspect, so its plan is **unknown**. | Unknown; needs your confirmation. |
| **Supabase — "WINJO Back" org** | **Free** plan. Two active projects (`true-fit-flooring-demo`, `franchisebooks`) and one paused (`franchisebooksbackup`). | Free, but the free plan allows **only two active projects**, and that limit is already reached. Free projects pause after 7 days of low activity. **Not suitable for WINJO OS.** |
| **IONOS** | DNS for `winjodigital.co.uk`, `wnjoweb.co.uk`, `evexec.co.uk`, `raengfitness.co.uk`, `rufusandkiki.co.uk`. `winjodigital.co.uk` has IONOS MX, IONOS DKIM (`s1`/`s2-ionos`), SPF `include:_spf-eu.ionos.com` and IONOS DMARC. | Paid domain and mail package (exact plan not visible). **An IONOS mailbox already exists and is authenticated for the domain.** This matters for email (see `02-dependency-register.md`). |
| **Resend** | Used by the website for enquiry and notification email. DNS for `winjodigital.co.uk` carries Resend/SES records. The Resend account reachable here lists only `evexec.co.uk`. | Freemium email platform. **Prohibited for WINJO OS by §2.C** unless you approve it. The website's own use is outside this brief. |
| **Stripe** | Live payments on the website. | Per-transaction fees on the website's payments; WINJO OS only *reads* the resulting revenue. |

## 4. Constraints that follow

1. **No free, reliable, always-on host is already available.** Vercel Hobby forbids commercial use under Vercel's
   fair-use terms (recheck before relying on this), the free Supabase org is full and pauses idle projects, and
   "always free" VMs (for example Oracle Cloud) carry real reclaim risk. WINJO OS needs at least one of:
   (a) your approval to use the already-paid Vercel Pro plus an existing Postgres, (b) approval for a small VPS, or
   (c) self-hosting on your own hardware. See `03-system-architecture.md` §6.
2. **The lead-to-revenue data already lives in the website database.** Putting WINJO OS beside it, in a separate schema
   of the same Postgres, is the simplest way to get true attribution from enquiry to payment without building a sync.
3. **Long-running work** (crawling, scheduled follow-ups, IMAP polling) must work under serverless time limits as well
   as on a plain server. The design uses short, resumable job ticks (see `05-events-and-workflows.md`).
