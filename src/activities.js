// Minimized views of Garmin activities and profile, and safe error text (audit S2, G2, G6).
// Ordinary answers keep numbers, booleans and a few named strings; include_raw or garmin_api_get give the rest.
import { GarminError, KEY_PAGE } from './garmin.js';
import { localDate } from './shared.js';

// Account identifiers and coordinates, dropped from ordinary summaries even though they are numbers.
const PRIVATE_KEY = /^(id|owner.*|user.*|device.*|profile.*)$|pk$|uuid|latitude|longitude/i;

// ---- The account owner's identity (P2): the one rule, for every answer and reusable by other modules. ----
// A key is normalised (lower case, '_' and '-' removed) and compared with explicit names, so displayName, display_name,
// DISPLAYNAME and display-name all match, while real data such as displayNameOfCourse, ownerless or userMaxHeartRate does not.
const IDENTITY_NAMES = new Set([
  'userid', 'userpk', 'usernumber', 'userprofileid', 'userprofilepk', 'userprofilenumber',
  'username', 'userdisplayname', 'userfullname', 'userprofilefullname', 'userprofiledisplayname',
  'profileid', 'displayname', 'fullname', 'firstname', 'lastname', 'nickname', 'email', 'emailaddress', 'useremail',
  'garminguid', 'userguid', 'useruuid', 'profileuuid', 'userprofileuuid', // account ids; an item's own id (activityUUID) is kept
]);
// `owner` + one of these suffixes (ownerId, owner_full_name, …); not owner-anything, so ownerless and ownershipType stay.
const OWNER_SUFFIXES = new Set(['', 'id', 'pk', 'number', 'guid', 'uuid', 'userid', 'userpk', 'profileid', 'profilepk', 'userprofileid', 'userprofilepk', 'name', 'username', 'fullname', 'displayname', 'firstname', 'lastname', 'nickname', 'email', 'emailaddress']);
// Objects that describe the account owner as a whole; dropped with everything inside.
const IDENTITY_CONTAINERS = new Set(['owner', 'owners', 'ownerdto', 'userinfo', 'userinfodto']);
const norm = (k) => k.toLowerCase().replace(/[_-]/g, '');
// Profile pictures: profileImage… (profileImageUrlLarge) and profileImg… (profileImgNameLarge in workout author blocks).
const PROFILE_IMAGE = /^(?:user)?profileim(?:age|g)/;

export function isIdentityKey(key) {
  const k = norm(key);
  if (IDENTITY_NAMES.has(k) || IDENTITY_CONTAINERS.has(k) || PROFILE_IMAGE.test(k)) return true;
  return k.startsWith('owner') && (OWNER_SUFFIXES.has(k.slice(5)) || /^profileim(?:age|g)/.test(k.slice(5)));
}

// Removes identity keys (and identity containers, whole) at any depth; everything else, array positions included, is kept.
export function stripIdentity(v) {
  if (Array.isArray(v)) return v.map(stripIdentity);
  if (!v || typeof v !== 'object') return v;
  return Object.fromEntries(Object.entries(v).filter(([k]) => !isIdentityKey(k)).map(([k, x]) => [k, stripIdentity(x)]));
}

const isEmpty = (v) => v == null || (typeof v === 'object' && Object.keys(v).length === 0);
const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
// A main reply (the activity, the profile) must be a non-empty plain object.
export function required(v, what) {
  if (!isPlainObject(v) || isEmpty(v)) throw new GarminError(`Garmin sent an empty or unexpected reply for ${what}. Try again later.`);
  return v;
}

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

