// TrainingPeaks for Claude Desktop. TrainingPeaks has no API for individuals, so this reads the two
// things a Premium athlete can get legitimately:
//   1. the calendar link (iCal feed): planned workouts, ~5 days back to 14 days ahead, fetched live;
//   2. the newest "Export Data" files (workout summary CSV, metrics CSV) in a folder, Downloads by default.
import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod';
import { readdir, stat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { unzipSync, strFromU8 } from 'fflate';
import { UserError, READ_ONLY, day, run, daysBetween, shiftDate, localDate } from './shared.js';

const setting = (v) => (v ?? '').trim().replace(/^\$\{.*\}$/, ''); // an unset optional setting may arrive as the literal placeholder
const CALENDAR_LINK = setting(process.env.TP_CALENDAR_LINK);
const EXPORT_DIR = setting(process.env.TP_EXPORT_DIR);
const MAX_FILE_BYTES = 300 * 1024 * 1024;
const STALE_DAYS = 7;

const HOW_TO_LINK =
  'Tell the user how to fix it: 1) in TrainingPeaks on the web, open Settings > Account > Calendar and copy the calendar link (it starts with webcal://), ' +
  '2) in Claude Desktop open Settings > Extensions, click TrainingPeaks, paste it into "Calendar link" and save, 3) switch the extension off and on again.';
const HOW_TO_EXPORT =
  `Tell the user how to fix it: in TrainingPeaks on the web, open Settings > Export Data, choose the last 12 months and export the workout summary and the metrics. ` +
  `Leave the downloaded files in ${EXPORT_DIR || 'the Downloads folder'}: this extension finds the newest ones by itself.`;

const server = new McpServer(
  { name: 'trainingpeaks', version: '0.3.0' },
  {
    instructions:
      "These tools read the user's own TrainingPeaks data, read-only, from two sources. " +
      'tp_planned_workouts reads the live TrainingPeaks calendar (about 5 days back to 14 days ahead). ' +
      "tp_workouts, tp_training_load and tp_metrics read the newest TrainingPeaks export file on the user's computer, so they are only as fresh as that export; each result says how old it is. " +
      'Fitness (CTL), fatigue (ATL) and form (TSB) are computed here from TSS with the standard 42/7-day formulas and can differ slightly from TrainingPeaks\' own chart. ' +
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

server.registerTool(
  'tp_planned_workouts',
  {
    title: 'TrainingPeaks planned workouts',
    description: "Planned workouts from the user's TrainingPeaks calendar (live; TrainingPeaks shares about 5 days back to 14 days ahead), with the coach's description.",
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
    description: 'Workouts from the newest TrainingPeaks export: title, type, planned vs actual duration/distance, TSS, IF, heart rate, power, and athlete/coach comments. Newest first.',
    inputSchema: z.object({
      ...range('Default: 28 days before end_date; end defaults to today.'),
      limit: z.number().int().min(1).max(200).default(50).describe('How many to return (max 200).'),
    }),
    annotations: READ_ONLY,
  },
  ({ start_date, end_date, limit }) =>
    run(async () => {
      const exp = await findExport('workouts');
      const [s, e] = pickRange(start_date, end_date, shiftDate(end_date ?? today(), -28), today());
      const rows = exp.rows.filter((r) => r._date >= s && r._date <= e).sort((a, b) => b._date.localeCompare(a._date));
      return { export: exp.info, workouts: rows.slice(0, limit).map(({ _date, ...r }) => r), more: rows.length > limit };
    }),
);

server.registerTool(
  'tp_training_load',
  {
    title: 'TrainingPeaks fitness, fatigue and form',
    description: 'Daily TSS with fitness (CTL, 42-day), fatigue (ATL, 7-day) and form (TSB), computed from the TSS in the newest TrainingPeaks export.',
    inputSchema: z.object(range('Default: 42 days before end_date; end defaults to the last day of the export or today.')),
    annotations: READ_ONLY,
  },
  ({ start_date, end_date }) =>
    run(async () => {
      const exp = await findExport('workouts');
      const tssCol = exp.headers.find((h) => h.toLowerCase() === 'tss');
      if (!tssCol) throw new UserError(`The TrainingPeaks export has no TSS column (columns: ${exp.headers.join(', ')}). ${HOW_TO_EXPORT}`);
      const tssByDay = new Map();
      for (const r of exp.rows) {
        const tss = Number.parseFloat(r[tssCol]);
        if (Number.isFinite(tss)) tssByDay.set(r._date, (tssByDay.get(r._date) ?? 0) + tss);
      }
      if (!tssByDay.size) throw new UserError(`The TrainingPeaks export has no workouts with TSS. ${HOW_TO_EXPORT}`);
      const first = [...tssByDay.keys()].sort()[0];
      const [s, e] = pickRange(start_date, end_date, shiftDate(end_date ?? today(), -42), end_date ?? today());
      const days = trainingLoad(tssByDay, first, e).filter((d) => d.date >= s);
      const warmup = shiftDate(first, 42);
      return {
        export: exp.info,
        note: s < warmup ? `Fitness starts from zero on ${first} (the first day in the export), so values before about ${warmup} read low.` : undefined,
        days,
      };
    }),
);

server.registerTool(
  'tp_metrics',
  {
    title: 'TrainingPeaks metrics',
    description: 'Health metrics logged in TrainingPeaks (e.g. HRV, sleep, weight, resting heart rate, mood, soreness), from the newest TrainingPeaks export.',
    inputSchema: z.object({
      ...range('Default: 28 days before end_date; end defaults to today.'),
      type: z.string().optional().describe('Only this metric type, e.g. HRV, Sleep Hours, Weight (matched case-insensitively).'),
    }),
    annotations: READ_ONLY,
  },
  ({ start_date, end_date, type }) =>
    run(async () => {
      const exp = await findExport('metrics');
      const [s, e] = pickRange(start_date, end_date, shiftDate(end_date ?? today(), -28), today());
      const typeCol = exp.headers.find((h) => h.toLowerCase() === 'type');
      const rows = exp.rows.filter((r) => r._date >= s && r._date <= e && (!type || r[typeCol]?.toLowerCase().includes(type.toLowerCase())));
      return { export: exp.info, metrics: rows.slice(-500).map(({ _date, ...r }) => r), more: rows.length > 500 };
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
  if ([401, 403, 404].includes(res.status)) throw new UserError(`TrainingPeaks did not accept the calendar link (it may have been reset, or Premium has ended). ${HOW_TO_LINK}`);
  if (!res.ok) throw new UserError(`TrainingPeaks returned HTTP ${res.status}. Try again in a few minutes.`);
  const text = await res.text();
  if (!text.includes('BEGIN:VCALENDAR')) throw new UserError(`That link did not return a calendar. ${HOW_TO_LINK}`);
  return parseIcs(text);
}

const NOISE = new Set(['UID', 'DTSTAMP', 'SEQUENCE', 'CREATED', 'LAST-MODIFIED', 'DTSTART', 'DTEND', 'SUMMARY', 'DESCRIPTION']);

export function parseIcs(text) {
  const events = [];
  let ev = null;
  for (const line of text.replace(/\r?\n[ \t]/g, '').split(/\r?\n/)) { // unfold wrapped lines first
    if (line === 'BEGIN:VEVENT') ev = {};
    else if (line === 'END:VEVENT') ev && events.push(ev), (ev = null);
    else if (ev) {
      const i = line.indexOf(':');
      if (i > 0) ev[line.slice(0, i).split(';')[0].toUpperCase()] = line.slice(i + 1).replace(/\\([\\;,nN])/g, (_, c) => (c === 'n' || c === 'N' ? '\n' : c));
    }
  }
  return events
    .map((e) => ({
      date: icsDay(e.DTSTART),
      title: e.SUMMARY,
      description: e.DESCRIPTION,
      ...Object.fromEntries(Object.entries(e).filter(([k]) => !NOISE.has(k)).map(([k, v]) => [k.toLowerCase(), v])),
    }))
    .filter((e) => e.date)
    .sort((a, b) => a.date.localeCompare(b.date));
}

// 20261215, 20261215T060000 (local) or 20261215T060000Z (UTC, shown as the local day).
function icsDay(v) {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?/.exec(v ?? '');
  if (!m) return undefined;
  if (!m[7]) return `${m[1]}-${m[2]}-${m[3]}`;
  return localDate(new Date(Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6])));
}

// --- export files ---

const cache = new Map(); // path -> { key, found }: zips are re-read only when they change

// Finds the newest TrainingPeaks export of a kind ('workouts' or 'metrics') among the CSV and ZIP
// files in the export folder, recognising them by their column names, not by file name.
async function findExport(kind) {
  if (!EXPORT_DIR) throw new UserError(`No export folder is set up. ${HOW_TO_EXPORT}`);
  let names;
  try {
    names = await readdir(EXPORT_DIR);
  } catch {
    throw new UserError(`Can't open the export folder ${EXPORT_DIR}. In Claude Desktop, check the TrainingPeaks extension's "Export folder" setting.`);
  }
  const files = [];
  for (const name of names.filter((n) => /\.(csv|zip)$/i.test(n))) {
    const path = join(EXPORT_DIR, name);
    const s = await stat(path).catch(() => null);
    if (s?.isFile() && s.size <= MAX_FILE_BYTES) files.push({ name, path, mtime: s.mtimeMs, size: s.size });
  }
  files.sort((a, b) => b.mtime - a.mtime);
  for (const f of files) {
    const key = `${f.mtime}:${f.size}`;
    if (cache.get(f.path)?.key !== key) cache.set(f.path, { key, found: await readExportFile(f.path) });
    const hit = cache.get(f.path).found.find((x) => x.kind === kind);
    if (hit) {
      const dates = hit.rows.map((r) => r._date).sort();
      const ageDays = Math.floor((Date.now() - f.mtime) / 86_400_000);
      return {
        ...hit,
        info: {
          file: f.name + (hit.inner ? ` (${hit.inner})` : ''),
          saved_on: localDate(new Date(f.mtime)),
          covers: dates.length ? `${dates[0]} to ${dates.at(-1)}` : 'no rows',
          note: ageDays > STALE_DAYS ? `This export is ${ageDays} days old. For newer data, ask the user to export again from TrainingPeaks (Settings > Export Data).` : undefined,
        },
      };
    }
  }
  throw new UserError(`No TrainingPeaks ${kind === 'workouts' ? 'workout summary' : 'metrics'} export was found in ${EXPORT_DIR}. ${HOW_TO_EXPORT}`);
}

async function readExportFile(path) {
  const buf = await readFile(path).catch(() => null);
  if (!buf) return [];
  if (!/\.zip$/i.test(path)) return classify(buf.toString('utf8'));
  let entries;
  try {
    entries = unzipSync(buf, { filter: (e) => /\.csv$/i.test(e.name) });
  } catch {
    return []; // not a readable zip: not ours
  }
  return Object.entries(entries).flatMap(([inner, bytes]) => classify(strFromU8(bytes)).map((x) => ({ ...x, inner })));
}

function classify(text) {
  const table = parseCsv(text);
  if (!table) return [];
  const has = (h) => table.headers.some((x) => x.toLowerCase() === h);
  const kind = has('workoutday') || (has('tss') && has('title')) ? 'workouts' : has('timestamp') && has('type') && has('value') ? 'metrics' : null;
  if (!kind) return [];
  const dateCol = table.headers.find((h) => ['workoutday', 'timestamp', 'date'].includes(h.toLowerCase()));
  const rows = table.rows.map((r) => ({ ...r, _date: toDay(r[dateCol]) })).filter((r) => r._date);
  return [{ kind, headers: table.headers, rows }];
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
    } else if (c === '"') quoted = true;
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

function toDay(v) {
  if (!v) return undefined;
  if (/^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10);
  const t = Date.parse(v);
  return Number.isNaN(t) ? undefined : localDate(new Date(t));
}

// Standard performance-management maths: CTL/ATL are exponentially weighted averages of daily TSS
// over 42 and 7 days; form (TSB) is the previous day's CTL minus the previous day's ATL.
export function trainingLoad(tssByDay, firstDay, lastDay) {
  const r1 = (x) => Math.round(x * 10) / 10;
  let ctl = 0, atl = 0;
  const out = [];
  for (const d of daysBetween(firstDay, lastDay, Infinity)) {
    const tsb = ctl - atl;
    const tss = tssByDay.get(d) ?? 0;
    ctl += (tss - ctl) / 42;
    atl += (tss - atl) / 7;
    out.push({ date: d, tss: r1(tss), ctl: r1(ctl), atl: r1(atl), tsb: r1(tsb) });
  }
  return out;
}

await server.connect(new StdioServerTransport());
