// TrainingPeaks export ingestion: discovery, strict parsing, normalization, reconciliation and coverage evidence.
// No MCP, calendar or load math here. Results never contain file names, paths or athlete identifiers.
//
// Rules (docs/PLAN-1.0.md, "TrainingPeaks ingestion"):
// - Only WorkoutExport-*/MetricsExport-* archives, their browser-extracted folders (one level), and loose
//   workouts.csv / metrics.csv are read, and only for the kind asked for. Tables must match the schema.
// - A snapshot is one CSV table, identified by a hash of its content: download copies count once.
// - Rows are matched across snapshots by day + type + title (metrics: day + time + type), keeping same-day multiplicity.
//   Differences are disputes, never silently resolved by file dates. Two resolutions are allowed:
//   an additive revision (one version holds every value of the others, e.g. planned -> completed),
//   and a user-confirmed complete export window for that exact content.
// - A snapshot is evidence that a completed workout is absent only up to its last completed workout;
//   an old export is not proof that later sessions never happened.
import { readdir, lstat, readFile } from 'node:fs/promises';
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
  maxCacheBytes: 128 * MiB, // parsed-file cache (estimated)
});

const PREFIX = /^(workout|metrics)export[-_ ]/i; // not WorkoutFileExport (raw FIT files)
const LOOSE_CSV = /^(workouts?|metrics)(?: ?\(\d+\))?\.csv$/i;
const kindOf = (word) => (/^workout/i.test(word) ? 'workouts' : 'metrics');
const norm = (h) => h.toLowerCase().replace(/[\s_]/g, '');
const NUM = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

// ---------- CSV ----------

// RFC 4180 CSV. Rows whose field count differs from the header are rejected (counted), never shifted.
// An unterminated quote means a partially written file: the whole table is refused.
export function parseCsvStrict(text) {
  const all = [];
  let row = [], field = '', quoted = false, bad = false, i = 0;
  if (text.charCodeAt(0) === 0xfeff) i = 1;
  for (; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') (field += '"'), i++;
      else {
        quoted = false;
        const n = text[i + 1];
        if (n !== undefined && n !== ',' && n !== '\n' && n !== '\r') bad = true; // "abc"def
      }
    } else if (c === '"' && field === '') quoted = true;
    else if (c === ',') row.push(field), (field = '');
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field), all.push({ row, bad }), (row = []), (field = ''), (bad = false);
    } else field += c; // a quote mid-field (5" stem) is just a character
  }
  if (quoted) return { headers: [], rows: [], invalidRows: 0, error: 'unterminated_quote' };
  if (field || row.length) row.push(field), all.push({ row, bad });
  const lines = all.filter((l) => l.row.some((x) => x !== ''));
  if (!lines.length || lines[0].row.length < 2 || lines[0].bad) return { headers: [], rows: [], invalidRows: 0, error: 'no_header' };
  const headers = lines[0].row.map((h) => h.trim());
  const rows = [];
  let invalidRows = 0;
  for (const l of lines.slice(1)) (l.bad || l.row.length !== headers.length ? invalidRows++ : rows.push(l.row));
  return { headers, rows, invalidRows };
}

// ---------- dates ----------

const validDay = (y, m, d) => {
  const t = new Date(Date.UTC(+y, m - 1, +d));
  return t.getUTCFullYear() === +y && t.getUTCMonth() === m - 1 && t.getUTCDate() === +d;
};
export const isDay = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && validDay(s.slice(0, 4), s.slice(5, 7), s.slice(8));
const hhmm = (d) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;

// ISO day, optionally with a time. No offset: a floating local time, kept as written.
// With Z or an offset: an instant, placed on the local day of this process.
function parseWhen(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/i.exec(v.trim());
  if (!m || !validDay(m[1], m[2], m[3])) return null;
  const date = `${m[1]}-${m[2]}-${m[3]}`;
  if (m[4] === undefined) return { date, time: null };
  if (+m[4] > 23 || +m[5] > 59 || +(m[6] ?? 0) > 59) return null;
  if (!m[7]) return { date, time: `${m[4]}:${m[5]}` };
  const off = m[7].toUpperCase() === 'Z' ? 'Z' : `${m[7].slice(0, 3)}:${m[7].slice(-2)}`;
  const t = new Date(`${date}T${m[4]}:${m[5]}:${m[6] ?? '00'}${off}`);
  return Number.isNaN(t.getTime()) ? null : { date: localDate(t), time: hhmm(t) };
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
  athletecomments: ['athlete_comments'], coachcomments: ['coach_comments'],
};
const ZONE = /^(hr|pwr)zone(\d{1,2})minutes$/;
const ATHLETE = new Set(['athlete', 'athletename', 'athleteid']);
const ACTUAL = ['hours', 'distance_m', 'hr_avg', 'power_avg', 'energy']; // evidence a workout was done
const PLANNED = ['planned_hours', 'planned_distance_m', 'description'];

