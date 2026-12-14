// Laps and samples from a Garmin activity download (a ZIP holding one FIT file, or a bare FIT file).
// The only module that imports the FIT SDK: server.js loads it on first use, so a build without
// FIT support can leave this file (and the SDK) out. It imports nothing from the project: a module
// reached through a bundled dynamic import is initialized lazily, which breaks zod (via shared.js).
import { Decoder, Stream } from '@garmin/fitsdk';
import { unzipSync } from 'fflate';

// Safe, static text for the user; server.js turns it into a GarminError.
export class FitError extends Error {}

const MAX_FIT_BYTES = 32 * 1024 * 1024; // a day-long 1 s recording is a few MB
const MAX_ZIP_ENTRIES = 50; // Garmin's download holds one file
const DATA_BUDGET = 76_000; // characters of data, leaving up to 4,000 for `today` and meta under the 80,000 cap
const MAX_GAPS = 50;
const UNREADABLE = 'Garmin sent an activity file that could not be read.';
const TOO_LARGE = 'The activity file is too large to read here.';

const r2 = (x) => (typeof x === 'number' ? Math.round(x * 100) / 100 : x);
const plus = (a, frac) => (typeof a === 'number' ? r2(a + (frac ?? 0)) : a); // FIT splits cadence into whole and fractional parts
const ms = (r) => (r.timestamp instanceof Date ? r.timestamp.getTime() : NaN);

// Returns { data, meta } for shared.js result().
export function activitySamples(bytes, points) {
  if (!Number.isInteger(points) || points < 2) throw new RangeError('points must be a whole number of at least 2');
  const decoder = new Decoder(Stream.fromByteArray(fitBytes(bytes)));
  if (!decoder.isFIT()) throw new FitError(UNREADABLE);
  const { messages, errors } = decoder.read();
  const all = messages.recordMesgs ?? [];
  const allLaps = messages.lapMesgs ?? [];
  const sessionMesgs = messages.sessionMesgs ?? [];
  if (errors.length && !all.length && !allLaps.length && !sessionMesgs.length) throw new FitError(UNREADABLE);

  // Usable records: a valid timestamp, in time order, one per timestamp (the first one wins).
  const timed = all.filter((r) => Number.isFinite(ms(r))).sort((a, b) => ms(a) - ms(b)); // stable
  const usable = timed.filter((r, i) => i === 0 || ms(r) !== ms(timed[i - 1]));
  const skipped = { no_timestamp: all.length - timed.length, duplicate_timestamp: timed.length - usable.length };
  const t0 = usable.length ? ms(usable[0]) : 0;
  const sample = (r) => ({
    t_s: Math.round((ms(r) - t0) / 1000), hr: r.heartRate, speed_mps: r2(r.enhancedSpeed ?? r.speed), power: r.power,
    cadence: plus(r.cadence, r.fractionalCadence), altitude_m: r2(r.enhancedAltitude ?? r.altitude), distance_m: r2(r.distance),
  });
  const rows = usable.map(sample);
  const field_counts = Object.fromEntries(['hr', 'speed_mps', 'power', 'cadence', 'altitude_m', 'distance_m']
    .map((k) => [k, rows.reduce((n, x) => n + (x[k] != null ? 1 : 0), 0)]));

  const sessions = sessionMesgs.map((s) => ({
    sport: s.sport, sub_sport: s.subSport, start: s.startTime, elapsed_s: r2(s.totalElapsedTime), timer_s: r2(s.totalTimerTime), distance_m: r2(s.totalDistance),
  }));
  let laps = allLaps.map((l, i) => ({
    lap: i + 1, start: l.startTime, elapsed_s: r2(l.totalElapsedTime), timer_s: r2(l.totalTimerTime), distance_m: r2(l.totalDistance),
    avg_hr: l.avgHeartRate, max_hr: l.maxHeartRate, avg_speed_mps: r2(l.enhancedAvgSpeed ?? l.avgSpeed), max_speed_mps: r2(l.enhancedMaxSpeed ?? l.maxSpeed),
    avg_power: l.avgPower, avg_cadence: plus(l.avgCadence, l.avgFractionalCadence), ascent_m: l.totalAscent, descent_m: l.totalDescent, intensity: l.intensity,
  }));

  const warnings = [];
  if (errors.length) warnings.push(`The activity file is damaged or incomplete: anything after ${rows.at(-1)?.t_s ?? 0} s may be missing.`);
  if (skipped.no_timestamp || skipped.duplicate_timestamp) {
    warnings.push(`Skipped ${skipped.no_timestamp} records without a timestamp and ${skipped.duplicate_timestamp} with a repeated one.`);
  }
  // shortcut: laps beyond half the budget are cut without a cursor; add lap paging (plan's "lap zoom") if real files need it.
  if (JSON.stringify(laps).length > DATA_BUDGET / 2) {
    let n = laps.length;
    while (n > 1 && JSON.stringify(laps.slice(0, n)).length > DATA_BUDGET / 2) n = Math.floor(n * 0.9);
    warnings.push(`Showing the first ${n} of ${laps.length} laps so the answer fits.`);
    laps = laps.slice(0, n);
  }

  const gaps = findGaps(rows);
  const build = (n) => ({
    sessions, laps, ...(laps.length < allLaps.length && { laps_total: allLaps.length }),
    total_samples_in_file: all.length, usable_records: rows.length, skipped_records: skipped,
    duration_s: rows.at(-1)?.t_s ?? 0, gaps: gaps.slice(0, MAX_GAPS), ...(gaps.length > MAX_GAPS && { gaps_total: gaps.length }),
    field_counts, samples: pick(rows, n),
  });
  // Most points (2..requested) whose answer fits the budget, by binary search; at 2 it is sent regardless.
  let lo = 2, hi = points;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (JSON.stringify(build(mid)).length <= DATA_BUDGET) lo = mid;
    else hi = mid - 1;
  }
  const data = build(lo);
  const uncut = pick(rows, points).length; // what sampling yields before the size cap
  const sizeCut = data.samples.length < uncut;
  if (sizeCut) {
    warnings.push(`Returned ${data.samples.length} of ${points} requested samples so the answer fits; they still span start to finish.`);
  } else if (uncut < Math.min(points, rows.length)) {
    warnings.push(`Only ${uncut} distinct samples: pauses or gaps in recording leave fewer records near the evenly spaced times.`);
  }
  if (!rows.length) warnings.push('The file has no timed samples.');

  const cyclingOnly = sessions.length > 0 && sessions.every((s) => s.sport === 'cycling');
  return { data, meta: {
    source: 'garmin_fit',
    completeness: errors.length || sizeCut || laps.length < allLaps.length ? 'partial' : rows.length ? 'complete' : 'empty',
    units: {
      t_s: 's since the first timed record', elapsed_s: 's, clock time including pauses', timer_s: 's while the timer ran, excluding pauses',
      hr: 'bpm', speed_mps: 'm/s', power: 'W', altitude_m: 'm', distance_m: 'm',
      cadence: cyclingOnly ? 'rpm' : 'cycles per minute as recorded in the file, not converted to steps per minute',
    },
    ...(warnings.length && { warnings }),
  } };
}