// Linked planned workouts, without coach text. Garmin may send one object, a list or nothing; empty entries are none.
export function linkedWorkouts(w, raw) {
  const list = (Array.isArray(w) ? w : [w]).filter((x) => !isEmpty(x) && typeof x === 'object');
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

// Messages from the old garmin.js (no `code`) that are fixed text (no path, body or user data) and may be shown as they are.
const TRUSTED = ['No Garmin key has been set up yet.', 'Garmin did not accept the key', 'Garmin sign-in failed (HTTP ', 'Could not reach Garmin (', 'Garmin is limiting requests', 'Skipped: '];
const KEY_STEPS = `Tell the user to open ${KEY_PAGE} (signed in to Garmin Connect), click "Create Key", choose "1 year" and copy it, paste it into the Garmin Connect extension's settings in Claude Desktop (Settings > Extensions), then switch the extension off and on again.`;
const BAD_KEY = `Garmin did not accept the key: it is mistyped, expired, or was deleted. ${KEY_STEPS}`;

// Our own fixed text per transport error code; codes not listed here are explained from the HTTP status.
const CODE_TEXT = {
  missing_key: `No Garmin key has been set up yet. ${KEY_STEPS}`,
  placeholder_key: `The Garmin key setting is still empty (Claude Desktop passed a placeholder instead of a key). ${KEY_STEPS}`,
  malformed_key: `The Garmin key setting does not look like a key (spaces, line breaks or quotes, probably from copying). ${KEY_STEPS}`,
  bad_key: BAD_KEY,
  busy: 'Garmin is limiting requests or temporarily unavailable. Wait, then ask for less data at a time.',
  timeout: 'Garmin did not answer in time. Ask for a shorter date range or fewer items, or try again in a few minutes.',
  offline: 'Could not reach Garmin, or the connection dropped. Check the internet connection and try again.',
  too_large: 'Garmin sent a reply too large to handle. Ask for a shorter date range or fewer items.',
  cancelled: 'The request was cancelled before Garmin answered.',
};
const KEY_CODES = new Set(['missing_key', 'placeholder_key', 'malformed_key', 'bad_key']);
// The transport's own `code`, if it has one (a string own property); otherwise undefined (old client).
const codeOf = (err) => (Object.hasOwn(err, 'code') && typeof err.code === 'string' ? err.code : undefined);

export const isAuthError = (err) => {
  if (!(err instanceof GarminError)) return false;
  const code = codeOf(err);
  return KEY_CODES.has(code) || err.status === 401 || (code === undefined && /^(No Garmin key|Garmin did not accept the key)/.test(err.message));
};
const isCancelled = (err) => err instanceof GarminError && (codeOf(err) === 'cancelled' || (codeOf(err) === undefined && err.message.startsWith('Skipped: ')));

function statusText(s, what) {
  return s === 401 ? BAD_KEY
    : s === 403 ? `Garmin does not share ${what} through the Personal API.`
    : s === 404 ? `Garmin found nothing for ${what}.`
    : s === 429 ? 'Garmin is limiting requests right now. Wait a few minutes, then ask for less data at a time.'
    : s >= 500 ? `Garmin had a problem with ${what} (HTTP ${s}). Try again in a few minutes.`
    : s ? `Garmin could not answer for ${what} (HTTP ${s}).`
    : `Garmin sent a reply for ${what} that could not be read. Try again later.`;
}

// Rebuilds a GarminError from its code (transport) or status, because its text can hold the request path and the
// upstream body. Only the old client's fixed messages pass through. `what` is fixed text naming the data.
export function safeError(err, what) {
  if (!(err instanceof GarminError)) return err;
  const code = codeOf(err);
  if (code === undefined && TRUSTED.some((p) => err.message.startsWith(p))) return err;
  const text = code !== undefined && Object.hasOwn(CODE_TEXT, code) ? CODE_TEXT[code] : statusText(err.status, what);
  const at = err.retryAt == null ? NaN : new Date(err.retryAt).getTime();
  const out = new GarminError(Number.isFinite(at) ? `${text} Try again after ${new Date(at).toISOString()}.` : text, err.status);
  if (code !== undefined) out.code = code;
  if (err.retryAt !== undefined) out.retryAt = err.retryAt;
  return out;
}

// For an optional extra: 404 or an empty reply means "none"; authorization and cancellation fail the call; anything else is a gap.
export async function optional(promise, what) {
  try {
    const value = await promise;
    if (isEmpty(value)) return { value: null, missing: true };
    if (typeof value !== 'object') return { failed: `${what[0].toUpperCase()}${what.slice(1)} could not be read: Garmin sent an unexpected reply.` };
    return { value };
  } catch (err) {
    if (err instanceof GarminError && err.status === 404) return { value: null, missing: true };
    if (!(err instanceof GarminError) || isAuthError(err) || isCancelled(err)) throw safeError(err, what);
    return { failed: `${what[0].toUpperCase()}${what.slice(1)} could not be read: ${safeError(err, what).message}` };
  }
}
