# 05 — Events, jobs and the follow-up engine

Step 10 of the brief: the event and workflow architecture.

## 1. Event catalogue (initial)

Events are past-tense facts, written to `os.outbox` inside the same transaction as the change they describe.

| Event | Emitted by | Typical reactions |
|---|---|---|
| `enquiry.ingested` | integrations | Create or match person, organisation and deal; send the acknowledgement (if the website did not already); start the "new enquiry" sequence; flag high intent. |
| `person.created`, `organization.created` | crm | Duplicate check; Companies House enrichment for organisations. |
| `deal.stage_changed` | crm | Cancel sequences configured to stop at that stage; create stage tasks; notify the owner. |
| `deal.won`, `deal.lost` | crm | **Cancel all active sales sequences** for the deal's people; start onboarding or lost-reason flows; update analytics. |
| `message.sent`, `message.failed`, `message.bounced` | comms | Timeline entry; retry, or suppress the address. |
| `inbound_message.received` | comms (IMAP poll, SMS webhook) | **Cancel sequences with `stop_on.reply`**; alert a human; AI summary and intent classification. |
| `auto_reply.received` | comms | Pause the enrolment until the stated return date, or 7 days. |
| `consent.changed`, `suppression.added` | consent | Cancel affected enrolments immediately; drop pending sends. |
| `appointment.booked`, `appointment.attended`, `appointment.no_show` | crm | Reminders; no-show follow-up; stop booking sequences. |
| `missed_call.logged` | crm (manual) or companion app | Start the missed-call sequence. |
| `prospect.approved` | prospecting | Create the CRM organisation (lifecycle `prospect`). **Never** enrols in outreach by itself. |
| `revenue.received` | integrations | Mark the deal won if it is still open (with a task to confirm); attribution and LTV update. |
| `ai.budget_warning`, `ai.budget_exhausted` | ai | Owner alert; AI-dependent steps fall back to templates or human tasks. |
| `job.dead` | platform | Owner alert on the System page. |

## 2. Job queue semantics

- **Claim:** `update os.jobs set status='running', locked_until=now()+interval '2 min', attempts=attempts+1 where id in
  (select id from os.jobs where status='queued' and run_at<=now() order by priority, run_at for update skip locked
  limit $n) returning *`.
- **Success:** `status='done'`. **Failure:** if `attempts < max_attempts`, set `run_at = now() + backoff(attempts)`
  (30 s × 2ⁿ with jitter, capped at 6 h) and requeue; otherwise mark `dead` and emit `job.dead`.
- **Crash recovery:** `running` jobs past `locked_until` are requeued at the start of every tick.
- **Idempotency:** every job that has an external effect (sending, an API call) carries an `idempotency_key`. The
  handler checks for the effect before acting, so a retry after a crash never sends twice (§4, guard 8).

## 3. Sequence definition

A sequence is a versioned JSON step graph. Editing an active sequence creates a new version; existing enrolments
finish on the version they started.

```jsonc
{
  "entry": "ack",
  "steps": {
    "ack":     { "type": "send", "channel": "email", "template": "enquiry-ack", "personalise": "light",
                 "approval": "auto",            // allowed only for templates marked pre-approved
                 "next": "wait1" },
    "wait1":   { "type": "wait", "duration": "P2D", "businessHoursOnly": true, "next": "check1" },
    "check1":  { "type": "branch", "if": { "replied": true }, "then": "end", "else": "follow1" },
    "follow1": { "type": "send", "channel": "email", "draft": "ai", "purpose": "follow_up_no_response",
                 "approval": "human", "next": "wait2" },
    "wait2":   { "type": "wait", "duration": "P5D", "next": "task1" },
    "task1":   { "type": "task", "title": "Call {{person.first_name}} — no reply to two emails", "dueIn": "PT4H", "next": "end" }
  },
  "stop_on": ["reply", "deal_won", "deal_lost", "appointment_booked", "unsubscribe", "bounce"],
  "limits": { "maxMessages": 4, "minGapHours": 48 }
}
```

Step types: `send`, `wait` (duration, or until a date or event), `branch` (conditions on person, deal, events),
`task` (a human action), `notify` (internal alert), `update` (field or stage), `ai_draft` (prepare a draft only),
`goto` (bounded loops for nurture, with a cycle cap).

