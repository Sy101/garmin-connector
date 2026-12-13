# Review of the Garmin extension v0.1.0 (2026-12-13)

Opus 5.5 and Gemini 4 Neon reviewed v0.1.0 separately. Both ran the tests, compared the endpoints with Garmin's reference client, and validated the manifest. **Neither found a blocker.** Fixes are in v0.2.0.

| # | Finding | Found by | Fix in v0.2.0 |
|---|---|---|---|
| 1 | `compact()` removed `null` values inside arrays. In Garmin data the array position tells you what each value is (e.g. `[timestamp, status, value]`), so values ended up in the wrong place. | O | Array items are now kept in place; only empty object fields are dropped. |
| 2 | Long date ranges were sent to Garmin in one request. Garmin's per-request limit is reported as 28/31 days by Gemini and as 366 days by tomkp; the sources conflict. | O, G | Ranges are split into 28-day requests and merged, up to 366 days. |
| 3 | Per-day time series (heart rate, sleep detail) were too large: 14 days was mostly cut off at the 80k-character limit. | O | Day limits are now per metric: 3 days for heart rate, sleep detail and SpO2; 7 for HRV detail; 14 for the rest. |
| 4 | One day without data (HTTP 404) failed the whole request. | G | A 404 now counts as "no data" for that day, and for heart rate zones. |
| 5 | Wording said "no other server sees it", which ignores that Claude/Anthropic processes the data. | O | The wording now says no server of ours is involved and the data goes from Garmin to Claude (Anthropic). Added `privacy_policies`. |
| 6 | There were no laps or heart rate/pace/power streams. | O, G | New tool `get_activity_samples` reads the activity FIT file with Garmin's `@garmin/fitsdk` and returns laps plus downsampled samples. |
| 7 | Endpoints without a dedicated tool were unreachable (activity types, weight goals, menstrual cycle, wellness activities). | O, G | Added `wellness_activities` as a metric. New tool `garmin_api_get` does a read-only GET limited to `/<name>-service/` paths. |
| 8 | Two calls made in parallel each exchanged the key for a token. | O, G | The in-flight token exchange is now shared. |
| 9 | When the retry after a 401 also failed, or on a 403, or on a non-JSON reply, the user saw a raw error. | O, G | These now show friendly messages; a second 401 shows the key fix-it steps. |
| 10 | Impossible dates such as `2026-02-30` were accepted; giving only `end_date` silently limited `list_activities` to 7 days. | O, G | Dates are now checked against the real calendar; `list_activities` passes the given dates through unchanged. |
| 11 | The manifest said Node >=18, but the MCP SDK needs Node 20+. | O, G | Changed to `>=20` and the build targets node20. |
| 12 | SETUP.md: installing could fail; after a key change the extension needs a restart; it works in Desktop only. | O, G | Added a second install route, the off/on restart after a key change, and a Desktop-only note. |
| 13 | README and `.mcpbignore` still named `index.js`. | O, G | Fixed. |

## Is this the best approach?
Both reviewers said to **keep the local `.mcpb` with the Personal API**:
- free and private
- no server and no Garmin approval needed
- scales to many people, each using their own key

The alternatives:
- **Paid hosted connectors (Tredict about $49/yr, Runalyze Premium):** if he wants training-load metrics or phone access, these are the easiest option.
- **Existing open-source Personal API servers:** either harder to install (`npx`/`uvx` plus hand-edited JSON), or shipped as an unsigned binary from a single maintainer.
- **Unofficial password-login servers:** not recommended.

## Still unverified
- Real Garmin responses: the field names, response sizes, the actual range limits, and what Garmin returns for a day without data.
- The exact Claude Desktop install and permission dialogs.
- Garmin's key-creation terms about use with AI.
