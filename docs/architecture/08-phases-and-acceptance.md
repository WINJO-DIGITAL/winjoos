# 08 — Implementation phases, acceptance criteria and tests

Steps 13–14 of the brief. Each phase follows **build → test → review → fix → retest → document → confirm with you**
before the next one starts. Nothing is marked done while it depends on a missing credential: such features report
"not connected" (the website's rule).

## Test strategy (all phases)

| Layer | Tool | What it covers |
|---|---|---|
| Unit | Vitest | Every `domain/` function: dedupe scoring, PECR classification, sending guards, budget gate, step-graph validation, attribution maths, scoring. |
| Integration | Vitest against a real throwaway **PostgreSQL 16** (a local server started by the tests, or the CI service container) | Migrations apply from empty; constraints and unique indexes; SKIP LOCKED claiming under concurrency; outbox → job → handler; erasure across tables; RLS barriers. |
| Contract | Recorded fakes | AI adapters (Anthropic, OpenAI-compatible), SMTP/IMAP (Mailpit), Companies House and FSA (recorded fixtures), SMSGate. |
| End to end | Playwright | Sign-in with TOTP, create a lead, move a deal, approve a draft, see the timeline; mobile viewport. |
| Scenario | Scripted "day in the life" with a fake clock | E.g. an enquiry arrives → acknowledgement → day-2 draft approved → the prospect replies on day 3 → the day-5 step **does not send** → a won deal stops everything. |
| Reconciliation | SQL fixtures | Dashboard numbers recomputed independently from raw rows (counts, conversion rates, revenue by source) must match exactly; inferred attribution must sum to observed revenue. |
| Security | Unit plus E2E | Permission matrix exhaustive test; SSRF block list; CSRF; session expiry; secrets never in API responses or logs (grep in tests). |
| Recovery | Scripted drill | Restore the latest backup into an empty database, run checks, compare row counts and checksums. |

CI: lint, typecheck, unit, integration, E2E (headless), `docker compose build`, and a migration dry-run against a
copy of the production schema. **A phase is not done until CI is green and its acceptance list below is ticked with
evidence.**

## Phase 0: Foundations

Repository scaffold (Next.js, TypeScript strict, ESLint with module-boundary rules), the SQL migration runner, the
`os` schema, ventures, users, memberships, sessions, TOTP, roles, the audit log, the secrets store, the job queue,
outbox, scheduler and worker tick (Vercel Cron and Node loop), the health endpoint, structured logging, Dockerfile and
`docker-compose.yml` (app, worker, Postgres; Mailpit joins in Phase 2 with email), CI.

**Accept when:** migrations apply from empty on Postgres 16; sign-in requires TOTP; the role matrix test
passes; 1,000 jobs across 4 concurrent workers each run exactly once; a job killed mid-run is retried after its lock
expires; a failing job goes dead after `max_attempts` and alerts; the audit log rejects UPDATE and DELETE; secrets
round-trip encrypted and never appear in logs; `docker compose up` gives a working system.

## Phase 1: CRM core and website ingest

Organisations, people, contact points, deals, pipelines and stages (with history), the activity timeline, notes,
tasks, appointments, custom fields, search, duplicate detection and merge, CSV import (preview, mapping, dedupe report,
rollback) and export, an owner and assignment model, and the read-only views onto the website's enquiries and revenue,
with idempotent ingest.

**Accept when:** every website enquiry in a fixture set appears exactly once, with person, organisation, deal and
activity, after running ingest twice; the duplicate rules hit their expected scores on a 200-row labelled fixture (no
false auto-merges); a merge keeps every activity; importing a CSV of 5,000 rows completes, reports duplicates and can
be rolled back; search returns a record by partial name, domain, postcode or phone in under 300 ms at 50k records;
revenue rows from the website link to deals with no double counting.

## Phase 2: Consent and communications

Consent records, the suppression list, PECR classification (with Companies House legal form lookup), LIA records,
mailboxes (IONOS SMTP and IMAP adapter), messages and threads, the manual send and reply flow in the timeline, the
approval queue, bounce and auto-reply parsing, every sending guard, and unsubscribe links and handling.

**Accept when:** each sending guard has a passing test that blocks a send; an individual or unknown subscriber cannot
receive marketing email under any combination of flags; a reply in Mailpit is matched to its thread within one poll;
a bounce suppresses the address in every venture; unsubscribing takes effect before the next scheduled send; the
mailbox cap and 450 handling are exercised; a message is never sent twice through crash and retry (idempotency test).

## Phase 3: Follow-up engine and human touch

Sequence definitions (versioned, validated), enrolment, scheduling with business hours, every step type, cancellation
on reply, won, lost, booking and unsubscribe, the built-in journeys (off by default), the daily priorities list
(speed-to-lead, stuck deals by stage SLA, replies awaiting an answer, tasks due), a missed-call log button, and
over-automation limits.

**Accept when:** the scenario suite passes on a fake clock (including the "reply 1 second before send" race); no
enrolment ever sends after cancellation; frequency caps hold across overlapping sequences; editing a live sequence does
not change running enrolments; the daily list ranks a fixture day as a reviewer expects (checked by you).

## Phase 4: AI layer

Providers (Anthropic; OpenAI-compatible for OpenAI and xAI), model and price settings, prompt registry, structured
output with repair, retries, fallback, budget reservation, the call log, the AI spend page, the grounded-generation
claims check, and the initial purposes (triage, summaries, drafts, reply classification).

**Accept when:** the same purpose succeeds through each adapter against recorded fakes; a forced provider failure falls
back and logs `fallback_from`; 50 concurrent calls never exceed a budget (reservation test); exhausted budgets trigger
the documented fallback; drafts with invented numbers or uncited claims are rejected; recorded costs equal tokens ×
configured prices, rounded up, on fixtures.

## Phase 5: Attribution and first-party analytics

The beacon endpoint, visitor and session model, consent handling, UTM, referrer and CTA capture; **a change to the
`wnjo` website** to load the script and send attribution with enquiries (a separate PR in that repository, with your
approval); identity stitching on enquiry; observed versus inferred attribution views; the dashboards (lead generation,
pipeline, response times, follow-up effectiveness, conversion, channels, revenue by source, AI spend, automation
health, bottlenecks, lost-lead analysis).

**Accept when:** every dashboard number reconciles with the independent SQL recomputation on fixtures; inferred
attribution is visibly labelled and sums to observed revenue; no visitor id is stored without consent; the beacon
handles 50 requests a second without errors.

## Phase 6: Prospecting

Discovery runs for Companies House (by SIC code and area), FSA (by business type and local authority) and
OpenStreetMap extracts (by tag and area); a manual "add by URL"; normalisation and dedupe against the CRM; the
polite crawler; website audits (HTTPS, mobile viewport, title and meta, structured data, contact routes, page weight,
broken links, stale copyright, Lighthouse optional); rule-based scoring with AI explanation; AI summaries with
citations; the review queue (approve, reject with reason, snooze).

**Accept when:** robots.txt disallow is honoured (test server); the per-host rate is never exceeded; private-IP targets
are refused; a re-run creates no duplicates; every score is reproducible from stored factors; approving a prospect does
not make it contactable unless every consent condition holds; the source and licence are recorded for every field.

## Phase 7: Campaigns, content and conversion intelligence

Campaigns and calendar, content assets with approval, offers, landing pages and CTAs registry, experiments (A/B with
fixed assignment), reusable templates, campaign costs, the AI content drafting with claims check, and the consistency
checker (ad, landing page, offer, sequence and sales-call notes).

**Accept when:** content cannot be marked published without approval; experiment assignment is stable per visitor and
results show confidence intervals rather than bare winners; the consistency checker flags seeded mismatches in a
fixture campaign; cost per lead and per acquisition reconcile with entered costs and observed conversions.

## Phase 8: Channel integrations

CSV importers for GBP and Meta insights (first); GBP API and Meta Graph API importers once access is granted; Search
Console; the optional SMSGate adapter (only after you confirm SIM terms); a missed-call companion app only if you
choose it.

**Accept when:** imports are idempotent; metrics show their source and date range; a missing integration shows "not
connected" rather than zero.

## Phase 9: Hardening

Backup automation and a restore drill, retention jobs, the DSAR export and erasure tooling, performance at 10× expected
volume, an accessibility pass, the incident runbook, and operator documentation.

**Accept when:** a restore from backup passes the checks; erasure leaves no personal data (scan test); the retention job
counts match fixtures; p95 page loads are under 1 s at 50k organisations and 500k activities.

## Order and size

Phases 0–3 deliver a working CRM with automated, consent-safe follow-up for website enquiries, the highest-value part,
since enquiries already arrive and are currently handled by hand. AI (4) and attribution (5) follow. Prospecting (6) is
deliberately after the legal controls it depends on.
