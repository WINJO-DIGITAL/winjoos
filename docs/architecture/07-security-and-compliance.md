# 07 — Security, privacy and compliance

Step 12 of the brief. **This is an engineering design, not legal advice.** The PECR and UK GDPR positions below follow
ICO guidance as read on 6 December 2026. The Data (Use and Access) Act 2025 amended PECR and the ICO says its email
guidance is under review, so a qualified adviser should confirm the outreach rules before prospect outreach is
switched on.

## 1. Security model

| Area | Control |
|---|---|
| Authentication | Email and password (argon2id, memory ≥ 64 MB) plus **mandatory TOTP**; 10 recovery codes (hashed). Lockout with backoff after 5 failures; a new-device sign-in alert by email. |
| Sessions | Random 256-bit tokens, stored hashed; httpOnly, Secure, SameSite=Lax cookies; 12 h idle and 7 d absolute timeout; revocable from the Security page. |
| CSRF | Server actions' origin check plus SameSite; double-submit tokens on any custom POST route. |
| Authorisation | Role per venture, checked in every service function (a `can(user, action, venture)` matrix with unit tests). Postgres row-level security on `os.*` keyed on the session's venture, as a second barrier. |
| Roles | **owner** (everything, including budgets, secrets and erasure), **admin** (everything except ownership transfer), **sales** (CRM, comms, approvals for their deals), **marketing** (campaigns, analytics, content approval), **viewer** (read-only dashboards, contact details masked). |
| Secrets | AI keys, SMTP passwords and API keys are AES-256-GCM encrypted in `os.secrets` with a key from the environment (`WINJO_OS_DATA_KEY`). They are write-only in the UI, rotation is supported, and they are never logged. Environment variables are for bootstrap only. |
| Encryption | TLS everywhere; at-rest encryption from the database host; field encryption for secrets and TOTP seeds; backups encrypted with `age` before they leave the host. |
| Input | Zod on every boundary; CSV imports are parsed in a sandboxed job with size and row limits; HTML email is sanitised; no `dangerouslySetInnerHTML` of untrusted content. |
| Outbound fetches (crawler) | Allow only `http`/`https` on ports 80 and 443. **Block private, link-local and metadata IP ranges after DNS resolution** (SSRF). Size and time limits; no cookies; no JavaScript execution except in the optional Lighthouse sandbox. |
| Rate limiting | Per IP and per user on sign-in, the ingest endpoints and the analytics beacon. |
| Webhooks and ingest | HMAC-signed with a timestamp (replay window 5 min). |
| Audit | `os.audit_log` (append-only) records every create, update and delete on business records, every approval, send, export, sign-in, secret change and erasure. |
| Dependencies | Lockfile; `npm audit` and dependency review in CI; minimal dependencies (the register in `02-dependency-register.md`). |
| Breach readiness | An incident runbook: contain, assess, 72 h ICO notification decision, inform people; logs give who accessed what and when. |

## 2. Lawful basis map

| Processing | Basis | Notes |
|---|---|---|
| Handling enquiries and follow-up with the enquirer | Legitimate interests / steps before a contract | They asked; follow-ups about *their* enquiry are service, not marketing. |
| CRM records of customers | Contract and legitimate interests | |
| Prospect discovery (business data from public sources) | Legitimate interests, **with a documented LIA** (`os.lia_assessments`) | Data minimisation: business-level data, role addresses preferred, no personal social profiles. A privacy notice section on the website covers prospecting. Article 14 transparency: tell prospects at first contact where their details came from. |
| Marketing email or SMS to corporate subscribers | Legitimate interests (UK GDPR) plus **PECR permits** unsolicited email to corporate subscribers | Must identify the sender and give a working opt-out. Named employees at corporates are still personal data, so UK GDPR applies. |
| Marketing email or SMS to sole traders and partnerships (non-Scottish) | **Consent or soft opt-in only** | They are individual subscribers under PECR. WINJO OS blocks it in code (guard 2). |
| First-party analytics | Consent for non-essential cookies (PECR reg. 6); a strictly-necessary minimal mode otherwise | The DUAA added some exemptions for analytics; to be confirmed before relying on them. Until then, consent-first. |
| AI processing | Same basis as the underlying purpose | Providers act as processors; list them in the ROPA and privacy notice. |

**Separating technical capability from permission:** the prospecting module can *find* and *store* a business; only the
`consent` module can make it *contactable*. A prospect becomes contactable for email only when **all** of these hold:
`subscriber_type = 'corporate'` (from Companies House legal form, never guessed), the address is a business address
from the business's own site, an approved LIA covers the campaign, the address is not suppressed, and a human approved
the prospect.

Unknown legal form means **not contactable**. Sole traders (most small trades and shops) can be contacted only by a
channel PECR does not cover, such as a letter or the business's own enquiry channel used as intended, and that is a
human decision.

## 3. Rights and retention

| Data | Default retention | Then |
|---|---|---|
| Prospects never contacted | 12 months from discovery | Deleted (the source record too). |
| Prospects contacted with no reply | 24 months from last contact | Deleted, suppression hash kept. |
| Leads not converted | 3 years from last activity | Deleted or anonymised. |
| Customers | 6 years after the relationship ends (accounting) | Anonymised; revenue totals kept without personal data. |
| Raw analytics events | 13 months | Aggregated, raw rows deleted. |
| AI call inputs and outputs | 90 days | Inputs and outputs dropped; cost and metadata kept. |
| Audit log | 6 years | Personal data inside `diff` minimised at write. |

These defaults are configurable per venture. A nightly `retention` job enforces them and reports counts.

**Data subject requests:** a search across every table by email or phone produces an export (JSON and CSV) for access
requests. Erasure deletes or anonymises across all modules in one transaction, adds the suppression hash (so they are
never re-imported and contacted), and writes `os.erasure_log`. Rectification goes through normal edit with audit. An
objection to marketing becomes a suppression.

## 4. Compliance artefacts produced by the system

- A record of processing activities (generated from module metadata, reviewed by a human).
- LIA records with review dates.
- Consent evidence per contact point (what wording was shown, where, when).
- The suppression list, exportable.
- A per-campaign outreach log: who was contacted, on what basis, which message.
- The breach runbook and access logs.
