# 06 — AI orchestration layer

Step 11 of the brief. It builds on the interface the website already uses (`wnjo/src/lib/ai/provider.ts`,
`budget.ts`), so both systems share one mental model.

## 1. One entry point

```ts
const result = await ai.run({
  purpose: "outreach_draft",            // looked up in os.ai_prompts → template, schema, model chain, approval rule
  ventureId,
  subject: { type: "organization", id },
  context,                              // facts only, assembled by the calling module (see §5)
});
// → { ok: true, output: <validated by the purpose's zod schema>, callId, costPence, model }
// → { ok: false, reason: "budget_exhausted" | "all_providers_failed" | "invalid_output" | "disabled" }
```

No module imports a provider SDK. A purpose that returns `ok: false` must have a defined non-AI fallback: a template,
a rule-based score, or a human task. **AI being unavailable never blocks the CRM or the follow-up engine.**

## 2. Providers

```ts
interface AiProvider {
  readonly name: "anthropic" | "openai" | "xai" | string;
  complete(req: {
    model: string; system: string; messages: Msg[];
    output?: { schema: JSONSchema };   // native structured output where supported, else JSON mode + validation
    maxOutputTokens: number; timeoutMs: number;
  }): Promise<{ text: string; json?: unknown; usage: { inputTokens: number; outputTokens: number } }>;
}
```

- **Anthropic adapter:** official SDK (as on the website).
- **OpenAI-compatible adapter:** plain `fetch` against `/v1/chat/completions` with a configurable base URL. It covers
  OpenAI and xAI (and any other compatible endpoint) without adding SDKs.
- Errors are normalised to `transient` (timeouts, 429, 5xx), `authentication`, `invalid_request` and
  `invalid_response`, the kinds the website's `ProviderError` already uses.

## 3. Routing, retries, fallback

Each purpose has a **model chain**, for example
`[anthropic:claude-haiku-5-5, openai:<model>, xai:<model>]`, configured in settings rather than code.

1. Try the first model. On `transient`, retry up to 2 times with backoff (honouring `retry-after`).
2. On repeated `transient`, `authentication` or `invalid_response` after one repair attempt, **fall back** to the next
   model in the chain. The call log records `fallback_from`.
3. Output is validated against the purpose's Zod schema. On failure, one repair round sends the validation errors
   back, then fall back or return `invalid_output`.
4. Every attempt, failed ones included, is logged with its tokens and cost.

Switching provider is a settings change, tested by an acceptance test that runs the same purpose through each adapter
against a recorded fake.

## 4. Cost control

- **Prices:** `os.ai_models` holds input and output prices in pence per million tokens. Cost =
  `ceil(in × p_in / 1e6 + out × p_out / 1e6)`, rounded **up** so recorded spend is never too low (the website's
  rule).
- **Budgets:** `os.ai_budgets` per scope: `global`, `venture`, `purpose`, with a `daily` or `monthly` period, a
  `limit_pence` and a `warn_at_pence`. The strictest applicable budget decides (the website's `checkBudgets`).
- **Reservation:** before a call, reserve the *maximum* possible cost (`estimated input + maxOutputTokens` at the
  model's price) in `os.ai_reservations` inside a transaction that locks the budget rows. Two concurrent calls
  cannot both slip under a limit. After the call, settle the reservation to the actual cost. Stale reservations
  expire after 10 minutes.
- **On exhaustion:** the call is refused with `budget_exhausted`, `ai.budget_exhausted` is emitted, and the purpose's
  fallback runs. Warnings go to the owner digest.
- **Defaults:** global £20 a month and every purpose disabled until you switch it on. These are placeholders for you
  to set.
- **Visibility:** the AI page shows spend by day, purpose, model and venture; cost per lead and per won deal; and the
  top expensive calls.

## 5. Not fabricating: grounded generation

The brief requires personalisation without invented claims. Every generation purpose works like this:

1. The calling module builds a **fact sheet**: numbered, sourced facts (`F1: website has no HTTPS redirect — source:
   audit 2026-12-03`, `F2: offer: free website review — source: offer #12`), plus WINJO's approved service and claims
   list for the venture.
2. The prompt instructs the model to use only those facts, and the output schema requires each sentence that states
   a fact about the recipient or about WINJO to cite fact ids.
3. A **deterministic check** rejects drafts that cite unknown ids, contain numbers, prices or guarantees absent from
   the fact sheet, use banned phrases, or name competitors. A failing draft is repaired once, then dropped for a
   template.
4. Drafts that reach a person are labelled **AI draft** in the approval queue, with the cited facts shown beside each
   sentence.

## 6. Purposes (initial set)

| Purpose | Output | Human approval | Fallback |
|---|---|---|---|
| `enquiry_triage` | intent (high, medium, low), service, urgency, summary, suggested next action | No (internal only) | Rules on keywords and budget field |
| `prospect_summary` | 3–5 sentence summary from the audit and source facts, with citations | No (internal) | Template from audit fields |
| `prospect_score_explain` | Plain-English reasons for a score computed by rules | No | Rule factors listed |
| `outreach_draft` | Subject and body with citations | **Always** | Template |
| `follow_up_draft` | Message for a sequence step | **Always**, unless the step uses a pre-approved template | Template |
| `reply_classify` | interested, question, objection (type), not now, unsubscribe, wrong person, out of office | No; *unsubscribe* is also caught by rules | Rules plus a human task |
| `conversation_summary` | Thread summary, objections, commitments, next step | No | None (shown as unavailable) |
| `next_best_action` | Ranked actions for the daily list, with reasons | No (they are suggestions) | Rule-based priority |
| `content_draft` | Campaign or post copy for an offer | **Always**, plus a claims check against the landing page | None |
| `consistency_check` | Mismatches between ad, landing page, offer and sequence copy | No (it produces a report) | Keyword diff |
| `performance_readout` | Narrative over computed metrics; must quote metric ids | No | Metric table only |
| `forecast_commentary` | Commentary on a **statistically computed** forecast; AI never produces the numbers | No | Numbers only |

**Hard limits:** AI cannot send a message, change a stage to won or lost, delete or merge records, change consent, or
spend money. Those actions require a person or a deterministic rule.

## 7. Data handling

- Send the minimum: no special-category data, no full histories when a summary will do, and no data from other
  ventures.
- Personal data sent to a provider is listed in the record of processing activities. Providers are used with their
  API data-usage terms (no training on API data by default for the named providers; recheck each provider's terms
  when enabling it).
- Every call stores a hash of the input, plus the output, so results can be audited. Stored prompts follow the
  retention schedule.
- Prompt templates are versioned. A change creates a new version, and the call log records the version used.
- A small **evaluation set** per purpose (fixtures with expected properties) runs in CI against a recorded fake, and on
  demand against live models before a prompt or model change is promoted.
