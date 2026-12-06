# WINJO OS: architecture proposal

**Status: proposed, awaiting your review (6 December 2026). No application code has been written.** The brief (§15)
asks for the architecture to be proposed and approved before implementation; these documents cover its steps 1–14.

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

## Decisions needed from you before Phase 0

1. **Hosting:** approve **option A** (your existing Vercel Pro plus the website's Postgres in a separate `os`
   schema, £0 new) or choose B (a small VPS, about £4–£8 a month) or C (your own hardware). See
   [03 §6](03-system-architecture.md).
2. **Website database:** confirm which Supabase plan project `oqwkvrhkgmuhrrxfsahx` is on, and that WINJO OS may add an
   `os` schema and a read-only role there.
3. **Email:** approve using the existing IONOS mailbox (which address, for example `hello@` or a named person's
   mailbox) as WINJO OS's sending and reply mailbox.
4. **Backups:** where the two encrypted backup copies should live (each must be free or approved).
5. **SMS and missed calls:** in scope now, later, or never? SMS needs a SIM whose terms allow it.
6. **Ventures at launch:** WINJO Digital only, or others from day one?
7. **AI budget:** a starting monthly cap (proposed default £20, every purpose off until switched on).
8. **Legal review:** whether you will have a qualified adviser confirm the PECR and LIA position before prospect
   outreach (Phase 6) is switched on.

Once these are answered, implementation starts at Phase 0 and stops for your confirmation at the end of each phase.
