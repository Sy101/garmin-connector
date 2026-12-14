// End-to-end: runs the built TrainingPeaks server against a fake calendar feed and a temp "Downloads" folder
// laid out like real TrainingPeaks exports (file names and columns as TrainingPeaks produces them).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile, utimes, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { zipSync, strToU8 } from 'fflate';
import { startMcp, killAll, data } from './mcp-client.js';

const ENTRY = 'trainingpeaks/server/index.mjs';
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const dayOffset = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return d; };
const ics = (d) => iso(d).replaceAll('-', '');
const setAge = (path, days) => utimes(path, dayOffset(-days), dayOffset(-days));
// A subset of the real 45-column header, quoted like TrainingPeaks writes it.
const HEADER = '"Title","WorkoutType","WorkoutDescription","PlannedDuration","WorkoutDay","CoachComments","TimeTotalInHours","HRZone1Minutes","TSS","IF"';
const workoutsZip = (rows) => zipSync({ 'workouts.csv': strToU8([HEADER, ...rows].join('\r\n')) });
let feed, link, home, dir;

before(async () => {
  const calendar = [
    'BEGIN:VCALENDAR', 'VERSION:2.0',
    'BEGIN:VEVENT', `DTSTART;VALUE=DATE:${ics(dayOffset(1))}`, 'SUMMARY:Bike: Sweet spot 3x15', 'DESCRIPTION:Warm up 15 min\\, then 3x15 at 90% FTP.\\nCool down',
    '  easy.', 'UID:1', // folded line: the first space is the fold marker, the second is content
    'BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:Reminder', 'END:VALARM', // must not overwrite the workout's description
    'END:VEVENT',
    'BEGIN:VEVENT', `DTSTART;TZID="(UTC+01:00) Amsterdam":${ics(dayOffset(3))}T061500`, 'SUMMARY:Run: Long run', 'UID:2', 'END:VEVENT',
    'BEGIN:VEVENT', `DTSTART;VALUE=DATE:${ics(dayOffset(-30))}`, 'SUMMARY:Old workout', 'UID:3', 'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');
  feed = createServer((req, res) => (req.url === '/ical/secret' ? res.end(calendar) : res.writeHead(400).end('Invalid key'))).listen(0, '127.0.0.1');
  await once(feed, 'listening');
  link = `http://127.0.0.1:${feed.address().port}/ical/secret`;

  // A fake home folder, so the default "Downloads" can be tested without touching the real one.
  home = await mkdtemp(join(tmpdir(), 'tp-home-'));
  dir = join(home, 'Downloads');
  await mkdir(dir);
  // Older full export: 120 days of 50 TSS, ending 30 days ago.
  const old = [];
  for (let n = 150; n >= 31; n--) old.push(`"Old ride ${n}","Bike","","1.5","${iso(dayOffset(-n))}","","1.5","10.0","50",".6"`);
  await writeFile(join(dir, 'WorkoutExport-Jane-full.zip'), workoutsZip(old));
  await setAge(join(dir, 'WorkoutExport-Jane-full.zip'), 30);
  // Newer short export (saved 2 days ago): 30 days of 100 TSS, one commented workout, one planned-only row.
  const recent = [];
  for (let n = 30; n >= 2; n--) recent.push(`"Ride ${n}","Bike","","1.5","${iso(dayOffset(-n))}","","1.85166668891907","12.3456789","100",".75"`);
  recent.push(`"Intervals","Bike","5x5, hard","1","${iso(dayOffset(-2))}","Great job, ""strong"" finish\nKeep it up","1","5","0",""`);
  recent.push(`"Planned ride","Bike","Easy spin","1","${iso(dayOffset(2))}","","","","",""`);
  await writeFile(join(dir, 'WorkoutExport-Jane-recent (1).zip'), workoutsZip(recent));
  await setAge(join(dir, 'WorkoutExport-Jane-recent (1).zip'), 2);
  await writeFile(join(dir, 'MetricsExport-Jane.zip'), zipSync({ 'metrics.csv': strToU8([
    '"Timestamp","Type","Value"',
    `"${iso(dayOffset(-2))} 00:00:00","HRV","62"`,
    `"${iso(dayOffset(-1))} 00:00:00","HRV","58"`,
    `"${iso(dayOffset(-1))} 00:00:00","Body Battery","Min : 25 / Max : 68 / Avg : 42"`,
  ].join('\r\n')) }));
  // Files that must never be opened or used.
  await writeFile(join(dir, 'bank-statement.csv'), '"WorkoutDay","Amount"\n"2026-01-01","5"');
  await writeFile(join(dir, 'WorkoutFileExport-Jane.zip'), workoutsZip([`"Raw","Bike","","1","${iso(dayOffset(-3))}","","1","","999",""`]));
  await writeFile(join(dir, 'WorkoutExport-broken.zip'), 'not a zip');
});
after(async () => { killAll(); feed.closeAllConnections(); feed.close(); await rm(home, { recursive: true, force: true }); });

