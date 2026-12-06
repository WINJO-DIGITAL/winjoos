# CLAUDE.md

Project instructions for Claude Code working in `winjo-digital/winjoos`.

**Current status:** the architecture in `docs/architecture/` is approved with the owner's decisions recorded in its
`README.md` (Vercel Pro project, schema `os` in the website's free-plan Supabase, IONOS mailbox, AI budget £0).
Phase 0 (foundations) is built; see `docs/architecture/09-implementation-status.md`. Do not start the next phase until
the owner signs off the current one. Every external service must appear in `docs/architecture/02-dependency-register.md`
before code uses it. Do not run migrations against the production database, or create or change Vercel projects,
without the owner's explicit go-ahead.

---

# WINJO OS — Complete Marketing & Sales Operating System Architecture

Act as a principal software architect, senior full-stack engineer, AI systems engineer, growth marketing strategist, CRM specialist and automation architect.

Your task is to architect and ultimately build WINJO OS, a proprietary, AI-powered marketing and sales operating system for WINJO Digital.

This is not a request to recommend third-party SaaS platforms or assemble existing marketing tools.

The objective is to build our own comprehensive, automated business growth infrastructure that we own, control, understand and can extend indefinitely.

---

## 1. Core Philosophy

WINJO OS should become the central operating system for WINJO Digital's marketing, sales, lead management, customer relationship management, analytics and business growth.

The system should:

- Automate as much operational work as possible.
- Maintain a genuine human touch in customer communications.
- Prevent leads from being forgotten or lost.
- Track performance from initial acquisition through to revenue.
- Use AI intelligently where it provides measurable value.
- Be modular, extensible and maintainable.
- Minimise recurring operating costs.
- Avoid vendor lock-in.
- Maintain ownership of our software, data, workflows and intellectual property.

Build an actual operating system, not merely a CRM dashboard.

## 2. Absolute External Dependency Policy

This is one of the most important architectural constraints.

### Permitted external dependencies

External services are permitted only if they meet one of the following criteria:

**A. Genuinely free services**

Services must be genuinely free to use indefinitely, with no paid upgrade required, no subscription, no usage-based fees and no mandatory premium functionality required to make WINJO OS work.

Examples of potentially suitable services include:

- Open-source software that we can self-host.
- Public APIs with permanently free access.
- Free infrastructure or integrations that do not depend on upgrading.
- Free data sources and publicly accessible information.

Do not assume a service is suitable simply because it currently advertises a free tier.

Verify its pricing, limitations, licensing, terms of use and dependency risks.

**B. AI APIs — explicit exception**

Paid AI APIs are permitted.

Examples:

- Anthropic Claude API.
- OpenAI API.
- xAI Grok API.
- Other suitable AI APIs.

These are the only external services that may introduce usage-based or paid API costs.

Design an abstraction layer that allows AI providers to be switched without rebuilding the system.

AI API expenditure must be measurable, controllable and subject to configurable budgets.

**C. Prohibited dependencies**

Do not introduce:

- GoHighLevel.
- HubSpot paid functionality.
- Salesforce.
- Pipedrive.
- Zapier.
- Make.
- Paid CRM platforms.
- Paid analytics platforms.
- Paid automation platforms.
- Paid email marketing platforms.
- Paid enrichment APIs.
- Paid lead generation APIs.
- Paid hosting or infrastructure dependencies without explicit approval.
- Freemium tools whose required capabilities eventually force an upgrade.

Do not quietly introduce any paid external dependency because it is convenient.

If an essential function cannot be achieved under these constraints, explain the limitation and propose an owned implementation.

Never weaken these requirements without approval.

## 3. Build Our Own CRM

Develop a comprehensive proprietary CRM inside WINJO OS.

It should include:

- Lead database.
- Contact management.
- Company management.
- Lead source attribution.
- Lead qualification.
- Pipeline management.
- Sales stages.
- Lead scoring.
- Follow-up scheduling.
- Activity history.
- Communication history.
- Notes and tasks.
- Appointment management.
- Deal management.
- Revenue tracking.
- Lost lead analysis.
- Customer lifecycle management.
- Duplicate detection.
- Lead ownership and assignment.
- Custom fields.
- Search and filtering.
- Reporting.
- CSV import and export.

Every lead should have a complete history of interactions, activities, sources, decisions and outcomes.

Design the CRM so it can eventually support multiple business ventures without unnecessary duplication.

## 4. Automated Lead Generation

Build a system that can discover potential customers through lawful, publicly accessible sources.

The objective is to minimise manual prospecting while preserving quality and a human touch.

Investigate suitable approaches including:

- Public business directories.
- Search engine discovery.
- Public business websites.
- Google Business Profile data where access and usage are permitted.
- Publicly available company information.
- Relevant business directories.
- Website analysis.
- Prospect identification.
- Business category and location discovery.

The system should:

1. Identify potential businesses.
2. Collect permitted publicly available information.
3. Detect duplicates.
4. Assess whether the business is a suitable prospect.
5. Analyse its website and online presence.
6. Identify genuine potential improvement opportunities.
7. Score its suitability.
8. Generate a personalised prospect summary.
9. Prioritise prospects.
10. Present prospects for review or approved outreach.

Do not rely on paid lead databases, paid scraping APIs or paid enrichment services.

Respect website terms, robots policies where applicable, rate limits, privacy laws and platform restrictions.

Do not build systems that circumvent access controls or platform restrictions.

Distinguish discovery automation from permission to contact prospects.

## 5. Marketing Intelligence

Develop a central intelligence module that identifies:

- Which marketing channels are performing.
- Which business categories are responding.
- Which campaigns generate leads.
- Which leads convert into customers.
- Which messaging produces engagement.
- Which offers generate enquiries.
- Which campaigns produce profitable revenue.
- Which activities are wasting time.

Create a unified view of marketing performance.

The system should support analysis of:

- Google Business Profile.
- Facebook.
- Instagram.
- Website enquiries.
- Organic search.
- Referral sources.
- Direct outreach.
- Other channels that can be integrated legally and without mandatory paid services.

Do not assume every platform provides unrestricted free API access.

Investigate actual access limitations before designing integrations.

Where integrations are unavailable, implement permitted manual imports or owned alternatives rather than introducing paid dependencies.

## 6. Marketing Campaign Management

Build our own campaign management functionality.

It should support:

- Campaign planning.
- Campaign calendars.
- Content creation.
- Content approval.
- Campaign tracking.
- Marketing experiments.
- Offer management.
- Landing page management.
- CTA tracking.
- Campaign attribution.
- Performance reporting.
- Reusable templates.
- Campaign-specific lead journeys.

Allow AI to assist with creating content, campaign ideas, messaging, offers and analysis.

Maintain human approval for external communications and publishing unless a specific workflow has been explicitly authorised.

## 7. Automated Follow-Up Engine

This is a critical component.

Develop our own automation engine capable of managing complete lead journeys.

It should support:

- Immediate enquiry acknowledgement.
- Follow-up scheduling.
- Missed-call follow-up.
- Appointment reminders.
- No-response sequences.
- Long-term lead nurturing.
- Lead reactivation.
- Sales task creation.
- Conditional workflows.
- Trigger-based actions.
- Behaviour-based follow-up.
- Automatic sequence cancellation when a lead responds.
- Automatic sequence cancellation when a sale occurs.
- Human escalation.
- Communication history.
- Configurable timing.
- Consent and communication preferences.
- Suppression lists.
- Duplicate prevention.
- Retry logic.
- Delivery status tracking where supported.

The system must avoid robotic, repetitive communication.

AI should personalise messages using relevant business context without fabricating information or making unsupported claims.

Design the engine independently of any specific email or SMS provider.

Important: Do not assume email or SMS delivery can be provided free forever. Investigate what can genuinely be achieved with self-hosted infrastructure and permanently free services, including deliverability, sender reputation, domain requirements and operational costs. Flag any limitations honestly.

## 8. AI Intelligence Layer

Create an AI orchestration system.

It should support multiple providers through a common interface.

Potential functions include:

- Prospect research.
- Business website analysis.
- Lead qualification.
- Lead scoring.
- Personalised outreach drafting.
- Sales conversation analysis.
- Objection identification.
- Follow-up recommendations.
- Campaign optimisation.
- Content generation.
- Customer sentiment analysis.
- Sales forecasting.
- Lead reactivation recommendations.
- Marketing performance interpretation.
- Workflow recommendations.

Implement:

- Provider selection.
- Model selection.
- Configurable prompts.
- Structured outputs.
- Error handling.
- Retry policies.
- Usage logging.
- Token tracking.
- Cost tracking.
- Budget limits.
- Fallback providers.
- Human approval where appropriate.

AI must not autonomously make irreversible business decisions or send sensitive communications without appropriate controls.

## 9. Complete Lead-to-Revenue Attribution

Track the customer journey end to end.

The architecture should connect:

Advertisement or prospect discovery
→ Website visit
→ CTA interaction
→ Lead capture
→ Qualification
→ Follow-up
→ Appointment
→ Sales conversation
→ Proposal
→ Conversion
→ Revenue
→ Customer retention.

Build our own attribution and reporting functionality.

Track where possible:

- Original acquisition source.
- Campaign.
- Landing page.
- CTA.
- Enquiry type.
- Contact attempts.
- Response time.
- Contact rate.
- Appointment booking rate.
- Appointment attendance.
- Conversion rate.
- Lost opportunities.
- Revenue.
- Customer lifetime value where sufficient data exists.
- Marketing costs.
- AI usage costs.
- Cost per acquisition where measurable.

Clearly distinguish observed data from inferred attribution.

Do not pretend to have accurate attribution when the data cannot support it.

## 10. Analytics and Business Intelligence

Develop a central dashboard that provides actionable business intelligence.

It should include:

- Lead generation performance.
- Sales pipeline.
- Lead response performance.
- Follow-up effectiveness.
- Conversion rates.
- Marketing channel performance.
- Revenue attribution.
- Campaign performance.
- Prospecting performance.
- AI expenditure.
- Automation performance.
- Operational bottlenecks.
- Lost lead analysis.
- Customer lifecycle insights.

Build our own analytics where appropriate.

Use external analytics only if they meet the permanent-free dependency policy.

Prefer first-party tracking, owned data storage and privacy-conscious measurement.

## 11. Website and Conversion Intelligence

Create functionality to analyse WINJO Digital's website and landing pages.

Evaluate:

- Conversion paths.
- CTA performance.
- Form completion.
- Enquiry quality.
- Page-level performance.
- Campaign consistency.
- Offer alignment.
- Messaging consistency.
- Landing page effectiveness.
- Visitor behaviour where legitimately measurable.

The system should help identify discrepancies between:

- Advertising promises.
- Landing page messaging.
- Actual service offerings.
- Sales conversations.
- Follow-up messaging.

Ensure marketing claims remain consistent throughout the customer journey.

## 12. Human Touch and Sales Intelligence

Automation should enhance rather than eliminate the human relationship.

Build features that:

- Recommend when a human should intervene.
- Identify high-intent leads.
- Alert us to promising conversations.
- Summarise prospect context.
- Suggest appropriate responses.
- Highlight objections.
- Recommend next actions.
- Prioritise daily sales activity.
- Identify leads that may still be interested.
- Prevent over-automation.

The system should make WINJO feel responsive, attentive and personal.

## 13. Architecture and Engineering Requirements

Architect WINJO OS as a modular, maintainable and secure application.

Investigate appropriate approaches for:

- Frontend.
- Backend.
- Database.
- Authentication.
- Permissions.
- Workflow engine.
- AI orchestration.
- Analytics.
- Scheduling.
- Queue processing.
- Data storage.
- Logging.
- Monitoring.
- Backup.
- Recovery.
- Security.
- Testing.
- Deployment.

Prefer open-source components that can be self-hosted.

Avoid unnecessary complexity, microservices and overengineering.

Do not select technologies merely because they are fashionable.

Choose the simplest architecture that can reliably support the requirements.

The system must be designed to minimise external dependencies and recurring costs.

## 14. Security, Privacy and Compliance

Build appropriate controls for:

- UK GDPR.
- Data protection.
- Marketing consent.
- Legitimate interests assessments where applicable.
- PECR.
- Email and SMS marketing requirements.
- Data retention.
- Data deletion.
- Access controls.
- Encryption.
- Audit trails.
- AI data handling.
- API key management.
- Data breach prevention.

Do not assume publicly available business contact information automatically permits marketing.

Separate technical capability from legal permission.

## 15. Implementation Approach

Do not immediately begin building a large collection of features.

First:

1. Inspect the existing WINJO Digital codebase and architecture.
2. Identify existing functionality that can be reused.
3. Determine the actual infrastructure and deployment constraints.
4. Establish the permanent-free external dependency policy.
5. Research and verify candidate integrations.
6. Identify technical and operational limitations.
7. Design the complete architecture.
8. Define the database schema.
9. Define module boundaries.
10. Define the event and workflow architecture.
11. Define the AI orchestration layer.
12. Define the security model.
13. Define the implementation phases.
14. Define acceptance criteria and test strategy.

Then propose the architecture for review.

Do not overwrite, remove or restructure existing functionality without understanding its purpose.

Once the architecture is approved, implement incrementally.

For each phase:

- Build.
- Test.
- Review.
- Fix.
- Retest.
- Document.
- Confirm completion before proceeding.

Do not leave broken functionality, unfinished integrations or placeholder implementations disguised as completed features.

## 16. Verification and Acceptance Criteria

The system should not be considered complete simply because the dashboard looks good.

Verify:

- Lead creation and management.
- Data integrity.
- Duplicate detection.
- Workflow execution.
- Follow-up scheduling.
- Automation cancellation.
- Consent handling.
- AI provider switching.
- AI budget enforcement.
- Attribution accuracy.
- Analytics accuracy.
- Authentication.
- Permissions.
- Error handling.
- Recovery.
- Security.
- Responsive UI.
- Performance.
- Regression tests.

Use realistic test scenarios.

Where possible, compare calculated metrics against independently verified underlying records.

Document any limitations that prevent full verification.

## 17. Final Objective

The end result should be a proprietary platform called WINJO OS.

It should function as WINJO Digital's central marketing, sales, CRM, automation, analytics and intelligence operating system.

We should own the software and control the architecture.

External dependencies must be genuinely free indefinitely, except for AI APIs.

No mandatory paid SaaS platforms.

No hidden subscriptions.

No unnecessary recurring costs.

No vendor lock-in.

Prioritise practical commercial impact, reliability, maintainability, automation and measurable revenue improvement.

The goal is not to build the biggest possible system.

The goal is to build the most effective system that WINJO Digital can independently own and operate.
