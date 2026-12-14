// Synthetic FIT activity files for tests, written with the FIT SDK's encoder. No real recordings.
import { Encoder, Profile } from '@garmin/fitsdk';
import { zipSync } from 'fflate';

export const T0 = new Date('2026-12-01T07:00:00Z');
const at = (s) => new Date(T0.getTime() + s * 1000);

// records: [{ t: seconds from T0, or null for no timestamp, ...record fields }]
// laps: [{ start, n, ...lap fields }] in seconds; sessions: [{ sport, ...session fields }]
export function fitFile({ records = [], laps = [], sessions = [] } = {}) {
  const enc = new Encoder();
  enc.onMesg(Profile.MesgNum.FILE_ID, { type: 'activity', manufacturer: 'development', product: 1, timeCreated: T0 });
  for (const { t, ...f } of records) enc.onMesg(Profile.MesgNum.RECORD, t === null ? f : { timestamp: at(t), ...f });
  for (const { start, n, ...f } of laps) enc.onMesg(Profile.MesgNum.LAP, { timestamp: at(start + n), startTime: at(start), ...f });
  for (const s of sessions) enc.onMesg(Profile.MesgNum.SESSION, { timestamp: T0, startTime: T0, ...s });
  return enc.close();
}

// n records one second apart, starting at t=0.
export const seconds = (n, f = () => ({})) => Array.from({ length: n }, (_, i) => ({ t: i, ...f(i) }));

export const zip = (files) => zipSync(files);
