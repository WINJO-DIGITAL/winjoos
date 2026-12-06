# WINJO OS: architecture proposal

**Status (6 December 2026): approved with the decisions below. Phase 0 (foundations) is built and awaiting your
sign-off; see [09 Implementation status](09-implementation-status.md).** These documents cover steps 1–14 of the
brief (§15).

| # | Document | Brief steps |
|---|---|---|
| 01 | [Discovery: what exists today](01-discovery.md) | 1–3 |
| 02 | [External dependency register](02-dependency-register.md) | 4–6 |
| 03 | [System architecture and modules](03-system-architecture.md) | 7, 9 |
| 04 | [Data model](04-data-model.md) | 8 |
| 05 | [Events, jobs and the follow-up engine](05-events-and-workflows.md) | 10 |
| 06 | [AI orchestration layer](06-ai-orchestration.md) | 11 |
| 07 | [Security, privacy and compliance](07-security-and-compliance.md) | 12 |
| 08 | [Implementation phases, acceptance criteria and tests](08-phases-and-acceptance.md) | 13–14 |
| 09 | [Implementation status](09-implementation-status.md) | — |

## The proposal in one page

- **One modular monolith:** a Next.js + TypeScript app, one PostgreSQL database and one background worker running
  the same code. Twelve modules with enforced boundaries (`platform`, `crm`, `consent`, `comms`, `automation`, `ai`,
  `prospecting`, `campaigns`, `attribution`, `analytics`, `intelligence`, `integrations`). No microservices, no Redis,
  no paid SaaS: queues, scheduling, search and analytics all run in Postgres.
- **Built beside the website, not on top of it.** The website (`wnjo`) already holds enquiries, customers, quotes,
  payments, tenants and an AI engine with budgets. WINJO OS lives in its own `os` schema, reads the website's rows
  through read-only views, and reuses its proven patterns. Lead-to-revenue attribution joins real enquiries to real
  Stripe-backed payments, with no sync to drift.
- **Ventures** map to the website's tenants, so the same system can later serve EV Exec, True Fit Flooring and
  others.
- **Email through the IONOS mailbox you already have** (SMTP to send, IMAP to see replies and bounces). Messages come
  from a real person's mailbox, and a reply automatically stops every sequence for that person.
- **Consent is enforced in code:** nine checks before every send. Unsolicited marketing email goes only to corporate
  subscribers verified through Companies House, never to sole traders. Discovery never implies permission to contact.
- **AI through one gate:** Claude, OpenAI and xAI behind one interface, with per-purpose model chains, fallback,
  structured output, budget reservations that cannot be overspent, and a fact-citation check so drafts cannot invent
  claims. AI never sends, closes deals or changes consent.
- **Honest limitations:** no free web-search API remains (Google's closes on 1 January 2027), so prospects come from
  Companies House, FSA hygiene data, OpenStreetMap extracts and manual entry. Email is not free at volume. SMS is
  possible only through your own Android phone. Missed calls must be logged by hand unless we build a companion app.

## Your decisions (6 December 2026)

| # | Question | Answer |
|---|---|---|
| 1 | Hosting | **Option A.** A separate Vercel project on your Pro account. |
| 2 | Website database | **Free-plan Supabase, project `oqwkvrhkgmuhrrxfsahx`.** WINJO OS lives in its own `os` schema there. Limits this brings are in [02 §5](02-dependency-register.md). |
| 3 | Email | **The WINJO Digital IONOS mailbox.** The exact address is needed before Phase 2. |
| 4 | Backups | *Open.* Needed before real lead data goes in (Phase 1), because the free plan has no restorable backups. |
| 5 | SMS and missed calls | *Not answered; treated as later.* Missed calls can be logged by hand. |
| 6 | Ventures at launch | *Not answered; WINJO Digital only.* The schema already supports more. |
| 7 | AI budget | **£0 for now.** Every AI purpose ships switched off, and every feature must work without AI. You will set a budget once you have seen what helps. |
| 8 | Legal review | *Not answered.* Needed before prospect outreach (Phase 6) is switched on. |

Each phase stops for your confirmation before the next one starts.