## 4. Sending guards: every outbound message, every time

Checked by `comms` immediately before handing a message to the transport, inside the claiming transaction. A failed
guard does not send. It records the reason and either reschedules the message or cancels it.

1. **Suppression:** the hashed address is not in `os.suppressions` (global, across ventures).
2. **Lawful basis:** the latest consent row for (contact point, channel, `marketing`) allows it. For outreach to a
   prospect: `subscriber_type = 'corporate'` **and** an approved LIA covers the campaign, or there is explicit consent
   or a soft opt-in. `individual` or `unknown` subscribers get **no unsolicited marketing email or SMS** (PECR reg. 22).
3. **Enrolment still active:** not cancelled since the step was scheduled (cancellation races are re-checked here).
4. **Approval:** human-approval messages are `approved`; auto-approval only for pre-approved templates with no free
   AI text.
5. **Quiet hours and business days:** venture settings (default Mon–Fri 08:30–18:00 Europe/London); out-of-hours sends
   move to the next window.
6. **Frequency:** at most one marketing message per person per 48 hours and per organisation per 24 hours across all
   sequences; per-sequence `maxMessages`.
7. **Mailbox cap:** under the mailbox's daily cap and warm-up ramp; a 450 from the server pauses that mailbox for an
   hour.
8. **Duplicate prevention:** no `sent` message with the same `idempotency_key`
   (`enrollment:step:attempt-independent`), and no identical body sent to the same address in the last 30 days.
9. **Content checks:** an unsubscribe line and sender identity are present on marketing messages; no unresolved
   `{{placeholders}}`; claims check passed for AI text (`06-ai-orchestration.md` §5).

## 5. Cancellation

Cancellation is event-driven **and** re-checked at send time (guard 3), so a reply that arrives one second before a
scheduled send still stops it.

| Trigger | Scope cancelled |
|---|---|
| Reply from the person | All active enrolments for that person with `stop_on.reply`. |
| Reply from anyone at the same organisation (matched by domain) | The organisation's prospecting enrolments; a human is alerted. |
| Deal won or lost | Every enrolment tied to the deal, plus sales sequences for its people. |
| Unsubscribe, complaint, bounce, erasure | Everything for that contact point, across all ventures. |
| Appointment booked | Enrolments with `stop_on.appointment_booked`. |
| Manual pause or stop | As chosen; recorded with the user and reason. |

## 6. Reply detection (email)

The IMAP poll runs every minute per mailbox using `UID` cursors (IDLE on a long-running server). Each new message is
classified, in order:

1. a bounce or DSN (RFC 3464 parse) → `message.bounced`;
2. an auto-reply (`Auto-Submitted`, `X-Autoreply`, `Precedence: auto_reply`, common subject patterns) →
   `auto_reply.received`;
3. a reply to a WINJO message (`In-Reply-To`/`References` match) → `inbound_message.received`;
4. mail from a known contact point → `inbound_message.received`;
5. anything else is left alone: WINJO OS never touches unrelated mail.

**Limitation:** a reply sent from a different address, or by phone, is not seen automatically. The daily priorities
list and a one-tap "they replied" button cover that gap.

## 7. Built-in journeys (shipped as editable defaults, all off until reviewed)

| Journey | Trigger | Outline |
|---|---|---|
| New enquiry | `enquiry.ingested` | Acknowledgement within a minute (pre-approved template); a call-back task within one business hour; an AI-drafted personal follow-up at day 2 (human approval); a final check-in at day 7. |
| No-show | `appointment.no_show` | A same-day reschedule message (human approval); a task. |
| Appointment reminder | `appointment.booked` | Email 24 h before; SMS 2 h before if consented and SMS is enabled. |
| Proposal follow-up | stage → Proposal sent | Day 3 check-in; day 7 call task; day 14 "close the loop" message. |
| Missed call | `missed_call.logged` | A text-back within 5 minutes if SMS consent exists, else a call-back task. |
| Long-term nurture | deal lost with reason `timing` | A personal check-in at 90 days (human approval), then every 6 months, at most 4 times. |
| Reactivation | dormant customers (12 months no activity) | Monthly AI-ranked list of candidates for a human to contact; no automatic sends. |
| Prospect outreach | **manual enrolment only**, after review | At most 3 touches over 3 weeks, every one human-approved, corporate subscribers only. |
