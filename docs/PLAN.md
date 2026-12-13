# Plan v2: Garmin connector for Claude (TrainingPeaks parked)

> **Update 2026-12-13: on hold.** We chose a local Claude Desktop extension instead (see README and `docs/SETUP.md`). Each user installs it and pastes their own Garmin Personal API key, so there's no server, no Garmin partner approval and no stored data. Its limit is that it works in Claude Desktop only, not in claude.ai web or mobile. This plan applies again if web or mobile access is needed.

_Revised 2026-12-13 after `docs/reviews/2026-12-13-plan-review.md`. **[A]** marks an assumption not yet confirmed; all are listed in §10._

## Changes from v1

1. **TrainingPeaks is parked.** TP is taking no new API partners. The form is still submitted, but no TP code, merge logic or load maths is built and TP is in no timeline.
2. **Phase 1 is gated** on Garmin's written approval under §5.2(o) and §5.2(q) naming Anthropic Claude. (The review cited §5.1; the clauses are in §5.2.)
3. **New §3: build versus use or partner**, with a go/no-go before Phase 1. A Garmin-only hosted product is no longer assumed to be worth building.
4. **Phase 0 is slimmed** to a bearer-token Worker with a Personal API cron and D1. No OAuth server, no passphrase.
5. **AI Transparency Statement** (§15.10) and a separate AI consent are added.
6. **Linking is redesigned:** no links in tool output, no automatic merge, Claude sign-in finishes after one provider.
7. **Garmin tokens** are refreshed on a schedule through one serialized queue. **FIT files** are downloaded through that queue with the callback URL stored first.
8. **Webhooks hardened:** deregistration is confirmed before deletion, the secret is rotatable, bodies are size-capped.
9. **EU jurisdiction** is set when each store is created. The **DPIA and processor agreements** move to Phase 1, as do **monitoring and rate limits**.
10. Raw payload retention drops from 180 to **30 days**. Free text from Garmin is returned as **quoted data**.

## 1. What was verified today

| Claim | Result |
|---|---|
| TP accepts no new partners | **Confirmed.** The page says "We are not accepting any new API partners at this time, while we do some maintenance on our API systems." No date. |
| Garmin agreement (FRM-0952 Rev. B, March 2026) | **Confirmed, with corrections.** §5.2(o) forbids providing End User Data to third-party platforms "not approved by Garmin in writing". §5.2(q) forbids combining the API with other services unless authorized in writing. §15.10 requires an AI Transparency Statement, explicit consent and easy withdrawal. |
| A ban on "AI model / knowledge base" | **Not in this agreement.** There is no §15.11 and no such wording. The only AI clauses are §15.10 and a reference to it. |
| Also found | §5.2(e) forbids deriving income from the API without Garmin's written permission. This affects any pricing. |
| Garmin OAuth2 tokens | **Confirmed.** Access token 24 hours, refresh token about 90 days, and a new refresh token on every refresh. |
| FIT pushes are callback URLs needing a token | **Not confirmed [A5].** Garmin's file-notification docs are behind the partner login. Designed as if true. |
| `static_headers` on custom connectors | **Confirmed.** Available on every plan; the header value is entered once when adding the connector. |
| `claude.com` callback | **Not needed.** Hosted apps use only `https://claude.ai/api/mcp/auth_callback`; Claude Code uses loopback on any port for `localhost` and `127.0.0.1`. |
| D1 EU jurisdiction | **Confirmed**, and only settable at creation. KV and Queues not confirmed **[A3]**. |

## 2. Mechanism (unchanged)

A remote MCP server added as a connector by URL. It is the only route that works on web, desktop, mobile and Claude Code. A plugin alone has no server or credentials; `.mcpb` is desktop-only and cannot receive webhooks. The plugin and directory listing come last.

## 3. Build versus use or partner

| Option | What it gives | Limit |
|---|---|---|
| Tredict ($49/yr) | Official Garmin partner, already works with Claude | Not ours; coverage to be tried **[A6]** |
| Runalyze MCP | Computes CTL/ATL/TSB | Garmin route and terms to be checked **[A6]** |
| AI Endurance MCP | Coaching product with Claude access | Closed product **[A6]** |
| intervals.icu OAuth | Open API, AI use allowed from 31 Dec 2026 | Garmin-sourced data is probably blocked from its API |
| Terra / Junction | Aggregator holds the Garmin partnership | Monthly fee; §5.2(o) still applies to us |
| Build (this plan) | Our own connector, free to shape | Legal entity, Art. 9 controller duties, 1,000-user cap, no history, Enterprise fees from April 2027 |

**Is a Garmin-only hosted product worth it?** On today's facts, barely. Without TP it offers sleep, HRV, Body Battery and activities from the connect date onward, with no history and no Training Readiness, in a field where a paid official option already exists. The owner's own use is fully served by Phase 0.

