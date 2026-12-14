// Minimized views of Garmin activities and profile, and safe error text (audit S2, G2, G6).
// Ordinary answers keep numbers, booleans and a few named strings; include_raw or garmin_api_get give the rest.
import { GarminError, KEY_PAGE } from './garmin.js';
import { localDate } from './shared.js';

// Account identifiers and coordinates, dropped even though they are numbers.
const PRIVATE_KEY = /^(id|owner.*|user.*|device.*|profile.*)$|pk$|uuid|latitude|longitude/i;

// Finite numbers and booleans, except private keys, plus the named string fields. Nested objects are dropped.
export function pick(o, strings = []) {
  if (!o || typeof o !== 'object') return undefined;
  const out = {};
  for (const [k, v] of Object.entries(o)) {
    if (strings.includes(k) ? typeof v === 'string' : (Number.isFinite(v) || typeof v === 'boolean') && !PRIVATE_KEY.test(k)) out[k] = v;
  }
  return out;
}

// One list_activities record. No description, location or owner.
export const listActivity = (a) => ({ activityId: a?.activityId, activityName: a?.activityName, activityType: a?.activityType?.typeKey, ...pick(a, ['startTimeLocal', 'startTimeGMT']) });

export function activityDetail(a) {
  return {
    activityId: a?.activityId,
    activityName: a?.activityName,
    description: a?.description, // the user's own note on this activity, quoted data
    activityType: a?.activityTypeDTO?.typeKey,
    summary: pick(a?.summaryDTO, ['startTimeLocal', 'startTimeGMT']),
    splitSummaries: Array.isArray(a?.splitSummaries) ? a.splitSummaries.map((s) => pick(s, ['splitType'])) : undefined,
  };
}

// Linked planned workouts, without coach text. Garmin may send one object, a list or nothing.
export function linkedWorkouts(w, raw) {
  const list = w == null ? [] : Array.isArray(w) ? w : [w];
  return raw ? list : list.map((x) => ({ ...pick(x, ['workoutName']), sport: x?.sportType?.sportTypeKey }));
}

// Profile settings without name, birth date, gender, sleep times or weather location; age instead of birth date.
export function profileSummary(p) {
  const u = p?.userData;
  return { ...pick(u, ['measurementSystem']), age: age(u?.birthDate) };
}

export const heartRateZones = (z) => (Array.isArray(z) ? z.map((x) => pick(x, ['trainingMethod', 'sport'])) : z == null ? null : pick(z, ['trainingMethod', 'sport']));

function age(birth, today = localDate(new Date())) {
  if (typeof birth !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(birth)) return undefined;
  return Number(today.slice(0, 4)) - Number(birth.slice(0, 4)) - (today.slice(5, 10) < birth.slice(5, 10) ? 1 : 0);
}

// Messages from garmin.js that are fixed text (no path, body or user data) and may be shown as they are.
const TRUSTED = ['No Garmin key has been set up yet.', 'Garmin did not accept the key', 'Garmin sign-in failed (HTTP ', 'Could not reach Garmin (', 'Garmin is limiting requests', 'Skipped: '];
const KEY_STEPS = `Garmin did not accept the key: it is mistyped, expired, or was deleted. Tell the user to open ${KEY_PAGE} (signed in to Garmin Connect), click "Create Key", choose "1 year" and copy it, paste it into the Garmin Connect extension's settings in Claude Desktop (Settings > Extensions), then switch the extension off and on again.`;

export const isAuthError = (err) => err instanceof GarminError && (err.status === 401 || /^(No Garmin key|Garmin did not accept the key)/.test(err.message));

// Rebuilds a GarminError from its status alone, because its text can hold the request path and the upstream body.
// `what` is fixed text naming the data, e.g. 'this activity'.
export function safeError(err, what) {
  if (!(err instanceof GarminError) || TRUSTED.some((p) => err.message.startsWith(p))) return err;
  const s = err.status;
  const text =
    s === 401 ? KEY_STEPS
    : s === 403 ? `Garmin does not share ${what} through the Personal API.`
    : s === 404 ? `Garmin has no ${what}. Check the ID or date, or that the watch recorded it.`
    : s === 429 ? 'Garmin is limiting requests right now. Wait a few minutes, then ask for less data at a time.'
    : s >= 500 ? `Garmin had a problem returning ${what} (HTTP ${s}). Try again in a few minutes.`
    : s ? `Garmin could not return ${what} (HTTP ${s}).`
    : `Garmin sent a reply for ${what} that could not be read. Try again later.`;
  const at = err.retryAt == null ? NaN : new Date(err.retryAt).getTime();
  const out = new GarminError(Number.isFinite(at) ? `${text} Try again after ${new Date(at).toISOString()}.` : text, s);
  if (err.code !== undefined) out.code = err.code;
  if (err.retryAt !== undefined) out.retryAt = err.retryAt;
  return out;
}

// For an optional extra: 404 or no body means "none"; authorization and cancellation fail the call; anything else is a gap.
export async function optional(promise, what) {
  try {
    return { value: (await promise) ?? null };
  } catch (err) {
    if (err instanceof GarminError && err.status === 404) return { value: null, missing: true };
    if (isAuthError(err) || !(err instanceof GarminError) || err.message.startsWith('Skipped: ')) throw safeError(err, what);
    return { failed: `${what[0].toUpperCase()}${what.slice(1)} could not be read: ${safeError(err, what).message}` };
  }
}
