# Research: Garmin data access (as of 2026-12-13)

_Opus 5.5 research agent. Sources dated up to about 1 Nov 2026, except one registry listing from 28 Nov. Items marked "not verified" still need checking._

## Summary
For a public product where any user can connect their own account, only Garmin's official business tier (Starter, then Enterprise) is clean. The biggest open question is whether Garmin's terms allow sending users' data to an LLM. Garmin has to answer that in writing.

2026 changed the picture:
- Garmin stopped taking new developer applications from about March 2026.
- It reopened on 21 Oct 2026 with three tiers: Personal, Starter and Enterprise.
- In Oct 2026 Garmin enforced its rule against passing data to services it hasn't approved. Intervals Pro shut down as a result.
- Garmin changed its sign-in flow, which broke the garth library. Garth is now deprecated.

## 1. Official Garmin Connect Developer Program

| Tier | Who / cost | APIs | Delivery | History | Users |
|---|---|---|---|---|---|
| Personal | Any individual, instant, free | Activity (JSON/.FIT), Health, Women's Health | Pull only | Not stated | Your own data only |
| Starter | Organisations apply; "virtually instant" approval (mixed reports in practice); free | + Training, Courses | Push only | None (data starts at connect) | Limited, reportedly 1,000 |
| Enterprise | $1,000 entry fee credited to per-monthly-active-user billing; billing starts 1 Apr 2027 | + Golf | Push or ping/pull | 1 month or more backfill | Unlimited |

- **Personal tier:** Garmin says it is "not intended for commercial applications serving multiple end users."
- **Auth:**
  - Business apps use OAuth 2.0 PKCE. OAuth 1.0a remains only for old connections.
  - Personal tier: a key that expires after 30 days to 1 year is exchanged for a 24-hour bearer token. There are no refresh tokens.
- **Data coverage:**
  - Available: daily summaries, sleep, HRV, stress, Body Battery, SpO2, VO2max, fitness age, weight, activities and FIT files.
  - Missing (per commenters): Training Readiness, Training Status and acute/chronic load.
  - Stripped: some proprietary fields are removed from FIT files delivered through the API.
- **AI terms:**
  - Starter applicants must disclose any AI or machine-learning platforms that will process the data.
  - The brand guidelines require attribution when the data feeds AI.
  - Passing data to third parties needs Garmin's written permission.
  - A reported ban on building an "AI model, AI system or AI generated knowledge base" is **not verified**.

## 2. Unofficial login (python-garminconnect, garth)
- **garth:** deprecated. Garmin's auth change broke its mobile login.
- **python-garminconnect (3.3k stars):**
  - It now has its own mobile sign-in, supports MFA, and uses a browser-impersonation workaround (curl_cffi).
  - Cloudflare TLS fingerprinting has been reported, and logins broke again in March 2026.
- **Coverage:** the widest of any route, including readiness, training status, workouts and calendar.
- **Hosted, multi-user use:** poor. You would hold users' passwords or sessions, MFA gets in the way, all logins come from one IP, it is against the terms, and it can break without warning. It is fine for a local, single-user tool.

## 3. Existing Garmin MCP servers
- **Unofficial login:** Taxuspt/garmin_mcp (~1.6k stars, 110+ tools), eddmann/garmin-connect-mcp, and Garmin Chat Connector (hosted; keeps your session on its server).
- **Official Personal API:** devnjw/garmin-mcp, indaco/garmin-personal-mcp, Mason-Levyy/garmin-personal-mcp, and tomkp/garmin-mcp (in the MCP Registry since 28 Nov 2026).
- **Official partner API:** Tredict ($49/yr) works with Claude.

## 4. Indirect routes
- **Strava: blocked.** The API terms in force since 1 Jun 2026:
  - §5.3 bans using Strava data in any AI application.
  - §5.16 bans running an MCP server that exposes the API.
  - Strava runs its own official, subscriber-only MCP connector.
- **intervals.icu:**
  - Open API: personal key, or OAuth for multi-user apps.
  - Garmin's terms are pushing it to block Garmin-sourced data from its API. Status after mid-October is unknown.
  - Verdict: high risk as a way to get Garmin data.
- **FIT files and bulk (GDPR) export:** complete, unstripped and compliant, but manual. Fine for a one-time history import.

## Recommendation
1. Apply for the Starter tier now. Disclose Claude/Anthropic as the AI processor and ask Garmin in writing whether users may query their own data through an LLM.
2. Build:
   - OAuth2 PKCE connect
   - a push webhook receiver
   - per-user storage
   - a remote MCP server
   - an optional FIT/bulk-export upload to fill in history
3. Meanwhile: a local MCP on the Personal API, where each user runs it with their own key, is compliant.
4. Avoid: unofficial login for anything hosted, Strava, and intervals.icu as a way to get Garmin data.

## Sources
- https://developer.garmin.com/gc-developer-program/overview
- https://developer.garmin.com/gc-developer-program/personal/personal-faq/
- https://www.dcrainmaker.com/2026/10/garmin-connect-api-revamps-connect-developer.html
- https://garminrumors.com/garmin-connect-developer-program-personal-starter-enterprise/
- https://developerportal.garmin.com/sites/default/files/OAuth2PKCE.pdf
- https://github.com/garmin/connect-personal-api-python
- https://developer.garmin.com/downloads/brand/Garmin-Developer-API-Brand-Guidelines.pdf
- https://garth.readthedocs.io/en/latest/
- https://github.com/cyberjunky/python-garminconnect
- https://github.com/Taxuspt/garmin_mcp
- https://www.strava.com/legal/api_policy
- https://www.intervals.icu/features/open-api/
- https://the5krunner.com/2026/10/22/garmin-personal-api/
