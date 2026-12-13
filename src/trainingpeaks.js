// TrainingPeaks for Claude Desktop. TrainingPeaks has no API for individuals, so this reads the two
// things a Premium athlete can get legitimately:
//   1. the calendar link (iCal feed): planned workouts, ~5 days back to 14 days ahead;
//   2. TrainingPeaks "Export Data" files (WorkoutExport-*.zip / MetricsExport-*.zip) in a folder, Downloads by default.
import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod';
import { readdir, lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { unzipSync, strFromU8 } from 'fflate';
import { UserError, READ_ONLY, day, run, shiftDate, localDate } from './shared.js';

// Claude Desktop can pass an unset setting, or a default it did not fill in, as literal "${...}" text.
const setting = (v) => ((v ?? '').includes('${') ? '' : (v ?? '').trim());
const CALENDAR_LINK = setting(process.env.TP_CALENDAR_LINK);
const EXPORT_DIR = setting(process.env.TP_EXPORT_DIR) || join(homedir(), 'Downloads');
const MAX_FILE_BYTES = 50 * 1024 * 1024; // a 12-month summary export is a few MB
// Only TrainingPeaks' own export files are opened; everything else in the folder is ignored unread.
// Never WorkoutFileExport-* (raw FIT files, often hundreds of MB).
const EXPORT_NAME = /^((workout|metrics)export[-_ ].*\.zip|(workouts?|metrics)[^\\/]*\.csv)$/i;
const STALE_DAYS = 7;
const MAX_LOAD_DAYS = 1500; // ~4 years of fitness history is plenty and bounds the loop

const HOW_TO_LINK =
  'Tell the user how to fix it: 1) on trainingpeaks.com click your name (top right) > Settings > Account > Calendar and copy the calendar link (it starts with webcal://), ' +
  '2) in Claude Desktop open Settings > Extensions, click TrainingPeaks, paste it into "Calendar link" and save, 3) switch the extension off and on again.';
const HOW_TO_EXPORT =
  'Tell the user how to fix it: on trainingpeaks.com click your name (top right) > Settings > Export Data, choose up to the last 12 months, ' +
  `and export "Workout Summary" and "Custom Metrics" (not "Workout Files"). Leave the downloaded files in ${EXPORT_DIR}: this extension finds them by itself.`;

const server = new McpServer(
  { name: 'trainingpeaks', version: '0.3.1' },
  {
    instructions:
      "These tools read the user's own TrainingPeaks data, read-only, from two sources. " +
      'tp_planned_workouts reads the TrainingPeaks calendar (about 5 days back to 14 days ahead; TrainingPeaks updates it within a day). ' +
      "tp_workouts, tp_training_load and tp_metrics read the user's TrainingPeaks export files, so they are only as fresh as the newest export; each result says until when. " +
      "Fitness (CTL), fatigue (ATL) and form (TSB) are computed here from TSS with TrainingPeaks' published 42/7-day formulas and can differ slightly from TrainingPeaks' own chart. " +
      'If a tool says something is not set up, pass its fix-it steps to the user in plain, friendly language.',
  },
);

const range = (defaultText) => ({
  start_date: day.optional().describe(`First day, YYYY-MM-DD. ${defaultText}`),
  end_date: day.optional().describe('Last day, YYYY-MM-DD.'),
});
const pickRange = (start, end, defStart, defEnd) => {
  const s = start ?? defStart, e = end ?? defEnd;
  if (s > e) throw new UserError('start_date is after end_date.');
  return [s, e];
};
const today = () => localDate(new Date());
const ZONE_COLUMN = /zone\d/i; // 20 per-zone minute columns; large and rarely needed

server.registerTool(
  'tp_planned_workouts',
  {
    title: 'TrainingPeaks planned workouts',
    description: "Planned workouts from the user's TrainingPeaks calendar (about 5 days back to 14 days ahead), with the coach's description and planned time/distance.",
    inputSchema: z.object(range('Default: today; end defaults to 14 days ahead.')),
    annotations: READ_ONLY,
  },
  ({ start_date, end_date }) =>
    run(async () => {
      const [s, e] = pickRange(start_date, end_date, today(), shiftDate(today(), 14));
      return (await fetchCalendar()).filter((w) => w.date >= s && w.date <= e);
    }),
);

server.registerTool(
  'tp_workouts',
  {
    title: 'TrainingPeaks workouts',
    description: 'Workouts from the TrainingPeaks export: title, type, planned vs actual duration (hours) and distance, TSS, IF, heart rate, power, and athlete/coach comments. Newest first.',
    inputSchema: z.object({
      ...range('Default: 28 days before end_date; end defaults to today.'),
      limit: z.number().int().min(1).max(100).default(30).describe('How many to return (max 100).'),
      include_zones: z.boolean().default(false).describe('Also return minutes in each heart rate and power zone.'),
    }),
    annotations: READ_ONLY,
  },
  ({ start_date, end_date, limit, include_zones }) =>
    run(async () => {
      const exp = await loadExports('workouts');
      const [s, e] = pickRange(start_date, end_date, shiftDate(end_date ?? today(), -28), today());
      const rows = exp.rows.filter((r) => r._date >= s && r._date <= e).sort((a, b) => b._date.localeCompare(a._date));
      const shape = ({ _date, ...r }) => Object.fromEntries(Object.entries(r).filter(([k]) => include_zones || !ZONE_COLUMN.test(k)).map(([k, v]) => [k, round(v)]));
      return { export: exp.info, workouts: rows.slice(0, limit).map(shape), more: rows.length > limit };
    }),
);

server.registerTool(
  'tp_training_load',
  {
    title: 'TrainingPeaks fitness, fatigue and form',
    description: 'Daily TSS with fitness (CTL, 42-day), fatigue (ATL, 7-day) and form (TSB), computed from the TSS in the TrainingPeaks export.',
    inputSchema: z.object(range('Default: 42 days before end_date; end defaults to the day of the newest export.')),
    annotations: READ_ONLY,
  },
  ({ start_date, end_date }) =>
    run(async () => {
      const exp = await loadExports('workouts');
      const tssCol = exp.headers.find((h) => h.toLowerCase() === 'tss');
      if (!tssCol) throw new UserError(`The TrainingPeaks export has no TSS column (columns: ${exp.headers.join(', ')}). ${HOW_TO_EXPORT}`);
      const tssByDay = new Map();
      for (const r of exp.rows) {
        const tss = Number.parseFloat(r[tssCol]); // planned-only rows have an empty TSS
        if (Number.isFinite(tss)) tssByDay.set(r._date, (tssByDay.get(r._date) ?? 0) + tss);
      }
      if (!tssByDay.size) throw new UserError(`The TrainingPeaks export has no workouts with TSS. ${HOW_TO_EXPORT}`);
      // Days after the export was saved are unknown, not rest days: never extend past it.
      const dataUntil = exp.savedOn < today() ? exp.savedOn : today();
      const end = end_date && end_date < dataUntil ? end_date : dataUntil;
      const [s, e] = pickRange(start_date, end, shiftDate(end, -42), end);
      const firstTss = [...tssByDay.keys()].sort()[0];
      const first = firstTss > shiftDate(e, -MAX_LOAD_DAYS) ? firstTss : shiftDate(e, -MAX_LOAD_DAYS);
      const days = trainingLoad(tssByDay, first, e).filter((d) => d.date >= s);
      const warmup = shiftDate(first, 42);
      return {
        export: exp.info,
        notes: [
          end_date && end_date > dataUntil ? `The export only goes up to ${dataUntil}; ask the user to export again for later days.` : undefined,
          s < warmup ? `Fitness starts from zero on ${first} (the first day in the export), so values before about ${warmup} read low.` : undefined,
        ].filter(Boolean),
        days,
      };
    }),
);

server.registerTool(
  'tp_metrics',
  {
    title: 'TrainingPeaks metrics',
    description: 'Health metrics logged in TrainingPeaks (e.g. HRV, sleep, weight, resting heart rate, mood, soreness), from the TrainingPeaks export. Newest first; also lists the metric types available.',
    inputSchema: z.object({
      ...range('Default: 28 days before end_date; end defaults to today.'),
      type: z.string().optional().describe('Only this metric type, e.g. HRV, Sleep Hours, Weight (matched case-insensitively). See available_types.'),
    }),
    annotations: READ_ONLY,
  },
  ({ start_date, end_date, type }) =>
    run(async () => {
      const exp = await loadExports('metrics');
      const [s, e] = pickRange(start_date, end_date, shiftDate(end_date ?? today(), -28), today());
      const typeCol = exp.headers.find((h) => h.toLowerCase() === 'type');
      const inRange = exp.rows.filter((r) => r._date >= s && r._date <= e);
      const rows = inRange.filter((r) => !type || r[typeCol]?.toLowerCase().includes(type.toLowerCase())).sort((a, b) => b._date.localeCompare(a._date));
      return {
        export: exp.info,
        available_types: [...new Set(inRange.map((r) => r[typeCol]))].sort(),
        metrics: rows.slice(0, 500).map(({ _date, ...r }) => r),
        more: rows.length > 500,
      };
    }),
);

// --- calendar (iCal) ---

async function fetchCalendar() {
  if (!CALENDAR_LINK) throw new UserError(`No TrainingPeaks calendar link is set up yet. ${HOW_TO_LINK}`);
  const url = CALENDAR_LINK.replace(/^webcal:\/\//i, 'https://');
  if (!/^https?:\/\//i.test(url)) throw new UserError(`The calendar link should start with webcal:// or https://. ${HOW_TO_LINK}`);
  let res;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  } catch {
    throw new UserError('Could not reach TrainingPeaks. Check the internet connection and try again.');
  }
  // TrainingPeaks answers a reset or unknown link with HTTP 400 "Invalid key".
  if ([400, 401, 403, 404].includes(res.status)) throw new UserError(`TrainingPeaks did not accept the calendar link (it may have been reset, or Premium has ended). ${HOW_TO_LINK}`);
  if (!res.ok) throw new UserError(`TrainingPeaks returned HTTP ${res.status}. Try again in a few minutes.`);
  const text = await res.text();
  if (!text.includes('BEGIN:VCALENDAR')) throw new UserError(`That link did not return a calendar. ${HOW_TO_LINK}`);
  return parseIcs(text);
}

const NOISE = new Set(['UID', 'DTSTAMP', 'SEQUENCE', 'CREATED', 'LAST-MODIFIED', 'DTSTART', 'DTEND', 'SUMMARY', 'DESCRIPTION']);

export function parseIcs(text) {
  const events = [];
  let ev = null, nested = 0;
  for (const line of text.replace(/\r?\n[ \t]/g, '').split(/\r?\n/)) { // unfold wrapped lines first
    if (line === 'BEGIN:VEVENT') (ev = {}), (nested = 0);
    else if (line === 'END:VEVENT') ev && events.push(ev), (ev = null);
    else if (!ev) continue;
    else if (/^BEGIN:/i.test(line)) nested++; // e.g. a VALARM inside the event: not the workout's own fields
    else if (/^END:/i.test(line)) nested--;
    else if (!nested) {
      const m = /^((?:[^":]|"[^"]*")*):(.*)$/.exec(line); // the first colon outside quoted parameters
      if (m) ev[m[1].split(';')[0].toUpperCase()] = m[2].replace(/\\([\\;,nN])/g, (_, c) => (c === 'n' || c === 'N' ? '\n' : c));
    }
  }
  return events
    .map((e) => ({
      ...icsWhen(e.DTSTART),
      title: e.SUMMARY,
      description: e.DESCRIPTION,
      ...Object.fromEntries(Object.entries(e).filter(([k]) => !NOISE.has(k)).map(([k, v]) => [k.toLowerCase(), v])),
    }))
    .filter((e) => e.date)
    .sort((a, b) => (a.date + (a.time ?? '')).localeCompare(b.date + (b.time ?? '')));
}

// 20261215 (all day), 20261215T060000 (local or TZID) or 20261215T060000Z (UTC, shown in local time).
function icsWhen(v) {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?/.exec(v ?? '');
  if (!m) return {};
  if (!m[4]) return { date: `${m[1]}-${m[2]}-${m[3]}` };
  if (!m[7]) return { date: `${m[1]}-${m[2]}-${m[3]}`, time: `${m[4]}:${m[5]}` };
  const d = new Date(Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]));
  return { date: localDate(d), time: `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` };
}

// --- export files ---

const cache = new Map(); // path -> { key, found }: files are re-read only when they change

// All TrainingPeaks exports of a kind ('workouts' or 'metrics') in the export folder, merged:
// for each day, rows come from the newest export that covers that day.
async function loadExports(kind) {
  let names;
  try {
    names = await readdir(EXPORT_DIR);
  } catch {
    throw new UserError(
      `Can't open the export folder ${EXPORT_DIR}. On a Mac, allow Claude to access the Downloads folder ` +
        '(System Settings > Privacy & Security > Files and Folders > Claude). Otherwise check the TrainingPeaks extension\'s "Export folder" setting in Claude Desktop.',
    );
  }
  const files = [];
  for (const name of names.filter((n) => EXPORT_NAME.test(n))) {
    const path = join(EXPORT_DIR, name);
    const s = await lstat(path).catch(() => null); // lstat: never follow a link out of the folder
    if (s?.isFile() && s.size <= MAX_FILE_BYTES) files.push({ name, path, mtime: s.mtimeMs, size: s.size });
  }
  for (const p of cache.keys()) if (!files.some((f) => f.path === p)) cache.delete(p);
  files.sort((a, b) => b.mtime - a.mtime);

  const found = [];
  for (const f of files) {
    const key = `${f.mtime}:${f.size}`;
    if (cache.get(f.path)?.key !== key) cache.set(f.path, { key, found: await readExportFile(f.path) });
    for (const x of cache.get(f.path).found) if (x.kind === kind) found.push({ ...x, file: f.name + (x.inner ? ` (${x.inner})` : ''), mtime: f.mtime });
  }
  if (!found.length) throw new UserError(`No TrainingPeaks ${kind === 'workouts' ? 'workout summary' : 'metrics'} export was found in ${EXPORT_DIR}. ${HOW_TO_EXPORT}`);

  const rows = [], claimed = [];
  for (const x of found) { // newest first
    const dates = x.rows.map((r) => r._date).sort();
    const [lo, hi] = [dates[0], dates.at(-1)];
    rows.push(...x.rows.filter((r) => !claimed.some(([a, b]) => r._date >= a && r._date <= b)));
    claimed.push([lo, hi]);
  }
  const savedOn = localDate(new Date(found[0].mtime));
  const ageDays = Math.floor((Date.now() - found[0].mtime) / 86_400_000);
  const dates = rows.map((r) => r._date).sort();
  return {
    headers: found[0].headers,
    rows,
    savedOn,
    info: {
      files: found.map((x) => x.file),
      newest_export_saved_on: savedOn,
      covers: `${dates[0]} to ${dates.at(-1)}`,
      note: ageDays > STALE_DAYS ? `The newest export is ${ageDays} days old. For newer data, ask the user to export again from TrainingPeaks (Settings > Export Data).` : undefined,
    },
  };
}

async function readExportFile(path) {
  const buf = await readFile(path).catch(() => null);
  if (!buf) return [];
  if (!/\.zip$/i.test(path)) return classify(buf.toString('utf8'));
  let entries;
  try {
    entries = unzipSync(buf, { filter: (e) => /\.csv$/i.test(e.name) && e.originalSize <= MAX_FILE_BYTES });
  } catch {
    return []; // not a readable zip
  }
  return Object.entries(entries).flatMap(([inner, bytes]) => classify(strFromU8(bytes)).map((x) => ({ ...x, inner })));
}

// Recognises TrainingPeaks' workout summary (WorkoutDay, ..., TSS) and metrics (Timestamp, Type, Value) by their columns.
function classify(text) {
  const table = parseCsv(text);
  if (!table) return [];
  const cols = table.headers.map((h) => h.toLowerCase());
  const kind = cols.includes('workoutday') ? 'workouts' : cols.join() === 'timestamp,type,value' ? 'metrics' : null;
  if (!kind) return [];
  const dateCol = table.headers[cols.indexOf(kind === 'workouts' ? 'workoutday' : 'timestamp')];
  const rows = table.rows.map((r) => ({ ...r, _date: toDay(r[dateCol]) })).filter((r) => r._date);
  return rows.length ? [{ kind, headers: table.headers, rows }] : [];
}

// Minimal RFC 4180 CSV: quoted fields may hold commas, quotes ("") and line breaks.
export function parseCsv(text) {
  const rows = [];
  let row = [], field = '', quoted = false;
  text = text.replace(/^﻿/, '');
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') (field += '"'), i++;
      else quoted = false;
    } else if (c === '"' && field === '') quoted = true; // a quote mid-field (5" stem) is just a character
    else if (c === ',') row.push(field), (field = '');
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field), rows.push(row), (row = []), (field = '');
    } else field += c;
  }
  if (field || row.length) row.push(field), rows.push(row);
  const [head, ...body] = rows;
  if (!head || head.length < 2) return null;
  const headers = head.map((h) => h.trim());
  return { headers, rows: body.filter((r) => r.some((x) => x !== '')).map((r) => Object.fromEntries(headers.map((h, i) => [h, r[i] ?? '']))) };
}

