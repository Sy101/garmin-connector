# Research: Getting TrainingPeaks data to Claude for a single user (2026-12-13)

_Opus 5.5 research agent. Builds on 02-trainingpeaks.md._

## Bottom line
There are two ways within TP's terms. Both need TP Premium:
- **iCal calendar feed:** upcoming planned workouts.
- **Manual Data Export (CSV) saved to a folder:** TSS, IF, comments and metrics. We compute CTL/ATL/TSB from it.

Completed workouts are already covered by the Garmin extension. Nothing gives full, fresh TP data without breaking TP's terms.

## Key facts
- **TP access:** no personal API, MCP server or "connect to AI" feature. The Partner API takes no new partners.
- **Ownership:** Garmin bought TrainingPeaks on 22 July 2026. No change to data access has been announced.
- **TP Data Export:**
  - Contents: a zip of FIT files, a workouts CSV and a metrics CSV.
  - Workouts CSV columns (per a third-party source, not verified) include WorkoutDescription, PlannedDuration, TSS, IF and CoachComments.
  - Manual, up to 12 months, Premium.
- **iCal feed:** title, sport, coach description, and planned/actual time, distance and pace. Probably no interval structure. Planned TSS is disputed.
- **Garmin Personal API:** 28 read-only endpoints, with no calendar-service or workout-service. So we **cannot** read upcoming TP workouts that TP pushes to the Garmin calendar. After a workout is done, `/activity-service/activity/{id}/workouts` returns the steps that were performed (we already call it).
- **intervals.icu:**
  - It imports TP plans through the same iCal feed, so it adds nothing for TP.
  - Its developer said Garmin-sourced data will "likely" be blocked from its API (not confirmed as in force).
- **Not available:** no Dropbox or other automatic export from TP.
- **Cookie-based tools:** they break TP's terms (no automated access, no reverse engineering) and TP can close the account. Not recommended.

## Ranked options

| # | Option | User effort | Data | TP terms | Premium | Freshness |
|---|---|---|---|---|---|---|
| 1 | Garmin Personal API (built) | none | Completed workouts, performed workout steps, HR zones | OK | no | live |
| 2 | TP iCal link pasted into the extension | 2 min, once | Plans 5 days back to 14 days ahead: title, notes, planned time/distance | OK | yes | live |
| 3 | TP export to a folder the extension reads | ~3 min per export | TSS, IF, comments, planned vs actual, metrics; computed CTL/ATL/TSB | OK | yes | as of last export |
| 4 | TP export uploaded to a Claude Project | ~3 min per export | Same as 3 | OK | yes | stale; nothing to build |
| 5 | intervals.icu bridge | new account | TP plans through the feed only | OK | yes | Garmin block risk |
| 6 | Cookie tools | moderate | nearly everything | **breaks terms** | partly | live |
| 7 | TP Partner API | — | full | OK | — | closed |

## What to build (#2 and #3)
1. **Manifest `user_config`:** `tp_ics_url` (sensitive) and `tp_export_dir` (directory).
2. **`tp_planned_workouts`:** fetch and parse the ICS feed (about 20 lines, no dependency).
3. **`tp_workouts`:** parse the newest workouts CSV, handling quoted fields.
4. **`tp_training_load`:**
   - Sum TSS per day.
   - CTL is the 42-day exponentially weighted average; ATL is the 7-day one.
   - TSB is yesterday's CTL minus yesterday's ATL.
   - Report how old the export is.
5. **`tp_metrics`:** read the metrics CSV.
6. **Before coding:** get one real export and one real feed event from the user. The column names are unverified.

## Sources
- https://bicycleretailer.com/industry-news/2026/07/22/garmin-acquires-trainingpeaks-trainheroic-platforms
- https://developer.garmin.com/gc-developer-program/personal/swagger-docs/
- https://help.trainingpeaks.com/hc/en-us/articles/204070854
- https://forum.intervals.icu/t/workout-sync-from-trainingpeaks/3681
- https://www.intervals.icu/api-terms/
- https://the5krunner.com/2026/10/14/garmin-api-intervals-third-party-apps/
- https://www.alancouzens.com/blog/data_wrangling_with_pandas.html
- https://www.trainingpeaks.com/terms-of-use
