# Garmin Connector 1.0 release plan

**Decision draft · 14 December 2026 · baseline `0dff30f`**

[Audit and reproduction notes](reviews/2026-12-14-v1-audit.md) · [Copy the current-version test prompt](TEST-CURRENT-ON-DEVICE.md) · [Earlier hosted proposal, on hold](PLAN.md)

**Ship two independent, read-only Claude Desktop extensions.** Lead with Garmin. Make TrainingPeaks optional and useful with just a calendar link. An athlete should be able to ask “What was planned, what did I actually do, and what changed this week?” without downloading another file for every comparison. Reserve exports for questions that actually need TrainingPeaks history.

**Fix misleading answers first.** An old file saved today can produce weeks of fictional rest. Large results can look successful while losing the end of a series. The current test suite passes despite these failures. Treat either as a reason to hold the affected release.

## What success looks like

| Athlete's question | Minimum work for Claude | What the athlete should get |
|---|---|---|
| Is it working? | One status call per installed extension | Which sources work, which are optional, and one specific fix per problem. No account details. |
| How did my last seven days compare with the previous seven? | One Garmin summary call | Comparable local dates, units, counts of contributing days, and gaps. No invented scores. |
| How did my intervals go? | List, select one recording, inspect laps and samples | Elapsed and timer time clearly labelled, first and last usable points, missing sensors explained. |
| What's coming up and how did yesterday go? | Read the calendar and Garmin activities independently | Planned and recorded work side by side, including unmatched sessions and the calendar delay. No exports required. |
| How has my form changed? | Read the workout summary export | Locally calculated estimates, last supported day and uncertainty. One export instruction if a newer result is needed. |
| What did my coach say last month? | Read the relevant export with comments enabled | Only requested comments, with source and coverage. No inference from a blank comment or absent file. |

These are proposed targets. Measure time to first successful answer, the number of tool calls and whether the user had to correct the answer. Verify the journeys with Garmin alone, TrainingPeaks alone and both installed.

## TrainingPeaks decision

The best way to reduce repeated work is to separate **live completed activities**, **near-term plans** and **historical TrainingPeaks data**. Keep the two processes independent. Give Claude routing instructions in both servers and example questions in both guides. Neither server should need the other's credentials, installation or filesystem.