// Recognises and normalises one CSV table. kind is null (with reason) when it is not a TrainingPeaks export.
export function parseExportTable(text, { today }) {
  const t = parseCsvStrict(text);
  if (t.error) return { kind: null, reason: 'malformed', rows: [] };
  const cols = t.headers.map(norm);
  if (new Set(cols).size !== cols.length) return { kind: null, reason: 'malformed', rows: [] };
  const has = (c) => cols.includes(c);
  const kind =
    has('workoutday') && has('workouttype') && has('title') && (has('tss') || has('timetotalinhours') || has('plannedduration')) ? 'workouts'
      : has('timestamp') && has('type') && has('value') ? 'metrics' : null;
  if (!kind) return { kind: null, reason: 'unrecognized', rows: [] };
  const issues = { invalid_rows: t.invalidRows, invalid_values: 0, ignored_columns: 0 };
  const athletes = new Set();
  const at = (c) => cols.indexOf(c);
  const num = (s) => {
    s = s.trim();
    if (s === '') return null;
    const n = NUM.test(s) ? Number(s) : NaN;
    if (Number.isFinite(n) && n >= 0) return n;
    issues.invalid_values++;
    return undefined; // present but unusable
  };
  const rows = [];
  if (kind === 'metrics') {
    const known = new Set(['timestamp', 'type', 'value']);
    issues.ignored_columns = cols.filter((c) => !known.has(c) && !ATHLETE.has(c)).length;
    for (const r of t.rows) {
      const when = parseWhen(r[at('timestamp')]);
      const type = r[at('type')].trim(), value = r[at('value')].trim();
      if (!when || !type || !value) { issues.invalid_rows++; continue; }
      const n = NUM.test(value) ? Number(value) : NaN;
      rows.push({ date: when.date, time: when.time, type, value, number: Number.isFinite(n) ? n : null });
      cols.forEach((c, i) => ATHLETE.has(c) && r[i].trim() && athletes.add(hash(r[i].trim().toLowerCase())));
    }
  } else {
    const map = cols.map((c) => (W_FIELDS[c] ? W_FIELDS[c] : ZONE.test(c) ? ['zone'] : c === 'workoutday' || ATHLETE.has(c) ? null : (issues.ignored_columns++, null)));
    for (const r of t.rows) {
      const d = /^(\d{4})-(\d{2})-(\d{2})(?:[ T][\d:.]+)?$/.exec(r[at('workoutday')].trim()); // a calendar day, taken as written
      if (!d || !validDay(d[1], d[2], d[3])) { issues.invalid_rows++; continue; }
      const o = { date: `${d[1]}-${d[2]}-${d[3]}`, title: '', type: '', status: 'unknown', tss: null };
      let hr = [], pwr = [];
      cols.forEach((c, i) => {
        const f = map[i];
        if (ATHLETE.has(c) && r[i].trim()) athletes.add(hash(r[i].trim().toLowerCase()));
        if (!f) return;
        if (f[0] === 'zone') {
          const z = ZONE.exec(c), v = num(r[i]);
          if (v != null) (z[1] === 'hr' ? hr : pwr)[z[2] - 1] = v;
          return;
        }
        if (!f[1]) return void (o[f[0]] = r[i].trim());
        const v = num(r[i]);
        if (v === undefined && f[0] === 'tss') o.tss_invalid = true; // a completed session whose score is unknown
        o[f[0]] = v ?? null;
      });
      if (hr.length) o.hr_zone_minutes = Array.from(hr, (x) => x ?? null);
      if (pwr.length) o.power_zone_minutes = Array.from(pwr, (x) => x ?? null);
      const did = ACTUAL.some((k) => o[k] > 0 || (k.endsWith('avg') && o[k] != null));
      if (did) o.status = o.date > today ? 'unknown' : 'completed'; // a "completed" future day is not trusted
      else if (o.tss == null && !o.tss_invalid && PLANNED.some((k) => o[k])) o.status = 'planned';
      for (const k of Object.keys(o)) if (o[k] === '' || (o[k] === null && k !== 'tss')) delete o[k];
      o.title ??= '', o.type ??= '';
      rows.push(o);
    }
  }
  return { kind, rows, issues, complete: issues.invalid_rows === 0, athletes };
}

