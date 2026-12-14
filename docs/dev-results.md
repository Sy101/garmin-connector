# Tool result contract (developers)

How tool bodies return answers through `src/shared.js`. Covers audit S1 (oversized results) and the shared part of S2 (safe errors). Tests: `test/shared.test.js` (unit) and `test/shared-stdio.test.js` (built Garmin server over stdio).

## API

```js
run(fn, defaults = {})            // -> MCP tool result
result(data, meta = {}, paging = {})  // branded return value for fn
COMPLETENESS                      // the allowed meta.completeness values
```

- **Plain return still works.** `run(() => value)` sends `{"today","data"}` exactly as before, unless the answer has to be cut to fit (then `meta` appears, see below).
- **`result(data, meta)`** adds `meta`, merged shallowly over `defaults` (`result` wins). Send `meta` only when there is something to say. JSON shape: `{"today":"YYYY-MM-DD","data":…,"meta":{…}}`.
- **`paging.next(n)`** returns the tool's input fields that fetch what follows the first `n` whole records, e.g. `(n) => ({ offset: offset + n, limit })`. It must be pure, because `run` calls it several times. **`paging.list`** names a field of `data` to page instead of `data` itself (e.g. `'samples'`). The rest of the object is kept.

## meta fields

All optional. Extra fields are allowed and passed through.

| Field | Meaning |
|---|---|
| `source` | e.g. `garmin`, `trainingpeaks_calendar`, `trainingpeaks_export` |
| `requested` / `observed` | `{start, end}` as `YYYY-MM-DD`: the period asked for and the period the data actually covers |
| `units` | e.g. `{ "distance": "m", "speed": "m/s" }` |
| `completeness` | one of `complete`, `empty`, `partial`, `unsupported`, `stale`, `unavailable`, `invalid_input`. Checked after merging with `defaults`; any other value is a programming error and gives the generic error. |
| `missing_dates` | `["YYYY-MM-DD", …]` days in the requested period with no data |
| `missing_windows` | `[{start, end, …}]` spans without data |
| `warnings` | array of short user-facing strings; any other shape gives the generic error |
| `continuation` | the input fields for the next call, e.g. `{"offset":40}` or `{"start_date":…, "end_date":…}` |
| `returned` | set by `run` when it cuts: `{count, total}` whole units sent of those it had |

## Size rule (80,000 characters, whole JSON)

`run` measures the full text, `today` and `meta` included. If it is too long, `run` **never slices JSON**:

1. **Arrays** (or `data[paging.list]`) are cut to the longest prefix of whole records that fits. `meta.returned`, `completeness: "partial"` and a warning are added. `continuation` comes from `paging.next(n)`. Without `next` there is no continuation, only the warning, so tools that can page should pass `next`.
2. **Day series**, i.e. objects whose keys are all real calendar dates (`2026-02-30` does not count), are cut on whole days in date order. Without `next`, the continuation is `{start_date: day after last sent, end_date: meta.requested.end ?? last day in data}`, and it is left out if that would run backwards. `missing_dates` and `missing_windows` are trimmed to the days actually sent. `observed.end` is clipped to the last day sent, and `observed` is removed if no observed day was sent.
3. **The full set, with size notes and without paging fields, is tried first.** Only if it does not fit is a shorter page searched for.
4. **One record or day too big to send** is replaced in place by `{"_omitted":"too_large","chars":N,"keys":[…]|"length":N}`. Paging still moves forward and array positions stay intact.
5. **Anything else** (one big object such as `garmin_api_get`, or a paged inner list whose sibling fields are too big) becomes that same size note as `data`. All caller `meta` is kept, `completeness` becomes `partial` unless already stronger, and a narrowing warning is added. A caller's `continuation` is removed, because it no longer matches what was sent.
6. If not even that fits beside `meta` (e.g. huge `missing_dates`), the answer is an explicit error, `isError: true`, saying it is too large to send even in part. Metadata is never dropped silently.

`completeness` becomes `partial` when it was unset, `complete` or `empty`. A stronger value such as `stale` is kept, and the warning is added to it.

**Compaction** still drops `null` and `""` fields and empty objects, and keeps `0`, `false` and array positions. **New:** a `YYYY-MM-DD` key whose value is empty stays as `null`, so a day without data shows as a gap (G2).

## Errors

- `UserError` (and `GarminError`) text is shown as-is with `isError: true`, if it is at most 2,000 characters. A longer one gives the fixed generic message. **Use it only for trusted static text.** Never put upstream bodies, paths, filenames, column headers or user content in it.
- Any other exception gives `isError: true` with a fixed message. Nothing from the error reaches stderr, not its message, stack, name or code. Only one fixed line is logged.

## Call sites for other owners

Not changed here. The entrypoints belong to other owners.

| Where (baseline `6dd3e8b`) | Issue | Suggested owner |
|---|---|---|
| `src/garmin.js:92` | `GarminError` includes the raw upstream body and path (S2) | Garmin client (G3) |
| `src/garmin.js:89-90,103` | Messages include the request path. Activity IDs and dates are not secret, but the text is dynamic. | Garmin client |
| `src/trainingpeaks.js:105` | `UserError` lists the export's column headers | TrainingPeaks (T4) |
| `src/trainingpeaks.js:227,246` | `UserError` includes the full `EXPORT_DIR` path (S2) | TrainingPeaks (U1/T6) |
| `src/trainingpeaks.js:244,263` | Export results include file names in `data` (`files`) | TrainingPeaks (T6) |
| `src/server.js:88` | `linked_workouts` swallows every error as `null` (G2) | Garmin (G2) |
| `src/server.js` `list_activities` | Should return `result(list, meta, { next: (n) => ({ offset: offset + n, limit }) })` | Garmin |
| `src/server.js` `get_activity_samples` | Should page `samples` with `paging.list` and a resumable input, or cap `points` | Garmin (G4) |
| `src/server.js` `get_health_data` range metrics | Multi-chunk mixed results are keyed `"start/end"`, not by day, so they get the size note rather than day paging (G2) | Garmin (G2) |
| `src/trainingpeaks.js` `tp_workouts`, `tp_metrics` | No cursor (T6). Pass `paging.next` once they have one. | TrainingPeaks |

The test client `test/mcp-client.js` now decodes stdout as a UTF-8 stream. Before this change it decoded each chunk separately, which corrupted characters split across chunks (part of R3).