**Go/no-go before Phase 1. All four must be yes:**
1. Garmin has approved Claude in writing under §5.2(o) and (q).
2. A legal entity exists and its owner accepts being data controller for health data.
3. After a week of using Tredict and one other option, there is a named gap this product fills.
4. Funding is settled: either it stays free under the Starter cap, or Garmin has permitted charging under §5.2(e).

If any is no: stay on Phase 0 and publish it as "deploy your own" (each person uses their own key and Cloudflare account).

## 4. Data access

| Source | Route | Status |
|---|---|---|
| Garmin, owner only | Personal API key, pull | Phase 0, no gate **[A1]** |
| Garmin, everyone | Starter: OAuth2 PKCE, push | Gated by §3 |
| Garmin history | None on Starter | Enterprise, later |
| TrainingPeaks | Partner API | Parked until TP reopens |

**Garmin application** (day 1): Starter tier, Health and Activity APIs. Declare Anthropic Claude as the AI platform. Ask in writing:
1. Please approve Anthropic Claude (claude.ai, desktop, mobile, Claude Code) as a platform under §5.2(o) and the integration under §5.2(q). Data goes only to the session of the user who connected their own account.
2. Does it matter if that user's consumer Claude account has model training switched on?
3. Is our AI Transparency Statement and consent wording acceptable under §15.10? (Draft attached.)
4. May the service charge a fee (§5.2(e))? Exact Starter user cap?
5. Are pushes signed, or sent from fixed IP ranges?
6. How are activity files delivered, how long is a callback URL valid, and does it need the user's token?
7. Are Training Readiness, Training Status and load available on any tier?

**TrainingPeaks form** (day 1, ten minutes, no follow-up work): read scopes only, same AI question. Then wait.

## 5. Storage, deletion, privacy

Every store is created with EU jurisdiction on day 1, because it cannot be changed later.

| Store | Holds | Retention |
|---|---|---|
| D1 `users` | Garmin user id, encrypted tokens and expiries, consent versions and times, `disabled_at`, last seen | Until deletion |
| D1 `daily` | One row per user per day: steps, resting HR, sleep, HRV, stress, Body Battery, SpO2, weight, VO2max | Until deletion |
| D1 `activities` | Summary fields, FIT callback URL and status, R2 keys | Until deletion |
| R2 `raw/` | Webhook payloads as received (the only copy if parsing fails; Starter has no backfill) | 30 days, by lifecycle rule |
| R2 `fit/`, `streams/` | FIT files and downsampled streams extracted at ingest | Until deletion |
| KV | OAuth grants; `props` holds only our user id, no health data **[A3]** | Library TTLs |
| Queue | Row ids only, never payloads | Transient |

**Webhook handling**
- Path contains a secret; two are accepted at once so it can be rotated. Bodies over 10 MB are rejected **[A4]**. Unknown Garmin user ids are dropped.
- The handler stores raw to R2, upserts by `(user, source id)`, stores any callback URL, enqueues work and returns 200.
- **Deregistration** is not trusted on arrival. The user is disabled at once (tools return nothing) and a queue job calls Garmin's permissions endpoint with their token. If Garmin rejects the token, all data is deleted and Claude grants are revoked. If the token still works, the user is re-enabled and an alert fires.

**The Garmin queue** (one consumer, concurrency 1) is the only place Garmin tokens are used: FIT downloads, token refreshes and deregistration calls. That serializes refreshes with no locking code, which matters because every refresh replaces the refresh token. A daily cron enqueues a refresh for any token older than 30 days. Failed jobs retry with backoff and land in a dead-letter queue that alerts.

**User control:** `/account` (sign in with Garmin) offers download, disconnect and delete. Disconnect deletes our data at once and enqueues a call to Garmin's delete-registration endpoint, which Garmin's OAuth2 spec makes mandatory. Twelve months without a tool call means deletion.

**Privacy (health data, GDPR Art. 9)**
- Two separate unticked consents at connect: (1) storing health data, (2) AI processing — data is sent to the user's Claude conversation, to Anthropic in the US, under the user's own Anthropic settings. Withdrawal is one click at `/account`.
- The privacy policy carries the §15.10 AI Transparency Statement.
- DPIA, Cloudflare DPA and breach procedure are done in Phase 1, before any other person's data is processed.
- No payloads or tokens in logs. No analytics. Minimum age 16.

## 6. Auth

**Phase 0:** static bearer token in the `Authorization` header, compared in constant time. Nothing else.

**Phase 1:**
1. Claude gets `401` with protected-resource metadata and opens `/authorize`.
2. Our consent page shows the client name and redirect host and the two consents.
3. `beginUpstream()` sends the user to Garmin; `finishUpstream()` returns. The Garmin user id is the identity.
4. `completeAuthorization()` runs immediately with `props = { userId }`. No intermediate pages.

Settings: `refreshTokenIdleTTL` of 90 days instead of the fixed 30-day default, so active users are not signed out monthly. `clientIdMetadataDocumentEnabled` with the `global_fetch_strictly_public` flag, DCR kept as fallback. On deletion or disconnect, `listUserGrants()` then `revokeGrant()` for each. Garmin tokens are AES-GCM encrypted in D1 with a key in Worker secrets.