| Route | What it buys | 1.0 decision |
|---|---|---|
| [Garmin Personal API](https://developer.garmin.com/gc-developer-program/personal/personal-faq/) and [official client](https://github.com/garmin/connect-personal-api-python) | The athlete's synced activities, recordings and available wellness data. Some completed activities have a linked workout. | Use for actuals and recent recovery data. Do not infer unrecorded TrainingPeaks sessions, coach feedback, a future schedule or TSS from Garmin. |
| [TrainingPeaks calendar](https://help.trainingpeaks.com/hc/en-us/articles/204072184-Sync-your-calendar) | Premium subscription feed for workouts and events. About five days back and fourteen ahead. Changes can take 24 hours. | One-time opt-in. Show the expected window and retrieval time. A refresh cannot guarantee new upstream data. |
| [TrainingPeaks Data Export](https://help.trainingpeaks.com/hc/en-us/articles/204985370-Data-Export) | Workout Summary and Custom Metrics are separate downloads, each covering at most 12 months per request. | User initiates the download. Detect, validate and merge on the next relevant call. Only recommend the file required. Verify Basic eligibility before promising it. |
| [Garmin AutoSync](https://help.trainingpeaks.com/hc/en-us/articles/204070864-Garmin-Connect-AutoSync-FAQ-and-tips-activities-workouts-and-daily-health-metrics) | Activities and eligible daily data go into TrainingPeaks. Future structured workouts go to Garmin on a rolling 15-day window. | Optional for athletes who already use it. Device sync does not establish read access to Garmin's future schedule or TrainingPeaks history. No reconnect step. |
| [TrainingPeaks API](https://help.trainingpeaks.com/hc/en-us/articles/234441128-TrainingPeaks-API) and [partner intake](https://api.trainingpeaks.com/request-access) | Approved partners only. Personal use is excluded and intake is paused at review time. | Recheck at release. Revisit direct sync only if access, permitted uses, field coverage and consent are documented. |
| Browser automation, private web interfaces or an intermediary | Extra account access and a dependency on changing behavior. [TrainingPeaks terms](https://www.trainingpeaks.com/static-files/trainingpeaks-terms-of-use/2026-07/trainingpeaks-terms-of-use.pdf) restrict automated access to the site. | Exclude. An intermediary that consumes the same calendar cannot supply a richer history. |

### The routine after setup

1. **Start small.** Install Garmin for recorded training. Offer the TrainingPeaks calendar for upcoming sessions. Skip all export steps until someone asks for historical plans, scores, comments or custom metrics. Allow export-only use as well.
2. **Compare carefully.** Use linked evidence when available. Otherwise compare local day, sport and compatible time or duration. Disclose likely matches. For doubles, multisport, timezone uncertainty or differing titles, display candidates separately. Never total the same activity from two sources. Outside the feed window, ask for history only if needed.
3. **Refresh only the missing source.** For a score history, suggest an initial Workout Summary with enough earlier weeks for the calculation. For an update, suggest an overlapping range from the last reliable day through today. For mood or soreness ask for Custom Metrics only. Never require Workout Files. Show an actionable prompt only when the answer depends on missing coverage.
4. **Detect the new file on demand.** Prefer one dedicated folder per athlete. Provide a documented transition for existing Downloads users. Re-check files on the next call and report whether coverage advanced. Avoid a daemon, recurring task, database or a new cloud account.
5. **Handle gaps honestly.** For example, “Your TrainingPeaks scores end on Thursday. Garmin shows two rides since then. I can compare their duration now. For updated form, export Workout Summary through today.” Keep scores and the Garmin activity summary separate.

**Short feasibility check before building extra automation.** With permission, verify on-device which fields actually appear in the feed, which dates and athlete identifiers are authoritative in exports, and which packaging variants the browser produces. Record only field names and findings. Check [Garmin's published API](https://developer.garmin.com/gc-developer-program/personal/swagger-docs/) for a documented way to retrieve future workouts. If present, compare a moved structured session, a free-text session and a rest day against the calendar. Adopt only as an optional supplement if scope and freshness are demonstrably better. Otherwise close the experiment and keep the calendar. No Garmin-derived score in the TrainingPeaks curve, even when correlated.

## Delivery sequence

Estimates are planning ranges for one engineer familiar with the project. They include automated tests and docs, exclude external waiting time, and should be revisited after the first milestone. IDs map to the [audit](reviews/2026-12-14-v1-audit.md). P0 blocks release. P1 completes the intended experience. Cut optional P1 features before weakening a correctness gate.

| Milestone | Work in order | Exit condition | Engineer-days |
|---|---|---|---|
| 0 · Reproduce | Start the distribution and terms review (R1). Run the device prompt where authorized, confirm API and export assumptions, capture synthetic regression cases and performance fixtures. | Reproductions fail against the baseline as expected. Unknowns have explicit fallbacks. | 2–3 |
| 1 · Reliable answers | Shared result format and errors, Garmin defaults, missing dates, data minimization and input limits (S1–S3, G1–G3). | Every success parses. All omitted coverage is described. Default calls work and logs pass redaction checks. | 4–6 |
| 2 · Trustworthy TrainingPeaks | Isolate athletes, validate files, reconcile rows, handle calendar time zones and compute bounded load (T1–T6). | No invented rest, hidden conflicts or misleading empty calendars in the fixture matrix. | 5–8 |
| 3 · Responsive Garmin | FIT accuracy, network limits, cancellation, shared reads and performance regression tests (G4–G6, PERF1). | Reference recordings and concurrency tests pass. Latency and memory stay within agreed budgets. | 3–5 |
| 4 · Everyday use | Add diagnostics, compact summaries, source routing and guided setup (U1–U3). | Pilot users complete the core journeys, including a stale export and partial installation. | 3–5 |
| 5 · Release candidate | Package checks, OS tests, upgrade, migration notes, staged rollout and rollback drill (R1–R3). | Release checklist signed off for each shipped version. | 2–4 |

**Total estimate 19–31 engineer-days.** The release pipeline can start in milestone 0. Calendar work can run alongside Garmin once the result format is agreed. Keep fixes in reviewable changes with their tests. Apply the distribution checks to any interim 0.x fixes too.

**First change to make.** Add failing tests for S1, G1, T1 and T3 using the existing stdio harness. Fix G1 independently. Next land the shared result contract so both extensions can report incomplete data, then correct TrainingPeaks coverage before adding summaries.

**Milestone 0 exit.** Record a decision for Personal API processing and FIT distribution before committing to the public build. If FIT redistribution remains unclear, scope a compatible decoder or a separately tested build without FIT support and revise estimates. If Personal API processing remains unclear, hold Garmin distribution. Confirm Basic export eligibility or document only the tested TrainingPeaks tier. Offline correctness fixes can proceed independently.

### Decisions to settle in the pilot

| Unknown | Evidence to collect | Fallback if unresolved |
|---|---|---|
| Can the user reach local tools from their usual session? | Test a new Desktop chat and the same question in the user's preferred Project or remote session. Record tool visibility independently from sign-in success. | Document the verified Desktop path. Label other surfaces unverified. |
| Can two export files be assigned to one athlete? | Compare the export schema and naming for two synthetic athletes and duplicate downloads. | Require a dedicated, user-selected single-athlete folder for combining ambiguous files. Keep single-file reading available. |
| Do Garmin fields have reliable units and local dates? | Compare one run, ride, overnight sleep and missing watch day with their source displays. | Omit unverified fields from summaries. Label raw detail by the source unit only when known. |
| Are shared reads worth extra caching? | Record overlapping requests and repeat latency during a typical weekly review. | Keep in-flight sharing and the current parsed-file cache. Leave additional caches out. |

### Implementation decisions and acceptance criteria

**Shared result contract.** Keep existing tool names, required inputs, `today` and `data`. Add a small `meta` object for source, requested period, observed bounds, units, completeness, missing dates or windows, warnings and a concrete continuation when appropriate. Distinguish empty, partial, unsupported, stale, unavailable and invalid input. Preserve numeric zero. Use `isError` and a safe recovery message on failure. Never slice serialized JSON.

- Reduce fields before serialization. For known lists, page on whole records with stable ordering, offsets and tie-breakers. For date series, split on whole days or aggregate before output. For one enormous day or arbitrary GET, return a summary or a structured narrowing instruction. Keep every response within 80,000 characters including metadata. Preserve missing-day markers and metadata through compaction. Test exact reconstruction for static fixtures, flag changed export snapshots and document potential drift for live offset paging.
- Offer `include_comments` on TrainingPeaks workouts and `include_raw` on Garmin activity details, both off by default. Minimize location, profile and third-party text in ordinary answers. Treat returned free text as quoted data. Keep `garmin_api_get` available for explicit advanced requests with clear scope, a separate path and query arguments, and the same output safeguards. Document field changes with before/after examples ahead of 1.0.

**TrainingPeaks ingestion.** Split discovery, parsing, normalization, reconciliation and calculation into testable functions. Keep ZIP and CSV support. Distinguish file modification, newest observed row, newest completed workout, last usable score, requested export window if known, and feed retrieval time. Report workout and metric coverage independently.

- Use only recognized filenames and schemas. Support known auto-extracted folders one level down, never arbitrary recursion. Handle download copies and renamed duplicate ZIPs by content. If files plausibly belong to different athletes, stop merging and request an isolated folder. Never expose names or paths in the response.
- Use source IDs when reliable. Otherwise deduplicate identical snapshots and preserve same-day multiplicity. Match only unambiguous revisions, with documented precedence from trustworthy export metadata. A gap between two rows is insufficient evidence to delete older workouts. A newer overlapping file may represent a correction or deletion. Flag unresolved differences and exclude disputed totals until resolved with a clean re-export. Never choose a winner solely from modification time.
- Validate timestamps, offsets, dates, finite numeric values and column aliases before merging. Separate completed, planned and unknown records. Keep explicit zero scores. Bound load by the last defensible completed period, exclude future plans and label today partial when appropriate. Count a missing day as rest only inside a reliably covered, complete span. If coverage is inferred, show that assumption and require an explicit opt-in to bridge possible rest days. Break the curve on unresolved gaps or completed sessions missing TSS. Show observed scores even when a curve would be misleading.
- Keep the published default [fitness](https://help.trainingpeaks.com/hc/en-us/articles/204071884-Fitness-CTL), [fatigue](https://help.trainingpeaks.com/hc/en-us/articles/204071894-Fatigue-ATL) and [form](https://help.trainingpeaks.com/hc/en-us/articles/204071764-Form-TSB) calculations. Sum daily TSS, update CTL by 1/42 and ATL by 1/7 of the difference, use yesterday's CTL minus ATL for today's TSB. Compute before rounding. Explain zero initialization, limited input history, resets and the 1,500-day bound. Verify with independent hand-calculated vectors. Never imply exact chart parity.
- Preserve all-day dates, distinguish floating times from UTC and named zones, convert known instants before filtering, and flag unknown zones. Respect cancellations and updates, omit alarm content, retain useful duration where reliable and label unsupported recurrence. Expose the feed's expected window even for empty results.

**When an export has no reliable range metadata.** Give the athlete one simple way to confirm the period they selected when exporting. Offer an optional pair of coverage dates for a single unambiguous Workout Summary. Scope that confirmation to the specific file content and invalidate it on replacement. Keep the default conservative when several files or athletes could match. For example, an export with Tuesday and Thursday scores can support a zero on Wednesday if the athlete confirms it contains every workout for that period. A second file beginning the next Monday says nothing about the intervening weekend. A missing score on a completed activity stays unknown in either case.

**Garmin.** Keep token sharing, the six-request ceiling and ordered 28-day chunking pending evidence for a different limit. A date-free call uses the smaller of seven days and its metric cap. Confirm per-endpoint empty semantics. Keep successful parts and report a missing span when safe. Fail clearly on authorization errors. Don't drop a daily gap during compaction.

- Bound the entire operation including queue, body read, retries and backoff. Respect Retry-After dates and seconds. When a wait exceeds the budget, return a retry time. Coordinate cooldown across calls. Cancel unnecessary work without cancelling another caller's shared request.
- Reject unresolved settings placeholders and malformed keys locally. Handle bare FIT, ZIP, missing files, decoder errors and ambiguous multiple recordings. Skip records without usable timestamps when sampling and report omissions. Sample over elapsed time with both endpoints, at most the requested distinct usable points, and explicit gaps. Label timer time accurately and verify sport-specific cadence units. Keep sensor and unit metadata visible. Consider lap zoom only after measurement.

**Setup and daily use.** Add `garmin_status` and `tp_status`. Default to local configuration checks and a version. Make live probes explicit and minimal. Report calendar, workout export and metric export separately, with the next action for each. Distinguish an unset value, bad paste, failed sign-in, permission denial, sync delay, empty data and provider outage. Never reveal a key, feed URL, pathname, filename or workout content in diagnostics. If tools are absent, the setup guide must provide the recovery path itself.

- Add one bounded `get_training_summary` for Garmin. Default to the last seven complete local days, optionally compare the previous equal period. Start with activity count, elapsed or timer duration as labelled, distance by sport, sleep and resting HR. Add HRV only after field verification. Use available summaries, avoid FIT downloads, page activity results, mark partial pagination and missing days, and never average absent values as zero. Defer broad multi-metric queries, charting, and new scores.
- Assign activities by verified local start day. Test travel and midnight boundaries and widen the upstream search by a day on either side if needed, filtering locally afterward. Isolate per-metric failures. A missing sleep endpoint should leave recorded activity totals intact. If all reads fail or the account is unauthorized, report a failed summary.
- Rewrite setup around one successful read before optional features. Cover a new chat, local Project, permission denial, redirected Downloads, auto-extraction, key rotation, link reset, updating and removal. Include both extensions in one troubleshooting matrix. Test actual host versions against [Desktop installation guidance](https://support.claude.com/en/articles/10949351-getting-started-with-local-mcp-servers-on-claude-desktop) and [Cowork surface support](https://support.claude.com/en/articles/15520349-use-claude-cowork-on-web-desktop-and-mobile) before promising where they run. Explain what the model provider sees and how to disconnect.

## Performance and release gates

Use the [synthetic measurements and fixtures](reviews/2026-12-14-v1-audit.md#performance-baseline) as a starting point. The following are proposed acceptance targets, subject to calibration on the slowest supported machine. Measure from the MCP client, separately from model response time. Record cold and warm p50/p95, request counts, characters, peak process memory and failures. Use at least 30 repetitions per scenario and OS for candidate comparisons.

| Scenario | Target and approach |
|---|---|
| Server initialization and discovery | Cold p95 below 1 s with zero network calls or export reads. |
| Two identical simultaneous annual step queries, 50 ms fixture delay | With the server initialized and no response cache, at most 14 data GETs total, maximum six concurrent, both results complete, p95 under 500 ms. Share pending reads first. Never cache failures. |
| One short request while two different annual queries run | With the same 50 ms fixture, short-call p95 below 1 s. Schedule fairly across callers and retain the global six-request limit. |
| Standard 7-day Garmin summary | One MCP call, p95 under 1 s on the 50 ms fixture, under 10,000 characters, no activity file downloads. Check totals independently. |
| 24 overlapping annual exports | First lookup below 500 ms, unchanged warm p95 below 50 ms. Detect additions, edits and removal on the next call. Avoid persistent indexing unless measured costs warrant it. |
| Slow service or cancelled call | Proposed overall deadline 25 s, validated against host limits. Stop scheduling cancelled work immediately, release unshared requests within 1 s. Offer a smaller query or retry time. |
| Repeated imports and large responses | Bound compressed and expanded input, entry counts, total parsed rows and cache bytes. Set limits from representative sizes in milestone 0. Fail cleanly one unit above each limit. No steady memory growth over 100 repeated unchanged reads. |

Default to process-local sharing. Only add short-lived caches if repeats remain expensive. Scope by configuration and normalized arguments, label freshness, support bypass and evict on expiry, file changes or restart. Never persist raw health results or add telemetry by default.

### Go or hold

- [ ] **Engineering** adds CI on Windows and macOS for the declared minimum runtime and a supported current runtime. Verify the actual bundled Desktop environment too. Run a clean locked install and pack, inspect both archives against a file allowlist, launch the unpacked servers and compare versions, tools and annotations with both manifests. Test timeouts, missing fields, malformed files, Unicode, daylight saving and partial results.
- [ ] **Maintainer** checks Personal API key terms for use with a model provider, confirms TrainingPeaks scope and reviews distribution of the bundled [Garmin FIT SDK](https://github.com/garmin/fit-javascript-sdk/blob/main/LICENSE.txt), third-party notices and project licensing. If unresolved, hold affected distribution pending clarification or a compatible implementation. Do not assume the manifest licenses every dependency.
- [ ] **Pilot** covers clean install, upgrade from Garmin 0.4.0 and TrainingPeaks 0.3.1, retained settings, revocation, one-extension-only use, restart, permission denial and removal on both OS families. Use a consenting test account. Target at least four of five first-time testers getting a correct Garmin answer unaided within five minutes with Desktop installed and signed in. No incorrect totals or claims of missing workouts from uncovered periods.
- [ ] **Release owner** requires zero open P0s, approved test evidence and documented P1 exceptions. Publish a prerelease first. Include changes, migration steps, versions, checksums and known limits. Verify both download links from a clean machine. Keep both assets on each stable release while the README uses latest-release links. Before shipping independently, split package targets and point the README and both guides to tested, version-specific assets. Retain the combined pack command for regression checks.
- [ ] **Rollback** rehearses reinstalling the last approved pair and verifying settings and one read. If an incident affects data correctness or privacy, stop promotion, mark the affected build, restore known-good links and describe any incorrect answers users should disregard. Never overwrite user exports. If one extension is held, retain its prior approved build only if redistribution is cleared, otherwise change the download strategy before promoting the other.

### Explicit scope cuts

Keep the hosted proposal on hold. Defer background sync, writes, synthetic training load, persistent personal databases, mandatory third-party services, formal chart parity and remote-only access. If timing slips, cut lap zoom, expanded filters, icons and optional caching first. Ship Garmin independently if TrainingPeaks validation stalls. Keep the affected feature in preview when a real-world assumption remains unverified.
