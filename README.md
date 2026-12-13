# Garmin & TrainingPeaks for Claude

Two Claude Desktop extensions (`.mcpb`) that let Claude read your own training data. Each person installs them on their own computer. There is no server of ours in between: when you ask Claude something, the data goes to Claude (Anthropic) to answer you.

## Download

| Extension | What Claude can see | Download | Setup guide |
|---|---|---|---|
| **Garmin Connect** | Activities, laps, heart rate and pace over a workout, sleep, HRV, Body Battery, stress, VO2 max, weight and more. Uses Garmin's official Personal API; you paste your own key. | **[⬇ garmin-connector.mcpb](https://github.com/Sy101/garmin-connector/releases/latest/download/garmin-connector.mcpb)** | [5 minutes](docs/SETUP.md) |
| **TrainingPeaks** (Premium) | Planned workouts with coach notes (live, through your calendar link), plus workout history with TSS, IF and comments, fitness/fatigue/form and metrics (from your TrainingPeaks export). | **[⬇ trainingpeaks.mcpb](https://github.com/Sy101/garmin-connector/releases/latest/download/trainingpeaks.mcpb)** | [5 minutes](docs/SETUP-TRAININGPEAKS.md) |

Both need the Claude Desktop app for Mac or Windows. The download links always give the latest version.

## Develop

```sh
npm install
npm test      # builds both servers and runs the end-to-end tests (fake Garmin API, fake calendar feed, temp export folder)
npm run pack  # tests, validates both manifests, writes dist/garmin-connector.mcpb and dist/trainingpeaks.mcpb
```

**To release:**
1. Bump `version` in the manifest and server of the extension that changed (`manifest.json` + `src/server.js`, or `trainingpeaks/manifest.json` + `src/trainingpeaks.js`).
2. Run `npm run pack`.
3. Run `gh release create vX.Y.Z dist/garmin-connector.mcpb dist/trainingpeaks.mcpb`.

Every release must include **both** files, because each download link points at the latest release.

**Code:**
- `src/garmin.js`: Garmin Personal API client. It swaps the key for a 24-hour token, kept in memory only.
- `src/server.js`: the Garmin MCP server (six read-only tools). Activity files (FIT) are read with Garmin's `@garmin/fitsdk`.
- `src/trainingpeaks.js`: the TrainingPeaks MCP server (four read-only tools):
  - The iCal feed is parsed for planned workouts.
  - TrainingPeaks' own export files (`WorkoutExport-*`, `MetricsExport-*`) are read from the export folder, Downloads by default. Several exports are merged, with the newest winning per day.
  - CTL/ATL/TSB are computed from TSS.
- `src/shared.js`: helpers both servers use.
- `manifest.json` and `trainingpeaks/manifest.json`: the extension manifests. Secrets are stored by Claude Desktop as sensitive settings.

## Background
- The research, the hosted multi-user plan and its reviews are in [docs/](docs/).
- The hosted plan ([docs/PLAN.md](docs/PLAN.md)) is on hold, because local extensions need no partner approval and no server.
- TrainingPeaks has no API for individuals: its partner API is closed to new partners. The TrainingPeaks extension therefore uses the Premium calendar link and Export Data (see [docs/research/04-trainingpeaks-single-user.md](docs/research/04-trainingpeaks-single-user.md)).
