# 02 — External dependency register

Steps 4–6 of the brief: establish the permanent-free policy, verify candidate integrations, and record limitations.
**Every external service WINJO OS touches must appear here with a verdict before any code uses it.** A new row needs
your approval if its verdict is anything other than *Permitted*.

Verdicts:

- **Permitted:** open source we run ourselves, or a genuinely free public service whose loss would not break WINJO OS.
- **AI exception:** a paid AI API (§2.B). Metered and budgeted.
- **Existing paid, needs approval:** something you already pay for. No new cost, but still a paid dependency.
- **Prohibited:** paid, freemium-to-paid, or on the §2.C list.
- **Unavailable:** no lawful free route exists. An owned or manual alternative is given.

Research date: 6 December 2026. "Verified" means checked against the provider's own documentation that day; anything
else is marked.

## 1. Software we run ourselves (all Permitted)

| Component | Licence | Use |
|---|---|---|
| PostgreSQL 16+ | PostgreSQL | Single source of truth, job queue, full-text search, event outbox. |
| Node.js 22 LTS, TypeScript | MIT / Apache-2.0 | Runtime and language (same as the website). |
| Next.js, React | MIT | UI and HTTP API (same as the website, so one skill set). |
| `postgres` (porsager) driver, plain SQL migrations | Unlicense | Database access. No ORM lock-in; SQL stays readable and portable. |
| Zod | MIT | Validation of input, AI structured output and imported files. |
| `@node-rs/argon2`, `otpauth` | MIT | Password hashing and TOTP two-factor authentication. |
| `nodemailer`, `imapflow`, `mailparser` | MIT / MIT / MIT | SMTP send, IMAP reply and bounce reading, MIME parsing. |
| `robots-parser`, `cheerio`, `undici` | MIT | Polite crawling: robots.txt, HTML parsing, HTTP. |
| Lighthouse (optional) | Apache-2.0 | Local website audits without any API. |
| osmium-tool | GPL-3.0 (run as a separate CLI tool, not linked) | Extracting businesses from OpenStreetMap extracts. |
| Vitest, Playwright | MIT / Apache-2.0 | Tests (same as the website). |
| `qrcode` | MIT | Draws the authenticator QR code on our own server (no third-party QR service). |
| `tsx` | MIT | Runs the TypeScript scripts (migrations, owner creation, worker loop). |
| ESLint, `eslint-config-next` | MIT | Linting, including the module-boundary rule. |
| Docker, Docker Compose, `postgres:16` image | Apache-2.0 / PostgreSQL | The exit route: the whole system on any machine. |
| Mailpit | MIT | Local SMTP/IMAP sink for tests; never in production. Added with email in Phase 2. |
| SMSGate server and Android app (`capcom6/android-sms-gateway`) | Apache-2.0 (per project listings; confirm the LICENSE file before adopting) | Optional SMS through your own Android phone. See §4. |

## 2. Free public data sources (lead discovery)

