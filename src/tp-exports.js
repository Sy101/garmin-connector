// TrainingPeaks export ingestion: discovery, strict parsing, normalization, reconciliation and coverage evidence.
// No MCP, calendar or load math here. Results never contain file names, paths or athlete identifiers.
//
// Rules (docs/PLAN-1.0.md, "TrainingPeaks ingestion"):
// - Only WorkoutExport-*/MetricsExport-* archives, their browser-extracted folders (one level), and loose
//   workouts.csv / metrics.csv are read, and only for the kind asked for. Tables must match the schema.
// - A snapshot is one CSV table, identified by a hash of its content: download copies count once.
// - Distinct snapshots are combined only when every one carries the same athlete id, or the user chose the
//   folder for one athlete (dedicatedFolder). Contradicting athlete ids are a hard conflict either way.
// - Rows are matched across snapshots by a reliable WorkoutId when every snapshot has one, otherwise by
//   day + type + title (metrics: day + time + type), keeping same-day multiplicity. Any difference is a
//   dispute: export order is unknown, and file dates are never used to pick a winner or infer a deletion.
// - A snapshot is evidence that a completed workout is absent only up to its last completed workout;
//   an old export is not proof that later sessions never happened.
// - The athlete may confirm the window of a single Workout Summary (the only snapshot present); that window,
//   never past today, is the only "reliable" coverage.
// - Resources: every input inside EXPORT_LIMITS stays bounded. Parsing keeps only schema columns and non-empty
//   values (maxCells), at most maxRows rows and maxSnapshots distinct tables per read; anything past a limit is
//   skipped with a named reason and listed in limits_hit. Measured under a 256 MiB heap cap: see
//   test/tp-exports-memory.test.js.
//
// Notes for callers (workout, metrics and load tools):
// - status 'partial' or any warning (invalid_rows, invalid_values) means rows were rejected; a rejected row has
//   no known day, so never bridge inferred gaps as rest when either is present.
// - coverage.gaps lists only the space between known intervals; days before the first and after the last are
//   unknown too. coverage.invalid_days are never rest.
// - Use dispute.dates (every date a disputed workout carries), not dispute.date (the first of them).
// - coverage.disputed_days leaves out disputes among planned-only workouts (affects_completed: false).
// - A vanished or empty folder refuses every confirmation with unknown_snapshot.
// - sources and versions[].snapshots list at most 8 ids; source_count and snapshot_count give the totals.
// - skipped.snapshot_limit counts tables left out plus files not read once the cap was reached.
// - status is 'partial' (never 'ok' or 'empty') whenever a file was skipped or a limit was hit; 'conflict' stays
//   'conflict' and still lists skipped and limits_hit.
// - Files are read newest first by modification time. When a limit leaves files unread, unread_files gives
//   their number and action is 'remove_older_exports' (unless a conflict already set 'isolate_folder');
//   changes.unread counts them, and they are never counted in changes.removed.
// - A file that cannot be read (locked by a sync or antivirus program) is not cached: the next call retries it.
import { readdir, lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { readZip, ZipError } from './zip-read.js';
import { shiftDate, localDate } from './shared.js';

const MiB = 2 ** 20;
// Defaults: a 12-month Workout Summary is a few MB. Every bound fails only the input that crosses it.
export const EXPORT_LIMITS = Object.freeze({
  maxFiles: 64, // candidate files per kind per read (newest kept)
  maxFileBytes: 50 * MiB, // one file on disk
  maxScanBytes: 512 * MiB, // all candidate files of one read
  maxEntries: 64, // entries in one archive or extracted folder
  maxEntryBytes: 32 * MiB, // one CSV, expanded
  maxArchiveBytes: 64 * MiB, // all CSVs of one archive, expanded
  maxRows: 250_000, // parsed rows kept per read
  maxCells: 2_000_000, // non-empty normalized values kept per read (a full 12-month summary is ~50k)
  maxSnapshots: 32, // distinct tables per read: TrainingPeaks writes one CSV per export; 32 covers weekly exports for 8 months
  maxCacheBytes: 128 * MiB, // parsed files (estimated from text size) plus retained views (measured)
});

const PREFIX = /^(workout|metrics)export[-_ ]/i; // not WorkoutFileExport (raw FIT files)
const LOOSE_CSV = /^(workouts?|metrics)(?: ?\(\d+\))?\.csv$/i;
const kindOf = (word) => (/^workout/i.test(word) ? 'workouts' : 'metrics');
const norm = (h) => h.toLowerCase().replace(/[\s_]/g, '');
const NUM = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

// ---------- CSV ----------

// RFC 4180 CSV. Rows whose field count differs from the header are rejected (counted), never shifted.
// An unterminated quote means a partially written file: the whole table is refused.
// One pass over the text. Blank, whitespace-only and separator-only lines are skipped and never stored;
// invalid rows are only counted; a field longer than MAX_FIELD or a line wider than MAX_COLS makes that row
// invalid without keeping its text; non-blank lines past maxRows (+ header) stop the parse. Only the line
// being read is held in full: with onRow, valid rows go to the caller and are not stored here either.
// onHeader(headers) and onRow(fields) may return an error code to stop the parse with that error.
const MAX_FIELD = 2 ** 20; // characters; a long coach comment is a few KB
const MAX_COLS = 512;
export function parseCsvStrict(text, { maxRows = Infinity, onHeader, onRow } = {}) {
  const fail = (error) => ({ headers: [], rows: [], invalidRows: 0, error });
  const n = text.length, rows = [];
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0, headers = null, invalidRows = 0, kept = 0;
  const endOfField = (k) => { // next comma or line break from k
    while (k < n) { const c = text.charCodeAt(k); if (c === 44 || c === 10 || c === 13) break; k++; }
    return k;
  };
  while (i < n) {
    const row = [];
    let bad = false, blank = true, width = 0;
    for (;;) {
      let field = '';
      if (text.charCodeAt(i) === 34) { // quoted
        let long = false;
        i++;
        for (;;) {
          const q = text.indexOf('"', i);
          if (q < 0) return fail('unterminated_quote');
          if (!long) field += text.slice(i, q);
          if (text.charCodeAt(q + 1) === 34) { if (!long) field += '"'; i = q + 2; } else { i = q + 1; break; }
          if (field.length > MAX_FIELD) (long = true), (field = 'x');
        }
        if (field.length > MAX_FIELD) (long = true), (field = 'x');
        const e = endOfField(i);
        if (e > i) bad = true; // "abc"def
        i = e;
        if (long) bad = true;
      } else {
        const e = endOfField(i);
        if (e - i > MAX_FIELD) (bad = true), (field = 'x'); // a quote mid-field (5" stem) is just a character
        else field = text.slice(i, e);
        i = e;
      }
      if (blank && field !== '' && field.trim() !== '') blank = false;
      if (++width <= MAX_COLS) row.push(field);
      if (i >= n) break;
      const c = text.charCodeAt(i);
      i += c === 13 && text.charCodeAt(i + 1) === 10 ? 2 : 1;
      if (c !== 44) break; // line break
    }
    if (blank) continue; // blank or separator-only line: never stored or counted
    if (++kept > maxRows + 1) return fail('too_many_rows'); // + header
    if (width > MAX_COLS) bad = true;
    if (!headers) {
      if (bad || row.length < 2) return fail('no_header');
      headers = row.map((h) => h.trim());
      const stop = onHeader?.(headers);
      if (stop) return fail(stop);
    } else if (bad || row.length !== headers.length) invalidRows++;
    else if (!onRow) rows.push(row);
    else {
      const stop = onRow(row);
      if (stop) return fail(stop);
    }
  }
  return headers ? { headers, rows, invalidRows } : fail('no_header');
}

// ---------- dates ----------

const validDay = (y, m, d) => {
  const t = new Date(Date.UTC(+y, m - 1, +d));
  return t.getUTCFullYear() === +y && t.getUTCMonth() === m - 1 && t.getUTCDate() === +d;
};
export const isDay = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && validDay(s.slice(0, 4), s.slice(5, 7), s.slice(8));
const pad2 = (x) => String(x).padStart(2, '0');
// Refusals for confirmations that cannot apply; bad caller input never throws.
export const refuseAll = (c, reason = 'unknown_snapshot') =>
  Array.isArray(c) ? c.map((x) => ({ snapshot: x?.snapshot, accepted: false, reason })) : c == null ? [] : [{ accepted: false, reason: 'invalid_confirmations' }];

// ISO day, optionally with a time. No offset: a floating local time, kept as written.
// With Z or an offset: an instant, placed on the local day of this process.
function parseWhen(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/i.exec(v.trim());
  if (!m || !validDay(m[1], m[2], m[3])) return null;
  const date = `${m[1]}-${m[2]}-${m[3]}`;
  if (m[4] === undefined) return { date, time: null };
  if (+m[4] > 23 || +m[5] > 59 || +(m[6] ?? 0) > 59) return null;
  const secs = m[6] !== undefined; // seconds are kept when written, so two readings in one minute stay apart
  if (!m[7]) return { date, time: `${m[4]}:${m[5]}${secs ? `:${m[6]}` : ''}` };
  const off = m[7].toUpperCase() === 'Z' ? 'Z' : `${m[7].slice(0, 3)}:${m[7].slice(-2)}`;
  const t = new Date(`${date}T${m[4]}:${m[5]}:${m[6] ?? '00'}${off}`);
  if (Number.isNaN(t.getTime())) return null;
  return { date: localDate(t), time: `${pad2(t.getHours())}:${pad2(t.getMinutes())}${secs ? `:${pad2(t.getSeconds())}` : ''}`, offset: true };
}

// ---------- schema ----------

// Workout Summary columns (normalized name -> [field, number?]). Unknown columns are ignored and counted.
const W_FIELDS = {
  title: ['title'], workouttype: ['type'], workoutdescription: ['description'],
  plannedduration: ['planned_hours', 1], planneddistanceinmeters: ['planned_distance_m', 1],
  timetotalinhours: ['hours', 1], distanceinmeters: ['distance_m', 1],
  tss: ['tss', 1], if: ['if', 1], energy: ['energy', 1],
  heartrateaverage: ['hr_avg', 1], heartratemax: ['hr_max', 1], poweraverage: ['power_avg', 1], powermax: ['power_max', 1],
  cadenceaverage: ['cadence_avg', 1], cadencemax: ['cadence_max', 1], rpe: ['rpe', 1], feeling: ['feeling', 1],
  athletecomments: ['athlete_comments'], coachcomments: ['coach_comments'], workoutid: ['source_id'],
};
const ZONE = /^(hr|pwr)zone([1-9]|10)minutes$/; // zones are numbered from 1; anything else is an unknown column
const ATHLETE_PRECEDENCE = ['athleteid', 'athletename', 'athlete']; // compared in this order, id first
const ATHLETE = new Set(ATHLETE_PRECEDENCE);
// Evidence a workout was done: a positive duration, distance, energy, heart rate or power. A score alone
// (TSS, even 0) is an observed score of unknown completion; a zero alone is no evidence.
const ACTUAL = ['hours', 'distance_m', 'hr_avg', 'power_avg', 'energy'];
const PLANNED = ['planned_hours', 'planned_distance_m', 'description'];

// Recognises and normalises one CSV table. kind is null (with reason) when it is not a TrainingPeaks export.
// Rows are normalised as they are parsed; only schema columns are kept, and only non-empty values.
// `cells` counts the kept values (zone minutes included); past maxCells the table is refused ('too_many_cells').
// Invalid values in fields that are not completion evidence (HeartRateMax, PowerMax, cadence, IF, RPE,
// feeling, zones, planned fields) make the table incomplete but do not set invalid_evidence.
export function parseExportTable(text, { today, maxRows = Infinity, maxCells = Infinity }) {
  let kind = null, cols, at, map;
  const issues = { invalid_rows: 0, invalid_values: 0, ignored_columns: 0 };
  const athletes = {}; // column -> { values: Set of hashes, blanks } ; values are never returned
  const noteAthlete = (c, v) => {
    const a = (athletes[c] ??= { values: new Set(), blanks: 0 });
    v = v.trim();
    v ? a.values.add(hash(v.toLowerCase())) : a.blanks++;
  };
  const num = (s) => {
    s = s.trim();
    if (s === '') return null;
    const n = NUM.test(s) ? Number(s) : NaN;
    if (Number.isFinite(n) && n >= 0) return n;
    issues.invalid_values++;
    return undefined; // present but unusable
  };
  const rows = [];
  let cells = 0;
  const onHeader = (headers) => {
    cols = headers.map(norm);
    if (new Set(cols).size !== cols.length) return 'malformed';
    const has = (c) => cols.includes(c);
    kind =
      has('workoutday') && has('workouttype') && has('title') && (has('tss') || has('timetotalinhours') || has('plannedduration')) ? 'workouts'
        : has('timestamp') && has('type') && has('value') ? 'metrics' : null;
    if (!kind) return 'unrecognized';
    at = Object.fromEntries(cols.map((c, i) => [c, i]));
    if (kind === 'metrics') {
      const known = new Set(['timestamp', 'type', 'value']);
      issues.ignored_columns = cols.filter((c) => !known.has(c) && !ATHLETE.has(c)).length;
      map = cols.map((c, i) => (ATHLETE.has(c) ? i : -1)).filter((i) => i >= 0); // athlete columns only
    } else {
      map = [];
      cols.forEach((c, i) => {
        if (W_FIELDS[c] || ZONE.test(c) || ATHLETE.has(c)) map.push(i);
        else if (c !== 'workoutday') issues.ignored_columns++;
      });
    }
  };
  const onMetric = (r) => {
    const when = parseWhen(r[at.timestamp]);
    const type = r[at.type].trim(), value = r[at.value].trim();
    if (!when || !type || !value) return void issues.invalid_rows++;
    const n = NUM.test(value) ? Number(value) : NaN;
    rows.push({ date: when.date, time: when.time, type, value, number: Number.isFinite(n) ? n : null });
    for (const i of map) noteAthlete(cols[i], r[i]);
    if ((cells += 5) > maxCells) return 'too_many_cells';
  };
  const onWorkout = (r) => {
    const day = r[at.workoutday].trim();
    // WorkoutDay is the calendar day the workout belongs to. A Z or offset makes that day ambiguous
    // (converting would move workouts by this machine's zone), so such a row is rejected and counted.
    const when = parseWhen(day);
    if (!when || when.offset) return void issues.invalid_rows++;
    const o = { date: day.slice(0, 10), title: '', type: '', status: 'unknown', tss: null }; // a calendar day, taken as written
    let hr = [], pwr = [];
    for (const i of map) {
      const c = cols[i], f = W_FIELDS[c];
      if (ATHLETE.has(c)) { noteAthlete(c, r[i]); continue; }
      if (!f) { // a zone column
        const z = ZONE.exec(c), v = num(r[i]);
        if (v != null) (z[1] === 'hr' ? hr : pwr)[z[2] - 1] = v;
        continue;
      }
      if (!f[1]) { const v = r[i].trim(); if (v) o[f[0]] = v; continue; }
      const v = num(r[i]);
      if (v === undefined && f[0] === 'tss') o.tss_invalid = true; // a score was written but is unusable
      if (v === undefined && ACTUAL.includes(f[0])) o.invalid_evidence = true; // completion evidence is unusable
      if (v != null) o[f[0]] = v;
    }
    if (hr.length) o.hr_zone_minutes = Array.from(hr, (x) => x ?? null);
    if (pwr.length) o.power_zone_minutes = Array.from(pwr, (x) => x ?? null);
    if (ACTUAL.some((k) => o[k] > 0)) o.status = o.date > today ? 'unknown' : 'completed'; // a "completed" future day is not trusted
    else if (o.tss == null && !o.tss_invalid && !o.invalid_evidence && PLANNED.some((k) => o[k])) o.status = 'planned';
    rows.push(o);
    if ((cells += Object.keys(o).length + hr.length + pwr.length) > maxCells) return 'too_many_cells';
  };
  const t = parseCsvStrict(text, { maxRows, onHeader, onRow: (r) => (kind === 'metrics' ? onMetric(r) : onWorkout(r)) });
  if (t.error) return { kind: null, reason: ['too_many_rows', 'too_many_cells', 'unrecognized'].includes(t.error) ? t.error : 'malformed', rows: [] };
  if (!kind) return { kind: null, reason: 'unrecognized', rows: [] }; // header only
  issues.invalid_rows += t.invalidRows;
  const ids = rows.map((r) => r.source_id);
  const idReliable = kind === 'workouts' && rows.length > 0 && ids.every(Boolean) && new Set(ids).size === ids.length;
  // Any invalid row or value makes the table incomplete: its read is partial and it cannot be confirmed.
  const complete = issues.invalid_rows === 0 && issues.invalid_values === 0;
  return { kind, rows, issues, complete, athletes, idReliable, cells };
}

const hash = (s) => createHash('sha256').update(s).digest('hex');

// ---------- reconciliation ----------

const keyOf = (kind, r, ids) => (kind === 'metrics' ? `${r.date}|${r.time ?? ''}|${norm(r.type)}` : ids ? `id|${r.source_id}` : `${r.date}|${norm(r.type)}|${norm(r.title)}`);
const spanKeyOf = (kind, r) => (kind === 'metrics' ? norm(r.type) : '');
const isDone = (kind, r) => kind === 'metrics' || r.status === 'completed';
const fp = (r) => JSON.stringify(r);
const MAX_IDS = 8; // snapshot ids listed per record or dispute version; the full number is in *_count

// Approximate heap size of a JSON-like value, used to cost a retained view before caching it.
// shortcut: per-object and per-string overheads are typical V8 figures, not measured per build.
function approxBytes(v) {
  if (typeof v === 'string') return 16 + v.length;
  if (v === null || typeof v !== 'object') return 8;
  let n = Array.isArray(v) ? 16 + 8 * v.length : 24;
  if (Array.isArray(v)) for (const x of v) n += approxBytes(x);
  else for (const k in v) n += 16 + approxBytes(v[k]);
  return n;
}

// Merges intervals [{start,end}], joining overlapping and adjacent ones.
function union(list) {
  const out = [];
  for (const w of [...list].sort((a, b) => a.start.localeCompare(b.start))) {
    const last = out.at(-1);
    if (last && w.start <= shiftDate(last.end, 1)) last.end = w.end > last.end ? w.end : last.end;
    else out.push({ ...w });
  }
  return out;
}

// snapshots: [{ id, table, copies, mtime }]. Pure: same input, same output.
// folderComplete: false when another candidate of this kind was skipped or a limit was hit (confirmations are then refused).
export function reconcileExports(kind, snapshots, { today, confirmations = [], dedicatedFolder = false, folderComplete = true } = {}) {
  const snaps = [...snapshots].sort((a, b) => a.id.localeCompare(b.id)).map((s) => {
    const spans = new Map();
    let doneFirst, doneLast, first, last;
    for (const r of s.table.rows) {
      const sk = spanKeyOf(kind, r);
      const sp = spans.get(sk) ?? spans.set(sk, { first: r.date, last: r.date }).get(sk);
      if (r.date < sp.first) sp.first = r.date;
      if (r.date > sp.last) sp.last = r.date;
      if (!first || r.date < first) first = r.date;
      if (!last || r.date > last) last = r.date;
      if (isDone(kind, r)) {
        if (!sp.lastDone || r.date > sp.lastDone) sp.lastDone = r.date;
        if (!doneFirst || r.date < doneFirst) doneFirst = r.date;
        if (!doneLast || r.date > doneLast) doneLast = r.date;
      }
    }
    return { ...s, spans, first, last, doneFirst, doneLast };
  });
  const warnings = [];
  if (snaps.some((s) => s.table.issues.invalid_rows)) warnings.push('invalid_rows');
  if (snaps.some((s) => s.table.issues.invalid_values)) warnings.push('invalid_values');

  // Athlete boundary. Content similarity is never proof: only a shared athlete id or the user's folder choice.
  let identity;
  const pairs = [];
  for (let i = 0; i < snaps.length; i++)
    for (let j = i + 1; j < snaps.length; j++) {
      const a = snaps[i].table.athletes, b = snaps[j].table.athletes;
      const c = ATHLETE_PRECEDENCE.find((k) => a[k]?.values.size && b[k]?.values.size);
      if (!c) pairs.push('unproven');
      else if ([...a[c].values][0] !== [...b[c].values][0]) pairs.push('differ');
      else pairs.push(a[c].blanks || b[c].blanks ? 'unproven' : 'same'); // a column filled on some rows only is no proof
    }
  if (snaps.some((s) => Object.values(s.table.athletes).some((a) => a.values.size > 1))) identity = { status: 'conflict', reason: 'multi_athlete_file' };
  else if (pairs.includes('differ')) identity = { status: 'conflict', reason: 'athlete_ids_differ' };
  else if (snaps.length <= 1) identity = { status: 'single', basis: 'one_snapshot' };
  else if (pairs.every((p) => p === 'same')) identity = { status: 'single', basis: 'athlete_id' };
  else if (dedicatedFolder) identity = { status: 'single', basis: 'dedicated_folder' };
  else identity = { status: 'ambiguous', reason: 'no_common_athlete_id' };
  const listing = snaps.map((s) => ({
    id: s.id, modified: s.mtime ? localDate(new Date(s.mtime)) : undefined, copies: s.copies, rows: s.table.rows.length,
    invalid_rows: s.table.issues.invalid_rows, invalid_values: s.table.issues.invalid_values, complete: s.table.complete,
    observed: s.first ? { first: s.first, last: s.last } : null,
    ...(kind === 'workouts' ? { last_completed: s.doneLast ?? null } : {}),
  }));

  // Coverage confirmation: one Workout Summary, the only snapshot present, exact content. It adds evidence
  // that rest days inside the window are real; it never settles differences between files.
  const reliable = [];
  const confirmationResults = !Array.isArray(confirmations) ? refuseAll(confirmations) : confirmations.map((c) => {
    const s = snaps.find((x) => x.id === c?.snapshot);
    const reason = !s ? 'unknown_snapshot'
      : kind !== 'workouts' ? 'not_workout_summary'
      : !folderComplete ? 'folder_incomplete'
      : snaps.length !== 1 ? 'multiple_snapshots'
      : identity.status !== 'single' ? 'ambiguous_identity'
      : !s.table.complete ? 'incomplete_file'
      : !isDay(c.start) || !isDay(c.end) || c.start > c.end || c.start > today ? 'invalid_dates'
      // Rows after today never contradict (the TSS column may hold planned scores: unverified); past
      // non-planned rows outside the window do.
      : s.table.rows.some((r) => r.date <= today && r.status !== 'planned' && (r.date < c.start || r.date > c.end)) ? 'contradicts_content'
      : reliable.length ? 'duplicate' : null;
    if (!reason) reliable.push({ start: c.start, end: c.end < today ? c.end : today }); // never claims the future
    return { snapshot: c?.snapshot, accepted: !reason, ...(reason ? { reason } : {}) };
  });
  if (identity.status !== 'single') {
    return {
      kind, status: 'conflict', action: 'isolate_folder', identity, snapshots: listing, records: [], disputes: [],
      coverage: null, reconciliation: null, confirmations: confirmationResults, warnings,
    };
  }

  const ids = kind === 'workouts' && snaps.every((s) => s.table.idReliable);
  const groups = new Map();
  for (const s of snaps)
    for (const r of s.table.rows) {
      const k = keyOf(kind, r, ids);
      const g = groups.get(k) ?? groups.set(k, { r, by: new Map() }).get(k);
      (g.by.get(s.id) ?? g.by.set(s.id, []).get(s.id)).push(r);
    }
  const records = [], disputes = [];
  const stats = { merged: 0, disputed: 0 };
  for (const { r: sample, by } of groups.values()) {
    const sk = spanKeyOf(kind, sample);
    const all = [...by.values()].flat();
    const dates = [...new Set(all.map((r) => r.date))].sort(); // a workout matched by id may have moved
    const anyDone = all.some((r) => isDone(kind, r));
    const knows = (s) => {
      const sp = s.spans.get(sk);
      return !!sp && dates.some((d) => d >= sp.first && d <= ((anyDone ? sp.lastDone : sp.last) ?? ''));
    };
    const versions = new Map(); // sorted fingerprints -> { snapshots, rows }
    for (const s of snaps) {
      const rows = by.get(s.id);
      if (!rows && !knows(s)) continue;
      const list = (rows ?? []).slice().sort((a, b) => fp(a).localeCompare(fp(b)));
      const sig = list.map(fp).join('\n');
      (versions.get(sig) ?? versions.set(sig, { snapshots: [], rows: list }).get(sig)).snapshots.push(s.id);
    }
    const vs = [...versions.values()];
    if (vs.length === 1) {
      for (const r of vs[0].rows) records.push({ ...r, sources: vs[0].snapshots.slice(0, MAX_IDS), source_count: vs[0].snapshots.length });
      if (vs[0].snapshots.length > 1) stats.merged++;
      continue;
    }
    stats.disputed++;
    disputes.push({
      date: dates[0], dates, ...(kind === 'metrics' ? { time: sample.time, type: sample.type } : { type: sample.type, title: sample.title }),
      kind: vs.some((v) => !v.rows.length) ? 'presence' : 'values',
      affects_completed: kind === 'workouts' && anyDone,
      versions: vs.map((v) => ({ snapshots: v.snapshots.slice(0, MAX_IDS), snapshot_count: v.snapshots.length, records: v.rows })),
    });
  }
  const order = (a, b) => a.date.localeCompare(b.date) || (a.time ?? '').localeCompare(b.time ?? '') || a.type.localeCompare(b.type) || (a.title ?? '').localeCompare(b.title ?? '') || fp(a).localeCompare(fp(b));
  records.sort(order);
  disputes.sort(order);

  const span = (list) => (list.length ? { first: list[0].date, last: list.at(-1).date, count: list.length } : null);
  const allDays = [...new Set([...records.map((r) => r.date), ...disputes.flatMap((d) => d.dates)])].sort();
  const disputedRows = disputes.flatMap((d) => d.versions.flatMap((v) => v.records));
  const inferred = union(snaps.filter((s) => s.doneFirst).map((s) => ({ start: s.doneFirst, end: s.doneLast })));
  const known = union([...inferred, ...reliable]); // a gap is a day neither inferred nor confirmed
  const coverage = {
    newest_file_modified: snaps.length ? localDate(new Date(Math.max(...snaps.map((s) => s.mtime ?? 0)))) : null,
    observed: allDays.length ? { first: allDays[0], last: allDays.at(-1), days: allDays.length } : null,
    reliable,
    inferred,
    gaps: known.slice(1).map((w, i) => ({ start: shiftDate(known[i].end, 1), end: shiftDate(w.start, -1) })),
    disputed_days: [...new Set(disputes.filter((d) => kind === 'metrics' || d.affects_completed).flatMap((d) => d.dates))].sort(),
  };
  if (kind === 'workouts') {
    const done = records.filter((r) => r.status === 'completed');
    const planned = records.filter((r) => r.status === 'planned');
    const scored = done.filter((r) => r.tss != null);
    const observedScores = records.filter((r) => r.status === 'unknown' && r.tss != null && r.date <= today);
    Object.assign(coverage, {
      completed: span(done),
      scored: { last: scored.at(-1)?.date ?? null, count: scored.length }, // completed workouts with TSS
      observed_scores: { last: observedScores.at(-1)?.date ?? null, count: observedScores.length, days: [...new Set(observedScores.map((r) => r.date))] }, // TSS without completion evidence
      planned: { ...(span(planned) ?? { first: null, last: null, count: 0 }), after_today: planned.filter((r) => r.date > today).length },
      unknown: records.filter((r) => r.status === 'unknown').length,
      // days holding a row whose completion evidence or score is unusable: never rest, never reliable
      invalid_days: [...new Set([...records, ...disputedRows].filter((r) => r.invalid_evidence || r.tss_invalid).map((r) => r.date))].sort(),
      unscored_days: [...new Set(done.filter((r) => r.tss == null).map((r) => r.date))],
    });
  } else {
    const types = {};
    for (const r of [...records, ...disputes]) {
      const t = (types[r.type] ??= { first: r.date, last: r.date, count: 0 });
      if (r.date < t.first) t.first = r.date;
      if (r.date > t.last) t.last = r.date;
      t.count++;
    }
    coverage.types = types;
  }
  return {
    kind, status: !records.length && !disputes.length ? 'empty' : 'ok', identity, snapshots: listing, records, disputes,
    coverage, reconciliation: stats, confirmations: confirmationResults, warnings,
  };
}

// ---------- folder store ----------

// Reads the listed size plus one byte, never more than max + 1: null if over max, 'changed' if the file grew,
// shrank or was replaced after it was listed (not cached, so the next call reads it again).
export async function readBounded(path, size, max) {
  const fh = await open(path, 'r');
  try {
    const buf = Buffer.alloc(Math.min(size, max) + 1);
    let n = 0, r;
    while (n < buf.length && (r = await fh.read(buf, n, buf.length - n, n)).bytesRead) n += r.bytesRead;
    return n > max ? null : n !== size ? 'changed' : buf.subarray(0, n); // grew, shrank or was replaced
  } finally {
    await fh.close();
  }
}

// Reads exports from one folder on demand. Parsed files and the last view per kind are cached in memory
// within maxCacheBytes; files are re-read when size, mtime, ctime or inode change. Call read() on each tool
// call: it detects additions, edits and removals itself. Calls are serialized. Returned views are shared:
// do not mutate them.
export function createExportStore({ dir, limits = {}, dedicatedFolder = false, now = () => new Date() }) {
  const L = { ...EXPORT_LIMITS, ...limits };
  const files = new Map(); // path -> { key, kind, cost, units, skips }  (insertion order = LRU)
  let fileBytes = 0, viewBytes = 0;
  const last = {}; // kind -> { paths, progress, viewKey, view, cost }
  const fit = () => { // evict least recently used files, then views, until within budget
    for (const [p, e] of files) {
      if (fileBytes + viewBytes <= L.maxCacheBytes) return;
      files.delete(p), (fileBytes -= e.cost);
    }
    for (const st of Object.values(last)) if (fileBytes + viewBytes > L.maxCacheBytes && st.view) (viewBytes -= st.cost), (st.view = null);
  };

  async function discover(kind) {
    if (!dir) return { error: 'folder_missing' };
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (e) {
      return { error: e.code === 'ENOENT' || e.code === 'ENOTDIR' ? 'folder_missing' : 'folder_unreadable' };
    }
    const found = [], skipped = {};
    const bump = (r) => (skipped[r] = (skipped[r] ?? 0) + 1);
    for (const e of entries) { // withFileTypes does not follow links: a link is neither a file nor a folder
      const m = PREFIX.exec(e.name);
      if (m && kindOf(m[1]) === kind && e.isFile() && /\.zip$/i.test(e.name)) found.push({ path: join(dir, e.name), zip: true });
      else if (m && kindOf(m[1]) === kind && e.isDirectory()) { // extracted by the browser: its own files, one level
        const inner = await readdir(join(dir, e.name), { withFileTypes: true }).catch(() => null);
        const csvs = inner?.filter((f) => f.isFile() && LOOSE_CSV.test(f.name)) ?? [];
        if (!inner) bump('unreadable');
        else if (inner.length > L.maxEntries) bump('too_many_entries');
        else if (!csvs.length) bump('unrecognized');
        else for (const f of csvs) found.push({ path: join(dir, e.name, f.name), zip: false });
      } else if (e.isFile()) {
        const c = LOOSE_CSV.exec(e.name);
        if (c && kindOf(c[1]) === kind) found.push({ path: join(dir, e.name), zip: false });
      }
    }
    const out = [];
    for (const f of found) {
      const s = await lstat(f.path).catch(() => null);
      if (!s?.isFile()) { if (s === null) bump('unreadable'); continue; }
      out.push({ ...f, size: s.size, mtime: s.mtimeMs, stamp: `${s.size}:${s.mtimeMs}:${s.ctimeMs}:${s.ino}` });
    }
    // newest first, so limits keep the most recent exports; ties by path for a stable order
    out.sort((a, b) => b.mtime - a.mtime || (a.path < b.path ? -1 : 1));
    return { files: out, skipped };
  }

  async function load(f, today, kind) {
    const key = `${f.stamp}:${today}`; // ctime and inode catch a same-size replacement that kept its mtime
    const hit = files.get(f.path);
    if (hit?.key === key) {
      files.delete(f.path), files.set(f.path, hit); // most recently used
      return hit;
    }
    const entry = { key, kind, cost: 0, units: [], skips: [] };
    const max = f.zip ? L.maxFileBytes : Math.min(L.maxFileBytes, L.maxEntryBytes);
    const buf = await readBounded(f.path, f.size, max).catch(() => undefined);
    let texts = [];
    if (buf === undefined) return { ...entry, key: null, skips: ['unreadable'] }; // locked or vanished: not cached, retried next call
    if (buf === 'changed') return { ...entry, key: null, skips: ['changing'] }; // not cached
    else if (buf === null) entry.skips.push('too_large');
    else if (!f.zip) texts = [buf.toString('utf8')];
    else {
      try {
        const want = (n) => { // one level at most, no absolute, parent, dot, empty, backslash or NUL segments
          const seg = n.split('/');
          return !/[\\\0]/.test(n) && seg.length <= 2 && seg[0] !== '__MACOSX' && !seg.some((x) => x === '' || x === '.' || x === '..') && LOOSE_CSV.test(seg.at(-1));
        };
        texts = readZip(buf, { want, maxEntries: L.maxEntries, maxEntryBytes: L.maxEntryBytes, maxTotalBytes: L.maxArchiveBytes }).map((x) => x.data.toString('utf8'));
        if (!texts.length) entry.skips.push('unrecognized');
      } catch (e) {
        if (!(e instanceof ZipError)) throw e;
        entry.skips.push(e.code === 'too_large' || e.code === 'too_many_entries' || e.code === 'corrupt' ? e.code : 'unsupported');
      }
    }
    for (const text of texts) {
      const table = parseExportTable(text, { today, maxRows: L.maxRows, maxCells: L.maxCells });
      const cost = text.length * 3 + 256; // shortcut: estimated, not measured heap; measure if limits get tight
      if (!table.kind) entry.skips.push(table.reason);
      else entry.units.push({ id: hash(text).slice(0, 16), table, cost }), (entry.cost += cost);
    }
    if (hit) files.delete(f.path), (fileBytes -= hit.cost);
    if (entry.cost <= L.maxCacheBytes) files.set(f.path, entry), (fileBytes += entry.cost), fit();
    return entry;
  }

  async function view(kind, { confirmations = [], only } = {}) {
    const today = localDate(now());
    const base = { kind, today, records: [], disputes: [], snapshots: [], coverage: null, skipped: {}, limits_hit: [], warnings: [], confirmations: [] };
    const found = await discover(kind);
    if (found.error) {
      for (const [p, e] of files) if (e.kind === kind) files.delete(p), (fileBytes -= e.cost); // folder gone: release its cache
      if (last[kind]?.view) viewBytes -= last[kind].cost;
      delete last[kind];
      return { ...base, status: 'unavailable', reason: found.error, confirmations: refuseAll(confirmations) };
    }
    const skipped = { ...found.skipped }, hits = new Set(), unread = new Set(); // unread: left out by a limit
    const bump = (r) => (skipped[r] = (skipped[r] ?? 0) + 1);
    let list = found.files;
    if (list.length > L.maxFiles) list.slice(L.maxFiles).forEach((f) => bump('file_limit') + unread.add(f.path)), (list = list.slice(0, L.maxFiles)), hits.add('files');
    const snaps = new Map(), paths = new Map();
    let bytes = 0, rows = 0, cells = 0;
    for (const f of list) {
      if (f.size > (f.zip ? L.maxFileBytes : Math.min(L.maxFileBytes, L.maxEntryBytes))) { bump('too_large'); continue; } // costs no budget
      if (bytes + f.size > L.maxScanBytes) { bump('scan_limit'), hits.add('bytes'), unread.add(f.path); continue; } // a smaller later file may still fit
      if (snaps.size >= L.maxSnapshots) { bump('snapshot_limit'), hits.add('snapshots'), unread.add(f.path); continue; } // older files: not read
      bytes += f.size;
      const entry = await load(f, today, kind);
      entry.skips.forEach(bump);
      if (entry.skips.includes('too_many_rows')) hits.add('rows');
      if (entry.skips.includes('too_many_cells')) hits.add('cells');
      paths.set(f.path, entry.units.map((u) => u.id).join());
      for (const u of entry.units) {
        if (u.table.kind !== kind) { bump('wrong_kind'); continue; }
        if (only && u.id !== only) continue;
        const s = snaps.get(u.id);
        if (s) { s.copies++, (s.mtime = Math.max(s.mtime, f.mtime)); continue; }
        if (snaps.size >= L.maxSnapshots) { bump('snapshot_limit'), hits.add('snapshots'); continue; }
        if (rows + u.table.rows.length > L.maxRows) { bump('row_limit'), hits.add('rows'); continue; }
        if (cells + u.table.cells > L.maxCells) { bump('cell_limit'), hits.add('cells'); continue; }
        rows += u.table.rows.length, (cells += u.table.cells);
        snaps.set(u.id, { id: u.id, table: u.table, copies: 1, mtime: f.mtime });
      }
    }
    const present = new Set(found.files.map((f) => f.path));
    for (const [p, e] of files) if (e.kind === kind && !present.has(p)) files.delete(p), (fileBytes -= e.cost); // file gone
    const state = last[kind];
    const viewKey = JSON.stringify([today, only, [...snaps.values()].map((s) => [s.id, s.copies, s.mtime]).sort(), skipped, [...hits], unread.size, confirmations, dedicatedFolder]);
    let core = !only && state?.viewKey === viewKey ? state.view : null;
    const incomplete = Object.keys(skipped).length > 0 || hits.size > 0;
    if (!core) {
      if (!snaps.size) {
        core = { ...base, status: incomplete ? 'partial' : 'none', confirmations: refuseAll(confirmations), ...(only ? { reason: 'snapshot_not_found' } : {}) };
      } else {
        const r = reconcileExports(kind, [...snaps.values()], { today, confirmations, dedicatedFolder, folderComplete: !incomplete });
        const partial = incomplete || r.warnings.length; // warnings: invalid_rows, invalid_values
        core = { ...base, ...r, today, status: (r.status === 'ok' || r.status === 'empty') && partial ? 'partial' : r.status };
      }
      core.skipped = skipped, (core.limits_hit = [...hits]);
      if (unread.size) (core.unread_files = unread.size), (core.action ??= 'remove_older_exports');
    }
    if (only) return core; // single-snapshot reads leave change tracking and the retained view alone
    const progress = kind === 'workouts' ? core.coverage?.completed?.last : core.coverage?.observed?.last;
    const prev = state?.paths ?? new Map();
    for (const p of unread) if (prev.has(p)) paths.set(p, prev.get(p)); // still on disk: not removed, not edited
    const changes = {
      added: [...paths.keys()].filter((p) => !prev.has(p)).length,
      edited: [...paths].filter(([p, ids]) => prev.has(p) && prev.get(p) !== ids).length,
      removed: [...prev.keys()].filter((p) => !paths.has(p)).length,
      unread: unread.size,
      coverage_advanced: !!progress && (!state?.progress || progress > state.progress),
    };
    if (state?.view) viewBytes -= state.cost;
    const cost = state?.view === core ? state.cost : approxBytes(core); // measured once per rebuilt view
    const keep = cost <= L.maxCacheBytes;
    last[kind] = { paths, progress: progress ?? state?.progress, viewKey, view: keep ? core : null, cost };
    if (keep) (viewBytes += cost), fit();
    return { ...core, changes };
  }

  let queue = Promise.resolve();
  const serial = (fn) => (queue = queue.then(fn, fn)); // one read at a time keeps cache and change tracking consistent
  return {
    read: (kind, opts) => serial(() => view(kind, opts)),
    readSnapshot: (kind, id) => serial(() => view(kind, { only: id })),
    stats: () => ({ cacheBytes: fileBytes + viewBytes, viewBytes, files: files.size }),
  };
}
