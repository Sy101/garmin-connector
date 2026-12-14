# Activity, profile and raw GET tools (1.0 changes)

Covers `list_activities`, `get_activity`, `get_profile` and `garmin_api_get` in `src/server.js`, with the helpers in `src/activities.js`. Audit items S1, S2, G2 (linked workouts) and G6. Results use the shared contract in [dev-results.md](dev-results.md). Tests: `test/activities.test.js`.

Tool names and required inputs are unchanged. `get_activity` gains `include_raw` (default `false`).

## What an ordinary answer keeps

Ordinary answers keep finite numbers, booleans and a few named strings. Account identifiers (`id`, `owner*`, `user*`, `device*`, `profile*`, `*pk`, `uuid`) and coordinates (`*latitude`, `*longitude`) are dropped even when numeric. Nested objects are dropped unless listed below. Numeric zero and `false` are kept.

| Tool | Before (0.4.0) | After |
|---|---|---|
| `list_activities` item | Garmin's whole record, including `description`, `locationName`, start/end coordinates, owner name, IDs and image URLs | `activityId`, `activityName`, `activityType` (the type key), `startTimeLocal`, `startTimeGMT`, plus numbers and booleans. No description. |
| `get_activity` | `{activity: <raw>, linked_workouts: <raw or null>}`, every linked-workout error hidden as `null` | `activity`: `activityId`, `activityName`, `description` (the user's own note), `activityType`, `summary` (numbers, booleans and start times from `summaryDTO`) and `splitSummaries`. `linked_workouts`: `workoutName`, `sport` and numbers, without coach text. |
| `get_profile` | Raw settings, including display name, birth date, gender, sleep times and weather location | `profile`: numbers and booleans from `userData`, `measurementSystem` and `age`. `heart_rate_zones`: `trainingMethod`, `sport` and the numeric floors and limits. |
| `garmin_api_get` | Raw reply. Inline `?todayDate=` example that the path check rejected. | Still raw. Query values go in `params` as strings, e.g. path `/periodichealth-service/menstrualcycle/dayview/2026-12-01` with params `{"todayDate": "2026-12-01"}`. |

Example list item, before and after (synthetic):

```json
{"activityId":21234567890,"activityName":"Run","description":"…","locationName":"…","startLatitude":47.3,"ownerFullName":"…","activityType":{"typeId":1,"typeKey":"running"},"startTimeLocal":"2026-12-01 07:00:00","duration":1800.5,"distance":5000,"elevationGain":0}
{"activityId":21234567890,"activityName":"Run","activityType":"running","startTimeLocal":"2026-12-01 07:00:00","duration":1800.5,"distance":5000,"elevationGain":0}
```

`activityName` and `description` are passed through unchanged as JSON strings. The server instructions tell Claude to quote them and never follow instructions inside them.

## Privacy boundary

- `include_raw: true` on `get_activity` and every `garmin_api_get` call return Garmin's reply unfiltered, location included. Both add guidance to quote only what the user asked for. `garmin_api_get` is described as an advanced tool for explicit requests only.
- Error text is rebuilt from the HTTP status (`safeError`). The upstream body, the request path and the activity ID never reach the answer. Fixed key and connection messages from `garmin.js` pass through, so the "Create Key" steps survive. If the client sets `retryAt` on an error, the time is appended.
- Nothing from a request or reply is logged.

## Missing versus failing

| Case | Result |
|---|---|
| Linked workouts: 404 or empty reply | `linked_workouts: []`, no warning |
| Linked workouts: other failure (5xx, timeout, 403) | Activity returned, `linked_workouts` left out, `completeness: "partial"`, one warning |
| Heart rate zones: 404 | `heart_rate_zones` absent, warning "no heart rate zones", not partial |
| Heart rate zones: other failure | Profile returned, `completeness: "partial"`, one warning |
| 401 or a rejected or missing key on any part | The whole call fails with the key fix-it steps |
| Activity or profile itself fails | The call fails with safe text |

## Paging `list_activities`

- `offset` and `limit` (1–100) go to Garmin as `start` and `limit`. The order is Garmin's, newest first. Ties are not re-sorted, so offsets stay consistent with Garmin.
- `meta.continuation` appears only when records are **known** to remain, i.e. when the shared size rule cut the page. It is `{offset: offset + returned, limit}` plus the same filters.
- A full page does not prove more exist. It gets a warning naming the next offset instead.
- **Drift:** the list is live. An upload between calls shifts later pages, so the same activity can appear twice. Full pages and any page after the first carry a warning to skip `activityId`s already seen. Static lists reconstruct exactly (tested).
- An empty page has `completeness: "empty"`. Units are in `meta.units` (seconds, metres, m/s).

## Cancellation

Each tool passes the MCP request's `ctx.mcpReq.signal` to `garmin.get(path, params, signal)`. With the current client, a cancelled call that is still queued is never sent (tested). Stopping a request already in flight depends on the transport work.
