# Review of PLAN.md v1 (2026-12-13)

Gemini 4 Neon and Opus 5.5 reviewed the plan separately. **Both said PROCEED WITH CHANGES.** Their findings are merged below, worst first.

**Reviewer key:** G = Gemini 4 Neon, O = Opus 5.5.

| # | Sev | From | Finding | Fix |
|---|---|---|---|---|
| 1 | Blocker | O | TrainingPeaks has stopped taking new API partners. The request-access page says: "We are not accepting any new API partners at this time, while we do some maintenance on our API systems." No date is given. The sandbox is likely available only after approval. | Submit the form anyway, but treat TP as an open-ended wait. Write no TP code, merge logic or load maths until TP approves. Remove TP from all timelines. Re-check whether a Garmin-only product is worth building. |
| 2 | Blocker | O, G | The Garmin Connect Developer Program Agreement (FRM-0952 Rev. B, Mar 2026) forbids providing End User Data to third-party platforms Garmin hasn't approved in writing (§5.1(o)), and forbids combining the API with other services without written authorization (§5.1(q)). §15.10 requires an AI Transparency Statement, explicit consent and easy withdrawal. G also reports a ban on AI models or knowledge bases (cited as §15.11); O couldn't find that text. | Ask for written approval under §5.1(o) and (q) that names Anthropic Claude (all surfaces) as an approved platform. Make that approval the gate for Phase 1. Publish the AI Transparency Statement and add a separate consent. Ask Garmin about consumer Claude accounts that have training switched on. |
| 3 | Blocker / Major | O, G | Linking and merging accounts allows account takeover. A signed link appears in the tool result, so it sits in the transcript and can be exposed by prompt injection. The `/connect` route checks no browser session. Merging silently gives one user's data to the other. | Put no capability links in tool output. Require sign-in at `/account` with an already-linked provider before linking another. Never merge automatically; refuse if the account is already linked to another user. Revoke stale grants. |
| 4 | Blocker | G | Several `workers-oauth-provider` details are wrong in the plan: (a) the `claude.com` callback is missing (G says needed; O says the redirect URIs are fine — verify); (b) an intermediate "connect the other one" page after `finishUpstream()` is fragile; (c) revocation needs `listUserGrants()`/`revokeGrant()` calls; (d) CIMD needs the `global_fetch_strictly_public` compatibility flag and `"none"` in `token_endpoint_auth_methods_supported`. | Finish the Claude authorization after the first provider and link the second at `/account`. Wire up the revoke calls and set the flag. |
| 5 | Blocker / Major | G, O | "Garmin tokens are rarely used" is wrong. FIT pushes deliver a callback URL that needs the user's token to download, and deregistration needs a valid token too. G says access tokens last 24 hours, refresh tokens about 90 days, and they rotate (not verified). FIT downloads inside `waitUntil` can be cut off at 30 seconds with no retry, and on Starter the data is then lost for good. | Refresh tokens on a schedule and serialize refreshes. Store the callback URL immediately and download FIT files through Cloudflare Queues, which retry. |
| 6 | Major | O | Webhooks can be forged: a secret path is one static secret, and a forged deregistration would delete a user's data. | Confirm deregistrations with a Garmin API call, or soft-delete first. Make the secret rotatable, cap body size, and verify signatures or source IPs if Garmin offers either. |
| 7 | Major | O, G | Phase 0 is over-built. Custom connectors accept a static bearer header (`static_headers`) on every plan, so owner mode needs no OAuth server or passphrase. G adds: Personal API code differs from Starter code, so most of it would be thrown away, and the passphrase endpoint has no rate limit. | Phase 0 becomes a Worker with a bearer secret, a Personal API cron pull and D1, about 2–3 days. Alternatively, use an existing local Personal API MCP server. Personal API keys must be rotated by hand at least yearly. |
| 8 | Major | G, O | GDPR gaps: EU jurisdiction can only be set when D1, KV and R2 are created; KV was left out; data goes to Anthropic in the US; the DPIA is scheduled for Phase 3, but Art. 35 requires it before processing starts. | Create every store with `--jurisdiction=eu`. Disclose the US transfer in the consent. Move the DPIA and processor agreements into Phase 1. |
| 9 | Major | G | Live 180-day TP reads on every call will be slow and may hit rate limits. | Ask TP whether caching daily TSS aggregates is allowed (moot until TP reopens). |
| 10 | Major / Minor | G, O | Activity names and coach notes are text other people control (prompt-injection risk). Monitoring and rate limits come too late. FIT parsing within the Worker's memory limits hasn't been checked. | Mark external text as quoted data. Add rate limits and alerts on webhook failures in Phase 1. Benchmark `@garmin/fitsdk` and pre-extract downsampled streams when ingesting. |
| 11 | Minor | O | `workers-oauth-provider` grants expire after 30 days by default (`refreshTokenTTL`), so users would have to sign in again every month. | Set `refreshTokenIdleTTL` instead. |
| 12 | Minor | G, O | Alternatives weren't considered: Tredict ($49/yr, official Garmin route plus Claude), Runalyze MCP (computes CTL/ATL/TSB), AI Endurance MCP, intervals.icu OAuth (AI use allowed from 31 Dec 2026), and Terra/Junction aggregators. | Add a build-vs-use/partner section and a go/no-go decision before Phase 1. |
| 13 | Minor | G | Keeping raw payloads for 180 days goes against GDPR data minimisation. A Garmin-only launch starts with no history. | Keep raw payloads 14–30 days once parsing is stable. Move FIT/export history import earlier if TP is delayed. |
| 14 | Minor | O | Pricing must be decided before the Starter user cap is reached; Enterprise billing starts 1 Apr 2027. | Decide pricing before scaling. |

**Checked afterwards (Fable 5.2, while writing PLAN v2):**
- The Garmin clauses are §5.2(o) and §5.2(q), not §5.1.
- There is no "AI model / knowledge base" ban and no §15.11.
- The TP closure is confirmed.
- Garmin tokens: confirmed 24-hour access tokens and roughly 90-day refresh tokens that rotate.
- The `claude.com` callback is not needed.

**Not verified by either reviewer:**
- Garmin push signing
- Garmin token lifetimes
- TP sandbox access
- D1 EU jurisdiction
- the exact "AI model / knowledge base" wording in Garmin's agreement

## Sources
- https://api.trainingpeaks.com/request-access
- https://www8.garmin.com/en-US/GARMINCONNECTDEVELOPERPROGRAMAGREEMENT/GARMINCONNECTDEVELOPERPROGRAMAGREEMENT_EN.pdf
- https://claude.com/docs/connectors/building/authentication.md
- https://github.com/cloudflare/workers-oauth-provider/blob/main/docs/authorization-server.md
- https://developers.cloudflare.com/workers/runtime-apis/context/#waituntil
- https://developers.cloudflare.com/d1/configuration/data-location/
- https://the5krunner.com/2026/06/22/runalyze-mcp-server/
- https://datatracker.ietf.org/doc/html/rfc9700
