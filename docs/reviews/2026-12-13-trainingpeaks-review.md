# Review of the TrainingPeaks extension v0.3.0 (2026-12-13)

Opus 5.5 and Gemini 4 Neon reviewed v0.3.0 separately. Both ran the tests and validated the manifest. Fixes are in v0.3.1.

**Checked against real TrainingPeaks exports (Opus: 9+ files on GitHub; Gemini: Alan Couzens' exports) and found correct:**
- Workouts file: `workouts.csv` has 45 columns. Dates are in `WorkoutDay`, in ISO format, and there is a single `TSS` column (no `PlannedTSS`). Rows for planned-only workouts have an empty TSS.
- Metrics file: `metrics.csv` is `"Timestamp","Type","Value"`.
- File names: exports arrive as `WorkoutExport-*.zip`, `MetricsExport-*.zip` and `WorkoutFileExport-*.zip`.
- Calendar feed: SUMMARY is "Sport: Title" and DESCRIPTION holds the coach's text plus planned time and distance. There is no TSS and no interval structure.
- Fitness maths: CTL/ATL with the 1/42 and 1/7 steps, and form = yesterday's CTL − ATL, match TrainingPeaks' published formula (help article 204071764).

| # | Severity | Found by | Finding | Fix in v0.3.1 |
|---|---|---|---|---|
| 1 | Blocker | O, G | Claude Desktop doesn't fill in `${HOME}` in a `user_config` default (mcpb#251), so the folder arrived as the literal text `${HOME}/Downloads`. | Removed the manifest default. The server falls back to `homedir()/Downloads` when the setting is empty or contains `${`. |
| 2 | Major | O, G | Every day after the export date counted as TSS 0, which looked like a taper. | Training load now stops at the newest export's date and adds a note if a later end date is asked for. |
| 3 | Major | O, G | The newest export replaced the older ones, so a short re-export wiped out the history. | All exports are merged: for each day, rows come from the newest export that covers it. |
| 4 | Major | O, G | It read every CSV/ZIP in Downloads (privacy and speed), followed links, allowed 300 MB files, and matched columns loosely. | Only `WorkoutExport-*`, `MetricsExport-*`, `workouts*.csv` and `metrics*.csv` are opened, never `WorkoutFileExport-*`. Files are checked with `lstat` (no links), capped at 50 MB, and the cache is evicted. Workouts must have `WorkoutDay`; metrics must have exactly `Timestamp,Type,Value`. |
| 5 | Major | O | Results were close to the size limit, with 45 columns and long decimals. | Zone columns are left out unless `include_zones` is set, numbers are rounded to 2 decimals, and the limit is 30 by default and 100 at most. |
| 6 | Major | O | A reset calendar link returns HTTP 400 "Invalid key", which showed as "try again later". | A 400 is now treated as a bad link and gives the fix-it steps. |
| 7 | Major | G | The calendar parser had gaps: VALARM blocks overwrote the description, a colon inside a quoted TZID broke parsing, and start times were dropped. | Nested components are ignored, the property/value split is quote-aware, and timed events now include `time`. |
| 8 | Major | O, G | Macs may ask permission before Claude can read Downloads. | Added to the guide and to the error message (System Settings → Privacy & Security → Files and Folders). |
| 9 | Minor | O, G | Metrics were cut to 500 rows without sorting first. | Sorted newest first; `available_types` added. |
| 10 | Minor | G | A quote in the middle of a field started quoted mode; the BOM was a literal character; `Date.parse` guessed at D/M vs M/D. | Quotes only open at the start of a field, the BOM is written as `﻿`, and only ISO dates are accepted, as TrainingPeaks uses. |
| 11 | Minor | G | The training-load loop had no cap. | Capped at about 1,500 days. |
| 12 | Minor | O, G | Guide: the menus are reached by clicking your name; the export options are named Workout Summary and Custom Metrics (skip Workout Files); the calendar lags up to a day. | Guide and manifest updated. |
| 13 | Minor | O | Tests used made-up file names. | Tests now use real names, quoted headers, a composite Body Battery value, a reset link, the placeholder folder, merging, VALARM and a quoted TZID. |

**Not changed:**
- Gemini's suggestion to use `1 − e^(−1/42)`. TrainingPeaks documents the 1/42 form, and Opus checked it.
- Support for semicolon-separated CSVs re-saved in Excel. TrainingPeaks exports use commas.

## Is this the best approach?
Both reviewers said **yes** for a Premium athlete who wants to stay within TrainingPeaks' terms:
- Garmin's purchase of TrainingPeaks (July 2026) has opened no API.
- TrainingPeaks has no AI or MCP feature for athletes.
- Cookie-based tools break TrainingPeaks' terms.
- **intervals.icu** has an official Claude connector ($4/month, works on web and phone too). But it reads TrainingPeaks plans through the same calendar feed, so no TSS or structure, and its Garmin data may be blocked. It's worth mentioning as an option, not worth building on.

Both also said to **keep it separate** from the Garmin extension, so people with Wahoo, Coros and other devices can install it on its own.

## Still unverified
- A real calendar feed from the user's account; the exact DTSTART form of timed events.
- A real export from the user's account.
- The macOS permission prompt.
- Whether exporting needs Premium; TrainingPeaks' own pages disagree.