const hash = (s) => createHash('sha256').update(s).digest('hex');

// ---------- reconciliation ----------

const keyOf = (kind, r) => (kind === 'metrics' ? `${r.date}|${r.time ?? ''}|${norm(r.type)}` : `${r.date}|${norm(r.type)}|${norm(r.title)}`);
const spanKeyOf = (kind, r) => (kind === 'metrics' ? norm(r.type) : '');
const isDone = (kind, r) => kind === 'metrics' || r.status === 'completed';
const fp = (r) => JSON.stringify(r);
// Same session in two exports, compared on what a second athlete could not share.
const idPrint = (kind, r) => (kind === 'metrics' ? `${r.date}|${norm(r.type)}|${r.value}` : `${r.date}|${norm(r.type)}|${r.hours}|${r.distance_m}|${r.tss}`);
const IDENTITY_MIN_ROWS = 3;

const covers = (w, d) => w && d >= w.start && d <= w.end;
const superset = (a, b) => Object.entries(b).every(([k, v]) => k === 'status' || v == null || v === '' || JSON.stringify(a[k]) === JSON.stringify(v));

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
export function reconcileExports(kind, snapshots, { today, confirmations = [], dedicatedFolder = false } = {}) {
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
  if (snaps.some((s) => !s.table.complete)) warnings.push('incomplete_file');

  // Athlete boundary: an athlete column that differs, or overlapping exports with nothing in common.
  let identity = { status: 'single' };
  const athletes = new Set(snaps.flatMap((s) => [...s.table.athletes]));
  if (snaps.some((s) => s.table.athletes.size > 1)) identity = { status: 'conflict', reason: 'multi_athlete_file' };
  else if (athletes.size > 1) identity = { status: 'conflict', reason: 'athlete_field_differs' };
  else {
    const prints = snaps.map((s) => s.table.rows.filter((r) => isDone(kind, r)).map((r) => [r.date, idPrint(kind, r)]));
    outer: for (let i = 0; i < snaps.length; i++)
      for (let j = i + 1; j < snaps.length; j++) {
        const lo = snaps[i].doneFirst > snaps[j].doneFirst ? snaps[i].doneFirst : snaps[j].doneFirst;
        const hi = snaps[i].doneLast < snaps[j].doneLast ? snaps[i].doneLast : snaps[j].doneLast;
        if (!lo || !hi || lo > hi) continue;
        const a = new Set(prints[i].filter(([d]) => d >= lo && d <= hi).map((x) => x[1]));
        const b = prints[j].filter(([d]) => d >= lo && d <= hi).map((x) => x[1]);
        if (a.size >= IDENTITY_MIN_ROWS && new Set(b).size >= IDENTITY_MIN_ROWS && !b.some((x) => a.has(x))) {
          identity = { status: 'ambiguous', reason: 'disjoint_overlap' };
          break outer;
        }
      }
  }
  const listing = snaps.map((s) => ({
    id: s.id, modified: s.mtime ? localDate(new Date(s.mtime)) : undefined, copies: s.copies, rows: s.table.rows.length,
    invalid_rows: s.table.issues.invalid_rows, complete: s.table.complete,
    observed: s.first ? { first: s.first, last: s.last } : null,
    ...(kind === 'workouts' ? { last_completed: s.doneLast ?? null } : {}),
  }));
  const blocked = identity.status === 'conflict' || (identity.status === 'ambiguous' && !dedicatedFolder);
  if (identity.status === 'ambiguous' && dedicatedFolder) warnings.push('disjoint_overlap');

  // Coverage confirmations: scoped to one snapshot's exact content.
  const byId = new Map(snaps.map((s) => [s.id, s]));
  const confirmed = new Map();
  const confirmationResults = confirmations.map((c) => {
    const s = byId.get(c?.snapshot);
    const reason = !s ? 'unknown_snapshot'
      : identity.status !== 'single' ? 'ambiguous_identity'
      : !s.table.complete ? 'incomplete_file'
      : !isDay(c.start) || !isDay(c.end) || c.start > c.end ? 'invalid_dates'
      : s.first && (s.first < c.start || s.last > c.end) ? 'contradicts_content'
      : confirmed.has(s.id) ? 'duplicate' : null;
    if (!reason) confirmed.set(s.id, { start: c.start, end: c.end });
    return { snapshot: c?.snapshot, accepted: !reason, ...(reason ? { reason } : {}) };
  });
  if (blocked) {
    return {
      kind, status: 'conflict', action: 'isolate_folder', identity, snapshots: listing, records: [], disputes: [],
      coverage: null, reconciliation: null, confirmations: confirmationResults, warnings,
    };
  }

  const groups = new Map();
  for (const s of snaps)
    for (const r of s.table.rows) {
      const k = keyOf(kind, r);
      const g = groups.get(k) ?? groups.set(k, { r, by: new Map() }).get(k);
      (g.by.get(s.id) ?? g.by.set(s.id, []).get(s.id)).push(r);
    }
  const records = [], disputes = [];
  const stats = { merged: 0, revised: 0, removed: 0, disputed: 0 };
  for (const { r: sample, by } of groups.values()) {
    const date = sample.date, sk = spanKeyOf(kind, sample);
    const anyDone = [...by.values()].flat().some((r) => isDone(kind, r));
    const knows = (s) => {
      if (covers(confirmed.get(s.id), date)) return true;
      const sp = s.spans.get(sk);
      return !!sp && date >= sp.first && date <= ((anyDone ? sp.lastDone : sp.last) ?? '');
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
    const emit = (v, revision) => {
      const sources = vs.filter((x) => x.rows.length).flatMap((x) => x.snapshots).sort();
      for (const r of v.rows) records.push({ ...r, sources: revision ? v.snapshots : sources, ...(revision ? { revision } : {}) });
    };
    if (vs.length === 1) { emit(vs[0]); if (vs[0].snapshots.length > 1) stats.merged++; continue; }
    const winners = vs.filter((v) => v.snapshots.some((id) => covers(confirmed.get(id), date)));
    if (winners.length === 1) {
      emit(winners[0], 'confirmed_export');
      winners[0].rows.length ? stats.revised++ : stats.removed++;
      continue;
    }
    if (!winners.length && vs.every((v) => v.rows.length === 1)) {
      const full = vs.find((v) => vs.every((o) => superset(v.rows[0], o.rows[0])));
      if (full) { emit(full, 'additive'); stats.revised++; continue; }
    }
    stats.disputed++;
    disputes.push({
      date, ...(kind === 'metrics' ? { time: sample.time, type: sample.type } : { type: sample.type, title: sample.title }),
      kind: vs.some((v) => !v.rows.length) ? 'presence' : 'values',
      affects_completed: kind === 'workouts' && anyDone,
      versions: vs.map((v) => ({ snapshots: v.snapshots, records: v.rows })),
    });
  }
  const order = (a, b) => a.date.localeCompare(b.date) || (a.time ?? '').localeCompare(b.time ?? '') || a.type.localeCompare(b.type) || (a.title ?? '').localeCompare(b.title ?? '') || fp(a).localeCompare(fp(b));
  records.sort(order);
  disputes.sort(order);

  const span = (list) => (list.length ? { first: list[0].date, last: list.at(-1).date, count: list.length } : null);
  const allDays = [...new Set([...records, ...disputes].map((r) => r.date))].sort();
  const inferred = union(snaps.filter((s) => s.doneFirst).map((s) => ({ start: s.doneFirst, end: s.doneLast })));
  const coverage = {
    newest_file_modified: snaps.length ? localDate(new Date(Math.max(...snaps.map((s) => s.mtime ?? 0)))) : null,
    observed: allDays.length ? { first: allDays[0], last: allDays.at(-1), days: allDays.length } : null,
    reliable: union([...confirmed.values()]),
    inferred,
    gaps: inferred.slice(1).map((w, i) => ({ start: shiftDate(inferred[i].end, 1), end: shiftDate(w.start, -1) })),
    disputed_days: [...new Set(disputes.filter((d) => kind === 'metrics' || d.affects_completed).map((d) => d.date))].sort(),
  };
  if (kind === 'workouts') {
    const done = records.filter((r) => r.status === 'completed');
    const planned = records.filter((r) => r.status === 'planned');
    const scored = done.filter((r) => r.tss != null);
    Object.assign(coverage, {
      completed: span(done),
      scored: { last: scored.at(-1)?.date ?? null, count: scored.length },
      planned: { ...(span(planned) ?? { first: null, last: null, count: 0 }), after_today: planned.filter((r) => r.date > today).length },
      unknown: records.filter((r) => r.status === 'unknown').length,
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

// Reads exports from one folder on demand. Parsed files are cached in memory by size and modification time;
// views are rebuilt only when the set of snapshots changes. Call read() on each tool call: it detects
// additions, edits and removals itself. Returned views are shared: do not mutate them.
export function createExportStore({ dir, limits = {}, dedicatedFolder = false, now = () => new Date() }) {
  const L = { ...EXPORT_LIMITS, ...limits };
  const files = new Map(); // path -> { key, cost, units, skips }  (insertion order = LRU)
  let cacheBytes = 0;
  const last = {}; // kind -> { paths, progress, viewKey, view }

  async function discover(kind) {
    if (!dir) return { error: 'folder_missing' };
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (e) {
      return { error: e.code === 'ENOENT' || e.code === 'ENOTDIR' ? 'folder_missing' : 'folder_unreadable' };
    }
    const found = [], skipped = {};
    for (const e of entries) { // withFileTypes does not follow links: a link is neither a file nor a folder
      const m = PREFIX.exec(e.name);
      if (m && kindOf(m[1]) === kind && e.isFile() && /\.zip$/i.test(e.name)) found.push({ path: join(dir, e.name), zip: true });
      else if (m && kindOf(m[1]) === kind && e.isDirectory()) {
        const inner = await readdir(join(dir, e.name), { withFileTypes: true }).catch(() => null);
        const csvs = inner?.filter((f) => f.isFile() && /\.csv$/i.test(f.name)) ?? [];
        if (!inner) skipped.unreadable = (skipped.unreadable ?? 0) + 1;
        else if (csvs.length > L.maxEntries) skipped.too_many_entries = (skipped.too_many_entries ?? 0) + 1;
        else for (const f of csvs) found.push({ path: join(dir, e.name, f.name), zip: false });
      } else if (e.isFile()) {
        const c = LOOSE_CSV.exec(e.name);
        if (c && kindOf(c[1]) === kind) found.push({ path: join(dir, e.name), zip: false });
      }
    }
    const out = [];
    for (const f of found) {
      const s = await lstat(f.path).catch(() => null);
      if (!s?.isFile()) { if (s === null) skipped.unreadable = (skipped.unreadable ?? 0) + 1; continue; }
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
    if (f.size > L.maxFileBytes || (!f.zip && f.size > L.maxEntryBytes)) entry.skips.push('too_large');
    else {
      const buf = await readFile(f.path).catch(() => null);
      let texts = [];
      if (!buf) entry.skips.push('unreadable');
      else if (!f.zip) texts = [buf.toString('utf8')];
      else {
        try {
          const want = (n) => /\.csv$/i.test(n) && !n.startsWith('__MACOSX/') && n.split('/').length <= 2;
          texts = readZip(buf, { want, maxEntries: L.maxEntries, maxEntryBytes: L.maxEntryBytes, maxTotalBytes: L.maxArchiveBytes }).map((x) => x.data.toString('utf8'));
        } catch (e) {
          if (!(e instanceof ZipError)) throw e;
          entry.skips.push(e.code === 'too_large' || e.code === 'too_many_entries' ? e.code : e.code === 'corrupt' ? 'corrupt' : 'unsupported');
        }
      }
      for (const text of texts) {
        const table = parseExportTable(text, { today });
        if (!table.kind) entry.skips.push(table.reason);
        else entry.units.push({ id: hash(text).slice(0, 16), table }), (entry.cost += text.length * 3 + 256);
      }
    }
    if (hit) cacheBytes -= hit.cost, files.delete(f.path);
    if (entry.cost <= L.maxCacheBytes) {
      files.set(f.path, entry), (cacheBytes += entry.cost);
      for (const [p, e] of files) {
        if (cacheBytes <= L.maxCacheBytes) break;
        files.delete(p), (cacheBytes -= e.cost);
      }
    }
    return entry;
  }

  async function view(kind, { confirmations = [], only } = {}) {
    const today = localDate(now());
    const base = { kind, today, records: [], disputes: [], snapshots: [], coverage: null, skipped: {}, limits_hit: [], warnings: [], confirmations: [] };
    const found = await discover(kind);
    if (found.error) return { ...base, status: 'unavailable', reason: found.error };
    const skipped = { ...found.skipped }, hits = new Set();
    const bump = (r) => (skipped[r] = (skipped[r] ?? 0) + 1);
    let list = found.files;
    if (list.length > L.maxFiles) list.slice(L.maxFiles).forEach(() => bump('file_limit')), (list = list.slice(0, L.maxFiles)), hits.add('files');
    const snaps = new Map(), paths = new Map();
    let bytes = 0, rows = 0;
    for (const f of list) {
      if ((bytes += f.size) > L.maxScanBytes) { bump('scan_limit'), hits.add('bytes'); continue; }
      const entry = await load(f, today, kind);
      entry.skips.forEach(bump);
      paths.set(f.path, entry.units.map((u) => u.id).join());
      for (const u of entry.units) {
        if (u.table.kind !== kind) { bump('wrong_kind'); continue; }
        if (only && u.id !== only) continue;
        const s = snaps.get(u.id);
        if (s) { s.copies++, (s.mtime = Math.max(s.mtime, f.mtime)); continue; }
        if (rows + u.table.rows.length > L.maxRows) { bump('row_limit'), hits.add('rows'); continue; }
        rows += u.table.rows.length;
        snaps.set(u.id, { id: u.id, table: u.table, copies: 1, mtime: f.mtime });
      }
    }
    const present = new Set(found.files.map((f) => f.path));
    for (const [p, e] of files) if (e.kind === kind && !present.has(p)) files.delete(p), (cacheBytes -= e.cost); // file gone
    const state = last[kind];
    const viewKey = JSON.stringify([today, only, [...snaps.values()].map((s) => [s.id, s.copies, s.mtime]).sort(), skipped, [...hits], confirmations, dedicatedFolder]);
    let core = state?.viewKey === viewKey ? state.view : null;
    if (!core) {
      if (!snaps.size) {
        core = { ...base, status: Object.keys(skipped).length ? 'partial' : 'none', ...(only ? { reason: 'snapshot_not_found' } : {}) };
      } else {
        const r = reconcileExports(kind, [...snaps.values()], { today, confirmations, dedicatedFolder: dedicatedFolder || !!only });
        const partial = Object.keys(skipped).length || hits.size || r.warnings.includes('incomplete_file');
        core = { ...base, ...r, today, status: r.status === 'ok' && partial ? 'partial' : r.status };
      }
      core.skipped = skipped, (core.limits_hit = [...hits]);
    }
    if (only) return core; // single-snapshot reads leave change tracking alone
    const progress = kind === 'workouts' ? core.coverage?.completed?.last : core.coverage?.observed?.last;
    const prev = state?.paths ?? new Map();
    const changes = {
      added: [...paths.keys()].filter((p) => !prev.has(p)).length,
      edited: [...paths].filter(([p, ids]) => prev.has(p) && prev.get(p) !== ids).length,
      removed: [...prev.keys()].filter((p) => !paths.has(p)).length,
      coverage_advanced: !!progress && (!state?.progress || progress > state.progress),
    };
    last[kind] = { paths, progress: progress ?? state?.progress, viewKey, view: core };
    return { ...core, changes };
  }

  return {
    read: (kind, opts) => view(kind, opts),
    readSnapshot: (kind, id) => view(kind, { only: id }),
    stats: () => ({ cacheBytes, files: files.size }),
  };
}
