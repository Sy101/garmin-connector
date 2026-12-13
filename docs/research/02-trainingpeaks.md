# Research: TrainingPeaks data access (as of 2026-12-13)

_Opus 5.5 research agent. I found no product called "Trail Peaks", so this report assumes TrainingPeaks (TP)._

## Summary
The official TP Partner API is the only clean route for a public product, but TP decides who gets in. Every free path today is either unofficial and against TP's Terms of Use, or indirect.

## 1. Official Partner API
- **Who can get access:** approved developers only, mainly commercial apps and device makers. You apply through a form at api.trainingpeaks.com/request-access. Allow about 7–10 days for a reply. TP says: "At this time, we are not accepting any API requests for personal use."
- **Auth:** OAuth 2.0 authorization code. The code expires after 60 minutes, access tokens last about 600 seconds, and refresh tokens keep working until the user revokes access. TP fixes which scopes each app may request.
- **Scopes (from an aggregator, not confirmed on TP's own pages):**
  - Read: `athlete:profile`, `workouts:read`, `workouts:details`, `workouts:wod`, `metrics:read`, `events:read`, `nutrition:read`, `routes:read`, `coach:athletes`
  - Write: `workouts:plan`, `metrics:write`, `events:write`, `file:write`, `nutrition:write`, `routes:write`
- **Sandbox:** `api.sandbox.trainingpeaks.com`. It is copied from production every weekend, and sandbox accounts are wiped when that happens.
- **Rate limits:** no preset hard limit. Partners with large user bases must agree their usage with TP first.
- **Coverage gaps:**
  - Workout detail data requires the athlete to have Premium.
  - No PMC (CTL/ATL/TSB) endpoint found (not verified).
  - Calendar notes are disputed: the wiki lists them, a Terra reply says they aren't available.
- **AI/LLM terms:** no public clause either way. The partner agreement isn't public. Ask TP directly.

## 2. Unofficial routes (session cookie)
- **How they work:** the user copies the `Production_tpAuth` browser cookie, which is swapped for a token on `tpapi.trainingpeaks.com` (TP's internal API).
  - JamsusMaximus/trainingpeaks-mcp: 84 tools, 214 stars
  - also tp2intervals and tp-mcp-server
- **Coverage:** close to everything the web app shows, including PMC.
- **ToS:** TP's terms (updated 2026-07-28) explicitly forbid automated access, reverse engineering, providing hosted services to third parties, and third-party tech that scrapes your account. TP can terminate accounts.
- **Multi-user product:** not workable.

## 3. Existing MCP and AI integrations
- TP has no official MCP server. Competitor COROS has one.
- Community and paid options: the cookie-based servers above, Cotlet (paid, unofficial), and athletedata.health (stores the session cookie).

## 4. Indirect routes
- **intervals.icu:**
  - Open API with OAuth for multi-user apps.
  - Its terms (effective 31 Dec 2026) explicitly allow AI/LLM processing if it is disclosed.
  - It imports TP's planned workouts through the calendar feed: type and time only.
- **TP calendar feed (iCal):** Premium only, covers 5 days back and 14 days ahead, titles and descriptions only. Legitimate.
- **TP Data Export:** at most 12 months per export (workout files and CSVs). Manual, needs Premium. Legitimate upload route.
- **Garmin:** completed activities sync from Garmin to TP, and planned structured workouts sync from TP back to the Garmin calendar. Garmin data therefore covers completed workouts and pushed plans. It does not include TP's own TSS/CTL, coach comments or TP zones.

## Recommendation
1. Apply to the TP Partner API now as a company. Be open about Claude processing the data and ask TP about AI terms in writing.
2. While waiting: Garmin, the TP iCal feed for upcoming workouts, and TP export upload.
3. Don't build a hosted connector that uses users' session cookies.

## Sources
- https://www.trainingpeaks.com/blog/an-update-on-trainingpeaks-partner-api
- https://github.com/TrainingPeaks/PartnersAPI/wiki
- https://github.com/TrainingPeaks/PartnersAPI/wiki/OAuth
- https://apis.io/scopes/trainingpeaks/trainingpeaks-scopes/
- https://www.trainingpeaks.com/terms-of-use
- https://github.com/JamsusMaximus/trainingpeaks-mcp
- https://www.intervals.icu/api-terms/
- https://help.trainingpeaks.com/hc/en-us/articles/204072184
- https://help.trainingpeaks.com/hc/en-us/articles/204985370-Data-Export
