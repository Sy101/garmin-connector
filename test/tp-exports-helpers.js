// Synthetic TrainingPeaks export fixtures for the tp-exports tests. All names and values are invented.
import { mkdtemp, writeFile, utimes, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zipSync, strToU8 } from 'fflate';

export const TODAY = '2026-12-14';
export const NOW = () => new Date(2026, 11, 14, 12, 0, 0); // local noon on TODAY
export const D = (n) => {
  const d = new Date(`${TODAY}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

// A subset of the published Workout Summary columns, in TrainingPeaks' order and quoting.
export const W_COLS = ['Title', 'WorkoutType', 'WorkoutDescription', 'PlannedDuration', 'PlannedDistanceInMeters', 'WorkoutDay', 'CoachComments', 'DistanceInMeters', 'HeartRateAverage', 'TimeTotalInHours', 'TSS', 'IF', 'AthleteComments'];
const q = (v) => `"${String(v ?? '').replaceAll('"', '""')}"`;

// One workout row. Completed rows have hours; planned rows have only planned fields.
export const w = ({ date, title = 'Ride', type = 'Bike', desc = '', planned = '', pdist = '', coach = '', dist = '', hr = '', hours = '', tss = '', IF = '', athlete = '' }) =>
  [title, type, desc, planned, pdist, date, coach, dist, hr, hours, tss, IF, athlete].map(q).join(',');
export const done = (date, tss, extra = {}) => w({ date, hours: '1.5', tss, dist: '40000', hr: '140', ...extra });
export const plan = (date, extra = {}) => w({ date, planned: '1.5', ...extra });

export const workoutsCsv = (rows, cols = W_COLS) => [cols.map(q).join(','), ...rows].join('\r\n') + '\r\n';
export const metricsCsv = (rows, cols = ['Timestamp', 'Type', 'Value']) => [cols.map(q).join(','), ...rows.map((r) => r.map(q).join(','))].join('\r\n') + '\r\n';
export const zip = (files, level = 6) => zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, typeof v === 'string' ? strToU8(v) : v])), { level });

export async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'tp-exports-'));
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

// Writes a file and sets its modification time to `ageDays` before NOW.
export async function put(dir, name, content, ageDays = 0) {
  const path = join(dir, name);
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, content);
  const t = new Date(NOW().getTime() - ageDays * 86_400_000);
  await utimes(path, t, t);
  return path;
}
