// End-to-end: runs the built TrainingPeaks server against a fake calendar feed and a temp "Downloads" folder.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, writeFile, utimes, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zipSync, strToU8 } from 'fflate';
import { startMcp, killAll, data } from './mcp-client.js';

const ENTRY = 'trainingpeaks/server/index.mjs';
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const dayOffset = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return d; };
const ics = (d) => iso(d).replaceAll('-', '');
let feed, link, dir;

before(async () => {
  const calendar = [
    'BEGIN:VCALENDAR', 'VERSION:2.0',
    'BEGIN:VEVENT', `DTSTART;VALUE=DATE:${ics(dayOffset(1))}`, 'SUMMARY:Bike: Sweet spot 3x15', 'DESCRIPTION:Warm up 15 min\\, then 3x15 at 90% FTP.\\nCool down',
    '  easy.', 'UID:1', 'END:VEVENT', // folded line: the first space is the fold marker, the second is content
    'BEGIN:VEVENT', `DTSTART:${ics(dayOffset(3))}T120000Z`, 'SUMMARY:Run: Long run', 'UID:2', 'END:VEVENT',
    'BEGIN:VEVENT', `DTSTART;VALUE=DATE:${ics(dayOffset(-30))}`, 'SUMMARY:Old workout', 'UID:3', 'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');
  feed = createServer((req, res) => (req.url === '/ical/secret' ? res.end(calendar) : res.writeHead(404).end())).listen(0, '127.0.0.1');
  await once(feed, 'listening');
  link = `http://127.0.0.1:${feed.address().port}/ical/secret`;

  dir = await mkdtemp(join(tmpdir(), 'tp-export-'));
  const header = 'Title,WorkoutType,WorkoutDescription,PlannedDuration,WorkoutDay,CoachComments,TSS,IF';
  const rows = [];
  for (let n = 60; n >= 1; n--) rows.push(`Ride ${n},Bike,,1.5,${iso(dayOffset(-n))},,100,0.75`);
  rows.push(`Intervals,Bike,"5x5, hard",1,${iso(dayOffset(-1))},"Great job, ""strong"" finish\nKeep it up",0,`);
  rows.push(`Planned ride,Bike,Easy spin,1,${iso(dayOffset(2))},,,`);
  await writeFile(join(dir, 'TrainingPeaksExport.zip'), zipSync({ 'workouts.csv': strToU8([header, ...rows].join('\r\n')) }));
  await writeFile(join(dir, 'metrics.csv'), ['Timestamp,Type,Value', `${iso(dayOffset(-2))} 06:00:00,HRV,62`, `${iso(dayOffset(-1))} 06:00:00,HRV,58`, `${iso(dayOffset(-1))} 06:00:00,Weight,71.2`].join('\n'));
  // An older workouts export must lose to the newer zip; unrelated files must be ignored.
  await writeFile(join(dir, 'old-workouts.csv'), `${header}\nStale,Run,,1,${iso(dayOffset(-1))},,999,1`);
  await utimes(join(dir, 'old-workouts.csv'), new Date(2020, 0, 1), new Date(2020, 0, 1));
  await writeFile(join(dir, 'bank-statement.csv'), 'Date,Amount\n2026-01-01,5');
  await writeFile(join(dir, 'broken.zip'), 'not a zip');
});
after(async () => { killAll(); feed.closeAllConnections(); feed.close(); await rm(dir, { recursive: true, force: true }); });

const start = (env = {}) => startMcp(ENTRY, { TP_CALENDAR_LINK: link, TP_EXPORT_DIR: dir, ...env });

test('lists the four TrainingPeaks tools, all read-only', async () => {
  const s = start();
  const { tools } = await s.list();
  assert.deepEqual(tools.map((t) => t.name).sort(), ['tp_metrics', 'tp_planned_workouts', 'tp_training_load', 'tp_workouts']);
  assert.ok(tools.every((t) => t.annotations.readOnlyHint));
  s.stop();
});

test('planned workouts come from the calendar link, unfolded and unescaped', async () => {
  const s = start();
  const r = await s.call('tp_planned_workouts');
  assert.ok(!r.isError, r.content[0].text);
  const w = data(r);
  assert.deepEqual(w.map((x) => x.title), ['Bike: Sweet spot 3x15', 'Run: Long run']); // the 30-day-old one is outside the default range
  assert.equal(w[0].date, iso(dayOffset(1)));
  assert.equal(w[0].description, 'Warm up 15 min, then 3x15 at 90% FTP.\nCool down easy.');
  s.stop();
});

test('workouts come from the newest export, with quoted comments intact', async () => {
  const s = start();
  const d = data(await s.call('tp_workouts', { limit: 3 }));
  assert.equal(d.export.file, 'TrainingPeaksExport.zip (workouts.csv)');
  assert.equal(d.workouts.length, 3);
  assert.ok(!d.workouts.some((w) => w.Title === 'Stale'));
  const intervals = d.workouts.find((w) => w.Title === 'Intervals');
  assert.equal(intervals.CoachComments, 'Great job, "strong" finish\nKeep it up');
  assert.equal(intervals.WorkoutDescription, '5x5, hard');
  s.stop();
});

test('fitness, fatigue and form follow the standard formulas', async () => {
  const s = start();
  const d = data(await s.call('tp_training_load', { end_date: iso(dayOffset(-1)) }));
  const last = d.days.at(-1);
  assert.equal(last.tss, 100);
  assert.equal(last.ctl, Math.round(100 * (1 - (41 / 42) ** 60) * 10) / 10); // 60 days of 100 TSS from zero
  assert.equal(last.atl, Math.round(100 * (1 - (6 / 7) ** 60) * 10) / 10);
  assert.ok(last.tsb < 0);
  assert.match(d.note, /starts from zero/);
  s.stop();
});

test('metrics can be filtered by type', async () => {
  const s = start();
  const d = data(await s.call('tp_metrics', { type: 'hrv' }));
  assert.deepEqual(d.metrics.map((m) => m.Value), ['62', '58']);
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
  assert.match(exp.content[0].text, /Settings > Export Data/);
  s.stop();
  await rm(empty, { recursive: true, force: true });
});