// TrainingPeaks exports use ISO dates (2026-12-01, 2026-12-01 06:00:00). Anything else is skipped rather than guessed,
// because D/M vs M/D cannot be told apart.
const toDay = (v) => (/^\d{4}-\d{2}-\d{2}/.test(v ?? '') ? v.slice(0, 10) : undefined);

// Long decimals such as 1.85166668891907 hours become 1.85.
const round = (v) => (/^-?\d+\.\d{3,}$/.test(v) ? String(Math.round(Number(v) * 100) / 100) : v);

// TrainingPeaks' published PMC maths: CTL/ATL move 1/42 and 1/7 of the way towards each day's TSS;
// form (TSB) is the previous day's CTL minus the previous day's ATL.
export function trainingLoad(tssByDay, firstDay, lastDay) {
  const r1 = (x) => Math.round(x * 10) / 10;
  let ctl = 0, atl = 0;
  const out = [];
  for (let d = firstDay; d <= lastDay; d = shiftDate(d, 1)) {
    const tsb = ctl - atl;
    const tss = tssByDay.get(d) ?? 0;
    ctl += (tss - ctl) / 42;
    atl += (tss - atl) / 7;
    out.push({ date: d, tss: r1(tss), ctl: r1(ctl), atl: r1(atl), tsb: r1(tsb) });
  }
  return out;
}

await server.connect(new StdioServerTransport());