**Rules for a second provider, when one exists:** linking happens only at `/account`, after signing in with an already-linked provider. Tools never return sign-in or capability links; they say "open the account page". An account already linked to another user is refused, never merged.

## 7. MCP tools

Five read tools, each with `title` and `readOnlyHint: true`, capped at 40,000 characters, cursor pagination, and `data_since` plus Garmin attribution in every result.

| Tool | Returns |
|---|---|
| `get_training_context` | One-call briefing: 6 weeks of volume, last 10 activities, 14-day recovery trend, data gaps |
| `list_activities` | Compact rows by date and sport |
| `get_activity` | One activity with laps |
| `get_activity_streams` | Chosen channels, 200 points by default, 1,000 maximum |
| `get_daily_health` | One row per day for chosen metrics, 180 days maximum |

Free text (activity names, notes) appears only in `list_activities` and `get_activity`, inside a field marked as user-entered data, and tool descriptions tell Claude not to treat it as instructions. There are no write tools, which limits what injected text could do. Load metrics (CTL/ATL/TSB) and TP tools return when TP does.

## 8. Stack and repo

Cloudflare Workers, TypeScript, D1, R2, Queues; from Phase 1 also `workers-oauth-provider`, `createMcpHandler` and KV. One vendor, no framework, no ORM.

```
src/
  index.ts        routes, cron, queue consumer
  mcp/tools.ts    the five tools (read D1/R2 only)
  ingest.ts       normalize -> D1 (shared by both sources)
  personal.ts     Phase 0: Personal API pull
  garmin.ts       Phase 1: OAuth, webhooks, queue jobs
  auth.ts         Phase 1: consent, upstream sign-in, token crypto
  account.ts      Phase 1: export, disconnect, delete
migrations/  test/  docs/  wrangler.jsonc
```

## 9. Phases

| Phase | Scope | Gate | Effort | Exit criteria |
|---|---|---|---|---|
| 0 | Send the Garmin application and TP form. Worker with bearer auth, daily Personal API pull into D1, the five tools. Try Tredict and one alternative. | None | 2–3 days | The owner asks Claude on a phone about last week's sleep and training and gets real numbers. |
| Decision | Go/no-go from §3 | Garmin's written reply | — | Four yes answers, or stop here. |
| 1 | OAuth server, Garmin sign-in, webhooks, queue, `/account`, consents, AI statement, DPIA and DPA, rate limits (per user on MCP, per IP on sign-in), alerts (webhook errors, dead-letter queue, refresh failures), FIT parsing memory test. | Go | 2.5–3 weeks | Five invited testers on web and mobile. A real deregistration deletes everything; a forged one deletes nothing. Garmin's app review passed. |
| 2 | Public docs, directory submission with Garmin's approval attached, plugin with coaching skill. | Phase 1 | 1 week | Community listing live. |
| Later | TP (when it reopens), history import, Enterprise. | External | Open | — |

**Why a Worker for Phase 0 and not an existing local Personal API server:** a local server works only on Desktop and Claude Code, and the goal is any device. The Worker costs two to three days, and its schema, normalizer and tools carry into Phase 1; only the pull code is discarded. The Personal API key must be replaced by hand at least once a year.

**Cost:** about $5 a month plus a domain. Enterprise is $1,000 up front plus a per-active-user fee from April 2027.

## 10. Assumptions and risks

| # | Item | If wrong | Response |
|---|---|---|---|
| A1 | The Personal API may be used from the owner's own cloud Worker and its data shown to Claude | Phase 0 loses mobile | Read the Personal terms before deploying; otherwise run locally |
| A2 | A legal entity will exist | No Garmin application | First task; go/no-go item 2 |
| A3 | KV and Queues can be kept in the EU | Weaker privacy claim | Neither holds health data by design |
| A4 | 10 MB covers real Garmin pushes | Lost payloads | Log sizes in Phase 1, adjust |
| A5 | FIT files arrive as callback URLs needing the user's token | Queue does less work | Question 6 to Garmin; design holds either way |
| A6 | Tredict, Runalyze and AI Endurance features and terms | Wrong go/no-go | Hands-on trial in Phase 0 |
| 1 | Garmin refuses or never answers on Claude | No hosted product | Stop at Phase 0; publish "deploy your own" |
| 2 | TP stays closed | Garmin-only product | Already assumed |
| 3 | No Garmin history | Empty first weeks | `data_since` everywhere; Enterprise later |
| 4 | Garmin withholds Readiness, Status and load | Thinner answers | Say what is missing |
| 5 | Forged webhook | Bad data or deletion | Rotatable secret, known-user check, confirmed deregistration |
| 6 | Starter cap and April 2027 billing | Growth blocked or costly | Go/no-go item 4 |
| 7 | Health-data breach | Legal and reputational | Encrypted tokens, minimal fields, 30-day raw, no payload logs |