// The FIT bytes of a bare FIT file or of the single FIT file in a ZIP, within size and entry limits.
function fitBytes(bytes) {
  if (bytes.length > MAX_FIT_BYTES) throw new FitError(TOO_LARGE);
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) return bytes;
  let entries = 0, fits = 0, files;
  try {
    files = unzipSync(bytes, {
      filter: (f) => {
        if (++entries > MAX_ZIP_ENTRIES) throw new FitError(`${UNREADABLE} It holds too many files.`);
        if (!/\.fit$/i.test(f.name)) return false;
        if (f.originalSize > MAX_FIT_BYTES) throw new FitError(TOO_LARGE);
        return ++fits === 1; // count the others without unpacking them
      },
    });
  } catch (err) {
    if (err instanceof FitError) throw err;
    throw new FitError(UNREADABLE);
  }
  if (fits > 1) throw new FitError('The activity download holds more than one recording, so it is unclear which one to read. Open the activity in Garmin Connect instead.');
  const fit = Object.values(files)[0];
  if (!fit) throw new FitError('This activity has no recorded file (it may have been entered by hand), so there are no laps or samples.');
  return fit;
}

// At most n distinct rows nearest to n evenly spaced elapsed-time targets, always the first and last.
function pick(rows, n) {
  if (rows.length <= n) return rows;
  const end = rows.at(-1).t_s;
  const out = [];
  for (let k = 0, j = 0; k < n; k++) {
    const target = (k * end) / (n - 1);
    while (j + 1 < rows.length && Math.abs(rows[j + 1].t_s - target) < Math.abs(rows[j].t_s - target)) j++;
    if (out.at(-1) !== rows[j]) out.push(rows[j]);
  }
  return out;
}

// Stretches without records, longer than 5 typical intervals and at least 10 s (pauses, lost signal).
function findGaps(rows) {
  const steps = rows.slice(1).map((r, i) => r.t_s - rows[i].t_s);
  if (!steps.length) return [];
  const typical = [...steps].sort((a, b) => a - b)[Math.floor(steps.length / 2)];
  const limit = Math.max(10, 5 * typical);
  return steps.flatMap((d, i) => (d > limit ? [{ from_s: rows[i].t_s, to_s: rows[i + 1].t_s }] : []));
}