| Source | Verdict | Verified facts | Limits and risks |
|---|---|---|---|
| **Companies House Public Data API** | Permitted | Free API key. Rate limit **600 requests per 5 minutes per key**; HTTP 429 when exceeded (verified, developer guidelines). | Covers companies, LLPs and so on, **not sole traders**. Used for company status, SIC codes, registered address and officers' names, and to tell **corporate subscribers** (Ltd, LLP, PLC) from individuals for PECR (§7 of `07-security-and-compliance.md`). Officers' names are personal data: store only what is needed. Confirm the API terms before going live. |
| **Food Standards Agency hygiene rating API (v2)** | Permitted | Free, no registration, Open Government Licence, updated daily (verified, FSA pages). | Food businesses only (cafés, restaurants, takeaways, caterers). Gives name, address, postcode, business type and rating. No email or website. |
| **OpenStreetMap data** | Permitted, via downloaded extracts | ODbL allows commercial use with attribution ("© OpenStreetMap contributors") and share-alike on the derived *database* (verified, OSMF licence FAQ). | **Do not lean on the public Overpass servers:** their operators restrict heavy or commercial use. Instead, download the free Great Britain extract (Geofabrik) about monthly and process it locally with osmium. Coverage of `website`, `phone` and `opening_hours` tags varies by area. Share-alike may apply if we ever *publish* a derived database; internal use is fine. Confirm with the ODbL text. |
| **Businesses' own public websites** | Permitted, with conditions | n/a | Our own crawler, honouring `robots.txt`, under 1 request per 2 seconds per host, identifying user agent, homepage plus at most ~5 pages, no logins, no forms, no CAPTCHAs, nothing behind access controls. |
| **Google Custom Search JSON API** | **Unavailable** | **Closed to new customers and discontinued on 1 January 2027** (verified, Google's overview page). | No free general web-search API exists any more (Bing's API was also retired). **Scraping search result pages breaks the search engines' terms, so we will not do it.** Search-engine discovery is replaced by the structured sources above plus manual "add a prospect by URL". |
| **Google Places API** | Prohibited | Paid per request after credits. | Not used. |
| **Google Business Profile (other businesses' profiles)** | Unavailable | The GBP API only covers profiles you own or manage. | Other businesses' GBP data cannot be pulled lawfully and for free. A human may *look* at a profile and record notes. |
| Paid lead databases or enrichment (Apollo, Clearbit, Hunter, …) | Prohibited | n/a | Not used. |

## 3. Free platform APIs (WINJO's own marketing data)

| Integration | Verdict | Verified facts | Limits and fallback |
|---|---|---|---|
| **Google Business Profile API** (WINJO's own profile: performance, reviews) | Permitted, if access is granted | Free, but needs an approved access request per Google Cloud project; Google's FAQ says requests are reviewed within 14 days (verified). Developer reports from 2026 describe longer waits and 0-quota projects (unofficial). | **Fallback (built first):** monthly CSV export from the GBP dashboard, imported by hand. The API importer is added only once access is granted. |
| **Meta Graph API** (WINJO's own Facebook Page and Instagram insights) | Permitted, with conditions | Page insights need the ANALYZE task on the Page; `instagram_manage_insights` permission; apps used only for assets you own have lighter App Review needs (verified, Meta docs; table detail not fully confirmed). Cost is not stated; API calls are not billed. | Business Verification may be needed. **Fallback (built first):** CSV export from Meta Business Suite. |
| **Google Search Console API** | Permitted | Free for verified properties (the domain already carries a `google-site-verification` record). Not re-verified today. | Fallback: CSV export. |
| **Google PageSpeed Insights API** | Optional | Free with an API key (not re-verified today). | Not required: local Lighthouse does the same job. |
| Google Analytics, Plausible Cloud, Mixpanel, … | Prohibited or unnecessary | n/a | Replaced by **first-party analytics** that WINJO OS owns (`03-system-architecture.md` §4.7). |
| Cloudflare Turnstile (website form anti-spam) | Permitted (already optional on the website) | Free. | Losing it is harmless: the website falls back to its honeypot and timer. |

## 4. Messaging: the honest position

The brief says not to assume email or SMS can be free forever. They cannot be, and this is why.

### Email

| Route | Verdict | Facts | Assessment |
|---|---|---|---|
| **Your existing IONOS mailbox over SMTP (send) and IMAP (replies, bounces)** | Existing paid, needs approval. **Recommended.** | The domain already has IONOS MX, DKIM, SPF and DMARC. IONOS documents a sending ramp of 50 messages an hour in the first week, then 100 and 400, rising to **500 an hour after 30 days**, about 3,000 external recipients a day, and 100 recipients per message. Over the limit, the server answers `450 Mail send limit exceeded` (verified, IONOS help pages). | This is the best fit for the brief. Messages come from a real person's mailbox, so they *are* the human touch. Replies land in that mailbox and WINJO OS reads them over IMAP to stop sequences. Deliverability rides on IONOS's reputation and the domain's existing authentication. The volume is far above what one-to-one B2B outreach should ever need. WINJO OS enforces a stricter cap of its own (default 150 a day, warm-up ramp). Not suited to bulk newsletters, which the dependency policy and PECR make unwise anyway. |
| **Self-hosted mail server (Postfix and friends) on a VPS** | Permitted in principle; **not recommended** | n/a | Most cloud providers block outbound port 25 by default. New IPs have no reputation, so Gmail and Microsoft junk or reject their mail, and rDNS/PTR, DKIM, DMARC, blocklist monitoring and abuse handling are ongoing work. It costs a VPS and carries a real risk of WINJO's domain being blocklisted. |
| **Resend / SendGrid / Mailgun / Postmark / SES** | Prohibited (§2.C) | Freemium or usage-billed platforms. | Not used by WINJO OS. The transport is an adapter, so one could be added later **only with your approval**. |

**Limitation to accept:** WINJO OS cannot promise free email at volume. It will send personal, low-volume business
email well through a mailbox you already have.

### SMS

| Route | Verdict | Assessment |
|---|---|---|
| **SMSGate on your own Android phone and SIM** (open source; the self-hosted server mode keeps everything ours) | Permitted software; the SIM is your existing phone contract | Owned and cheap, but: (1) **many UK consumer SIM contracts forbid automated or commercial bulk messaging**, so check yours or use a business SIM; (2) only as reliable as the phone (battery, signal, OS killing background apps); (3) delivery reports are limited to what Android reports. Suitable for appointment reminders and replies to people who asked to be texted. **Not for cold SMS:** PECR treats SMS like email, and B2B cold SMS to sole traders needs consent. |
| Twilio, Vonage, MessageBird, … | Prohibited (§2.C) | Usage-billed. |

### Missed-call follow-up

There is no free telephony API. Options, in order of preference: (1) the follow-up engine treats a **manually logged
missed call** (one tap in the WINJO OS mobile view) as a trigger; (2) later, a small Android companion app (our own
code) reads the call log on a business phone and posts missed calls to WINJO OS. **Automatic missed-call capture is out
of scope until you decide on (2).**

### Phone outreach

Cold calls to sole traders and partnerships must be screened against the TPS, and to companies against the CTPS. **TPS
and CTPS file access is a paid licence** (not re-verified today), so WINJO OS will not support automated cold-call
lists. Calls to people who enquired, or who gave consent, are fine.

## 5. Hosting and runtime

| Option | Verdict | Notes |
|---|---|---|
| Vercel Pro (already paid) | **Approved by you, 6 December 2026** | WINJO OS runs as its own Vercel project. Vercel Cron calls `/api/worker/tick` every minute (about 43,000 calls a month, short ones); check the project's Usage page after the first week. |
| Website Supabase Postgres, **free plan** | **Approved by you, 6 December 2026** (schema `os` in project `oqwkvrhkgmuhrrxfsahx`) | WINJO OS uses it only as **plain Postgres** (no Supabase Auth, Storage, Edge Functions or Data API), so it can move to any Postgres with `pg_dump`. Free-plan limits it shares with the website: a **500 MB database**, and **no backups you can restore from the dashboard** (as researched for this proposal, not re-checked today), so our own `pg_dump` backups (Phase 0 follow-up, needs a destination from you) are the only safety net. Free projects pause after a week of low activity; WINJO OS's per-minute worker keeps the database active, so it will not pause while WINJO OS runs. |
| Supabase "WINJO Back" free org | Not suitable | Two-project limit reached; free projects pause. |
| Small VPS (Hetzner, OVH, …) running Docker Compose | Paid, needs approval | The cleanest ownership option, at about £4–£8 a month (not re-verified today). |
| Oracle Cloud Always Free | Permitted in price; **not recommended for production** | Real risk of idle-instance reclaim and account termination. |
| Your own machine with Cloudflare Tunnel (free) | Permitted | £0, but uptime depends on home power and broadband. Reasonable for a backup worker, not the primary system. |
| GitHub Actions (CI) | Permitted, optional | Free minutes on private repositories are limited each month. With no payment method on the account, GitHub stops jobs at the limit rather than billing. Losing CI breaks nothing: every check also runs locally (`npm test`, `npm run e2e`). |

## 6. AI APIs (the §2.B exception)

| Provider | Verdict | Notes |
|---|---|---|
| Anthropic Claude API | AI exception | Primary. The website already has the SDK and an adapter. |
| OpenAI API | AI exception | Secondary or fallback. |
| xAI Grok API | AI exception | Optional fallback (OpenAI-compatible protocol, so one adapter covers it). |

Prices are **never hard-coded**: each model's price per million tokens is a setting, so cost tracking stays right
when prices change. Every call passes the budget gate (`06-ai-orchestration.md`).
