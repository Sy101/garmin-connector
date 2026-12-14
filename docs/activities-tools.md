# Activity, profile and raw GET tools (1.0 changes)

Covers `list_activities`, `get_activity`, `get_profile` and `garmin_api_get` in `src/server.js`, with the helpers in `src/activities.js`. Audit items S1, S2, G2 (linked workouts) and G6. Results use the shared contract in [dev-results.md](dev-results.md). Tests: `test/activities.test.js`.

Tool names and required inputs are unchanged. `get_activity` and `garmin_api_get` gain `include_raw` (default `false`).

## Account identity (one rule)

`IDENTITY_KEY` in `src/activities.js` is the single rule for the account owner's identity. It covers `owner…` (a camelCase boundary, so `ownerless` is not matched) and `userId`, `userPK`, `userNumber`, `userProfileId`, `userProfilePK` and `userProfileNumber`. It also covers `userName`, `userDisplayName`, `userFullName`, `profileId`, `displayName`, `fullName`, `firstName`, `lastName`, `nickname`, `email`, `e-mail`, `emailAddress` and `userEmail`, plus `profileImage…` and `userProfileImage…`. Keys are matched exactly and case-sensitively, so real data such as `displayNameOfCourse`, `nicknameCount` or `userMaxHeartRate` is kept.

`stripIdentity` removes these keys at any depth. It applies to the following:
- `get_activity` with `include_raw: true`, for the activity and its linked workouts;
- `garmin_api_get` by default.

The ordinary list and activity summaries never contained these fields (the allowlist below), which tests confirm. An array entry that held only identity stays as `null` (the shared compaction keeps array positions).

`garmin_api_get` with `include_raw: true` is the one explicit exception: it returns Garmin's reply untouched, identity included.

`get_profile` returns none of these fields. It gives numbers and booleans from `userData`, `measurementSystem` and `age`. Its zones drop `userProfilePK`. Display name, profile id and image URLs are not returned; none of them is needed for training questions.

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

- `include_raw: true` on `get_activity` and every `garmin_api_get` call return Garmin's reply without minimization, location included. Identity is dropped except for `garmin_api_get` with `include_raw`. Both raw paths tell Claude to quote only what the user asked for. `garmin_api_get` is described as an advanced tool for explicit requests only.
- Error text is rebuilt by `safeError`, so the upstream body, the request path and the activity ID never reach the answer.
  - With the transport client, our own fixed text is chosen by the error's own `code`.
  - Every `*_key` code gives the matching key problem plus the "Create Key" steps.
  - `busy`, `timeout`, `offline`, `too_large` and `cancelled` each have their own text.
  - Other codes (`not_shared`, `no_data`, `http`, `bad_reply`) are explained from the HTTP status.
  - Without a `code` (the old client), a few fixed messages pass through unchanged and the rest are rebuilt from the status.
  - Only a rebuilt error gets the `retryAt` time appended ("Try again after …"). `code` and `retryAt` are kept on it.
- Nothing from a request or reply is logged.

## Missing versus failing

| Case | Result |
|---|---|
**Rule:** for an optional part, a 404 and an empty reply (no body, `{}`, `[]`) mean the same: none. For a main object (the activity, the profile settings), an empty reply is an error.

| Case | Result |
|---|---|
| Linked workouts: 404 or empty reply, including `{}` or a list of only empty entries | `linked_workouts: []`, no warning (most activities have none) |
| Linked workouts: other failure (5xx, timeout, offline, busy, too large, 403) | Activity returned, `linked_workouts` left out, `completeness: "partial"`, one warning (with the retry time for busy) |
| Heart rate zones: 404 or empty reply (204, `{}`, `[]`) | `heart_rate_zones` absent, warning "no heart rate zones", not partial |
| Heart rate zones: other failure | Profile returned, `completeness: "partial"`, one warning |
| Any key problem (`*_key` code, 401, or the old client's key messages) on any part | The whole call fails with the key fix-it steps |
| Cancelled (`cancelled`, or the old client's "Skipped") on any part | The whole call fails as cancelled |
| Activity or profile itself fails, or replies empty | The call fails with safe text |

## Paging `list_activities`

- `offset` and `limit` (1–100) go to Garmin as `start` and `limit`. The order is Garmin's, newest first. Ties are not re-sorted, so offsets stay consistent with Garmin.
- A full page (`limit` records) carries `meta.continuation` `{offset: offset + limit, limit}` plus the same filters, and `completeness: "partial"`. The warning says older activities may follow and the next page may be empty. It names no offset.
- When the shared size rule cuts the page, it replaces that continuation with `{offset: offset + returned, limit}`, so a reply has exactly one next offset.
- A page shorter than `limit` has no continuation. A walk that follows only `meta.continuation` returns every activity once, in order. When the total is an exact multiple of `limit`, it ends on an empty page.
- `activity_type` must be a non-empty key without spaces.
- **Drift:** the list is live. An upload between calls shifts later pages, so the same activity can appear twice. Full pages and any page after the first carry a warning to skip `activityId`s already seen. Static lists reconstruct exactly (tested).
- An empty page has `completeness: "empty"`. Units are in `meta.units` (seconds, metres, m/s).

## Cancellation

Each tool passes the MCP request's `ctx.mcpReq.signal` to `garmin.get(path, params, signal)`. With the current client, a cancelled call that is still queued is never sent (tested). Stopping a request already in flight depends on the transport work.