// The export folder setting is left unset, exactly as Claude Desktop passes it, so the default Downloads is used.
const start = (env = {}) =>
  startMcp(ENTRY, { HOME: home, USERPROFILE: home, TP_CALENDAR_LINK: link, TP_EXPORT_DIR: '${user_config.tp_export_folder}', ...env });

test('lists the four TrainingPeaks tools, all read-only', async () => {
  const s = start();
  const { tools } = await s.list();
  assert.deepEqual(tools.map((t) => t.name).sort(), ['tp_metrics', 'tp_planned_workouts', 'tp_training_load', 'tp_workouts']);
  assert.ok(tools.every((t) => t.annotations.readOnlyHint));
  s.stop();
});

test('planned workouts: unfolded, unescaped, alarms ignored, quoted TZID handled', async () => {
  const s = start({ TP_TEST_ALLOW_LOOPBACK_HTTP: '1', NODE_OPTIONS: `--import=${pathToFileURL(join(process.cwd(), 'test', 'no-network.js')).href}` }); // synthetic loopback feed only; network guard on
  const r = await s.call('tp_planned_workouts');
  assert.ok(!r.isError, r.content[0].text);
  const w = data(r);
  assert.deepEqual(w.map((x) => x.title), ['Bike: Sweet spot 3x15', 'Run: Long run']); // the 30-day-old one is outside the default range
  assert.equal(w[0].description, 'Warm up 15 min, then 3x15 at 90% FTP.\nCool down easy.');
  assert.equal(w[0].action, undefined);
  assert.deepEqual([w[1].date, w[1].time, w[1].timing], [iso(dayOffset(3)), '06:15', 'unknown_zone']); // not an IANA zone: kept as written, flagged
  s.stop();
});

test('a reset calendar link (HTTP 400) gives fix-it steps', async () => {
  const s = start({ TP_CALENDAR_LINK: link.replace('secret', 'reset'), TP_TEST_ALLOW_LOOPBACK_HTTP: '1', NODE_OPTIONS: `--import=${pathToFileURL(join(process.cwd(), 'test', 'no-network.js')).href}` });
  const r = await s.call('tp_planned_workouts');
  assert.ok(r.isError);
  assert.match(r.content[0].text, /did not accept the calendar link/);
  s.stop();
});

test('workouts: default Downloads, only TrainingPeaks files, quoted comments intact, compact rows', async () => {
  const s = start();
  const d = data(await s.call('tp_workouts', { limit: 3 }));
  assert.deepEqual(d.export.files, ['WorkoutExport-Jane-recent (1).zip (workouts.csv)', 'WorkoutExport-Jane-full.zip (workouts.csv)']);
  assert.equal(d.workouts.length, 3);
  const intervals = d.workouts.find((w) => w.Title === 'Intervals');
  assert.equal(intervals.CoachComments, 'Great job, "strong" finish\nKeep it up');
  assert.equal(intervals.WorkoutDescription, '5x5, hard');
  const ride = d.workouts.find((w) => w.Title.startsWith('Ride'));
  assert.equal(ride.TimeTotalInHours, '1.85');
  assert.equal(ride.HRZone1Minutes, undefined); // zone columns only on request
  assert.ok(!JSON.stringify(d).includes('999')); // WorkoutFileExport and the bank statement are never used
  s.stop();
});

test('older exports fill in history before the newest one; load stops at the newest export', async () => {
  const s = start();
  const d = data(await s.call('tp_training_load', { start_date: iso(dayOffset(-40)), end_date: iso(dayOffset(0)) }));
  assert.equal(d.days.at(-1).date, iso(dayOffset(-2))); // the newest export was saved 2 days ago
  assert.match(d.notes.join(' '), /only goes up to/);
  assert.equal(d.days.find((x) => x.date === iso(dayOffset(-35))).tss, 50); // from the older export
  assert.equal(d.days.find((x) => x.date === iso(dayOffset(-10))).tss, 100); // from the newer export
  // CTL follows TrainingPeaks' formula over the merged history.
  let ctl = 0;
  for (let n = 150; n >= 2; n--) ctl += ((n >= 31 ? 50 : 100) - ctl) / 42;
  assert.equal(d.days.at(-1).ctl, Math.round(ctl * 10) / 10);
  s.stop();
});

test('metrics: newest first, filtered by type, types listed', async () => {
  const s = start();
  const d = data(await s.call('tp_metrics', { type: 'hrv' }));
  assert.deepEqual(d.metrics.map((m) => m.Value), ['58', '62']);
  assert.deepEqual(d.available_types, ['Body Battery', 'HRV']);
  s.stop();
});

test('missing setup gives the user fix-it steps', async () => {
  const empty = await mkdtemp(join(tmpdir(), 'tp-empty-'));
  const s = start({ TP_CALENDAR_LINK: '${user_config.tp_calendar_link}', TP_EXPORT_DIR: empty });
  const cal = await s.call('tp_planned_workouts');
  assert.ok(cal.isError);
  assert.match(cal.content[0].text, /Settings > Account > Calendar/);
  const exp = await s.call('tp_workouts');
  assert.ok(exp.isError);
  assert.match(exp.content[0].text, /Custom Metrics/);
  s.stop();
  await rm(empty, { recursive: true, force: true });
});
