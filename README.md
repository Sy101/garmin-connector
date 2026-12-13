# Garmin Connector

A Claude Desktop extension (`.mcpb`) that lets Claude read your own Garmin Connect data: activities, sleep, HRV, Body Battery, stress, heart rate, VO2 max, weight and more.
- It uses Garmin's official **Personal API**.
- Each person installs it on their own computer and pastes their own Garmin key.
- No server of ours is involved: the data goes from Garmin to that person's Claude (Anthropic).

**Users:** follow [docs/SETUP.md](docs/SETUP.md).

## Develop

```sh
npm install
npm test      # builds server/index.mjs and runs the end-to-end tests against a fake Garmin API
npm run pack  # tests, validates manifest.json, writes dist/garmin-connector.mcpb
```

- `src/garmin.js`: Personal API client. It swaps the key for a 24-hour token, kept in memory only.
- `src/server.js`: the MCP server, with six read-only tools. Activity files (FIT) are read with Garmin's `@garmin/fitsdk`.
- `manifest.json`: the extension manifest. It asks for the key at install, stored by Claude Desktop as a sensitive setting.

## Background
- The research, the hosted multi-user plan, and its reviews are in [docs/](docs/).
- The hosted plan ([docs/PLAN.md](docs/PLAN.md)) is on hold, because this local extension needs no Garmin approval and no server.
- TrainingPeaks is not included: its partner API is closed to new partners.
