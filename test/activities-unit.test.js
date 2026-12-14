// safeError and optional() from src/activities.js: safe text, transport codes, and the old client's text as fallback.
// The transport contract (085d756, 2a1498d): GarminError with fixed text and an own `code`, `retryAt` (ms) for busy.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, copyFileSync, rmSync } from 'node:fs';
import * as A from '../src/activities.js';
import { GarminError } from '../src/garmin.js';
import { IDENTITY_NAMES, CONTAINER_NAMES, SURVIVOR_NAMES, casings } from './identity-cases.js';

const KEY_PAGE = 'https://connect.garmin.com/app/settings/personalApiToken';
const RETRY = Date.UTC(2026, 11, 14, 12, 0, 0);
const leaky = (status, extra = {}) => Object.assign(new GarminError(`Garmin returned HTTP ${status} for /x-service/ZZPRIV: body C:\\Users\\zzpriv`, status), extra);
// The transport's errors, rebuilt as plain fakes: text that must not be trusted, an own code, status where it has one.
const fake = (code, status, extra = {}) => Object.assign(new GarminError('ZZPRIV untrusted text', status), { code, ...extra });

test('safeError drops path and body for every status, keeps status, code and retryAt', () => {
  for (const status of [400, 401, 403, 404, 418, 429, 500, 503, undefined]) {
    const e = A.safeError(leaky(status, { code: 'http', retryAt: RETRY }), 'this activity');
    assert.ok(e instanceof GarminError);
    assert.doesNotMatch(e.message, /zzpriv|x-service/i, String(status));
    assert.equal(e.status, status);
    assert.equal(e.code, 'http');
  }
  assert.match(A.safeError(leaky(401), 'x').message, /Create Key/);
});

test('safeError passes fixed old-client text and non-Garmin errors through unchanged', () => {
  const fixed = new GarminError('Could not reach Garmin (timed out). Check the internet connection and try again.');
  assert.equal(A.safeError(fixed, 'x'), fixed);
  const other = new TypeError('internal');
  assert.equal(A.safeError(other, 'x'), other);
  assert.doesNotMatch(A.safeError(Object.assign(leaky(500), { retryAt: 'not a date' }), 'x').message, /after/);
});

// Expected classes per transport code, for the main call (safeError) and each optional part (optional()).
const KEY_CODES = ['missing_key', 'placeholder_key', 'malformed_key', 'bad_key'];
const EXPECT = {
  timeout: /time/i, offline: /connection|reach/i, too_large: /too large/i,
  not_shared: /does not share/i, http: /HTTP 500/, bad_reply: /could not be read/i,
};
const PARTS = ['linked workouts', 'heart rate zones'];

async function checkMain(err, code, M = A) {
  const e = M.safeError(err, 'this activity');
  assert.ok(e instanceof Error, code);
  assert.doesNotMatch(e.message, /zzpriv/i, code);
  assert.equal(e.code, code, `${code}: code kept`);
  if (KEY_CODES.includes(code)) assert.ok(e.message.includes(KEY_PAGE) && /Create Key/.test(e.message), `${code}: key steps`);
  if (code === 'cancelled') assert.match(e.message, /cancel/i);
  if (code === 'busy') { assert.ok(e.message.includes(new Date(err.retryAt).toISOString()), 'busy: retry time'); assert.equal(e.retryAt, err.retryAt); }
  if (EXPECT[code]) assert.match(e.message, EXPECT[code], code);
  if (!['bad_reply'].includes(code)) assert.doesNotMatch(e.message, /could not be read/i, `${code}: not the generic text`);
}

async function checkOptional(err, code, M = A) {
  for (const part of PARTS) {
    const p = M.optional(Promise.reject(err), part);
    if (KEY_CODES.includes(code)) await assert.rejects(p, (e) => e.code === code && e.message.includes(KEY_PAGE), `${part} ${code}: fatal with key steps`);
    else if (code === 'cancelled') await assert.rejects(p, (e) => e.code === 'cancelled', `${part}: cancelled is rethrown`);
    else if (code === 'no_data') assert.deepEqual(await p, { value: null, missing: true });
    else {
      const r = await p;
      assert.equal(typeof r.failed, 'string', `${part} ${code}: a gap, not fatal`);
      assert.doesNotMatch(r.failed, /zzpriv/i);
      if (code === 'busy') assert.ok(r.failed.includes(new Date(err.retryAt).toISOString()), 'busy: retry time in the warning');
      if (EXPECT[code]) assert.match(r.failed, EXPECT[code], `${part} ${code}`);
    }
  }
}

test('plain fake transport errors are classified by own code, not by their text', async () => {
  const cases = [
    ...KEY_CODES.map((c) => fake(c, c === 'bad_key' ? 401 : undefined)),
    fake('busy', 429, { retryAt: RETRY }), fake('timeout'), fake('cancelled'), fake('offline'), fake('too_large'),
    fake('bad_reply'), fake('not_shared', 403), fake('no_data', 404), fake('http', 500),
  ];
  for (const err of cases) {
    await checkMain(err, err.code);
    await checkOptional(err, err.code);
  }
});

test('codes that only exist on Object.prototype are unknown codes, classified by status', async () => {
  for (const code of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    const e = A.safeError(fake(code, 500), 'this activity');
    assert.match(e.message, /HTTP 500/, code);
    assert.doesNotMatch(e.message, /zzpriv/i);
    assert.equal(typeof (await A.optional(Promise.reject(fake(code, 500)), 'linked workouts')).failed, 'string', code);
  }
});

test('optional: an empty reply (null, {}, []) is missing, like a 404', async () => {
  for (const v of [null, {}, []]) assert.deepEqual(await A.optional(Promise.resolve(v), 'heart rate zones'), { value: null, missing: true }, JSON.stringify(v));
  assert.deepEqual(await A.optional(Promise.resolve([{ zone1Floor: 0 }]), 'heart rate zones'), { value: [{ zone1Floor: 0 }] });
  assert.deepEqual(A.linkedWorkouts({}, false), []);
  assert.deepEqual(A.linkedWorkouts([{}, null], true), []);
});

test('optional: a non-empty primitive reply (5, "x", true, 0, false) is unreadable: a gap with a warning, not "none"', async () => {
  for (const v of [5, 'x', true, 0, false]) {
    const r = await A.optional(Promise.resolve(v), 'heart rate zones');
    assert.equal(typeof r.failed, 'string', JSON.stringify(v));
    assert.match(r.failed, /^Heart rate zones could not be read/);
  }
});

test('required: only a non-empty plain object is a usable main reply', () => {
  for (const v of [null, undefined, {}, [], [1], [{ activityId: 5 }], 5, 'x', true]) {
    assert.throws(() => A.required(v, 'this activity'), (e) => e instanceof GarminError && /empty|could not be read|unexpected/i.test(e.message), JSON.stringify(v));
  }
  const ok = { activityId: 5 };
  assert.equal(A.required(ok, 'this activity'), ok);
});

// ---- account identity rule (C) ----
test('identity rule is exported for reuse: isIdentityKey(key)', () => {
  assert.equal(typeof A.isIdentityKey, 'function');
  assert.equal(typeof A.stripIdentity, 'function');
});

test('identity: every identity name in every casing is dropped at top level, nested and in arrays', () => {
  for (const name of IDENTITY_NAMES) {
    for (const k of casings(name)) {
      assert.equal(A.isIdentityKey?.(k), true, k);
      const input = { [k]: 'ZZID', keep: 1, nested: { [k]: 7, deeper: [{ [k]: 'ZZID', keep: 0 }] }, list: [{ [k]: 'ZZID' }, 5] };
      assert.deepEqual(A.stripIdentity(input), { keep: 1, nested: { deeper: [{ keep: 0 }] }, list: [{}, 5] }, k);
    }
  }
});

test('identity: an identity container is dropped whole, in every casing, wherever it is', () => {
  for (const name of [...CONTAINER_NAMES, 'ownerDTO', 'userInfoDTO']) {
    for (const k of casings(name)) {
      const block = { id: 4243, fullName: 'ZZID', displayname: 'zzid-uuid', userPro: false, sizeCount: 0 };
      assert.deepEqual(A.stripIdentity({ [k]: block, keep: false }), { keep: false }, `${k} object`);
      assert.deepEqual(A.stripIdentity({ [k]: [{ id: 1, fullName: 'ZZID' }], keep: [] }), { keep: [] }, `${k} array`);
      assert.deepEqual(A.stripIdentity({ metadataDTO: { [k]: block, other: 1 }, list: [{ [k]: 'ZZID', n: 0 }] }), { metadataDTO: { other: 1 }, list: [{ n: 0 }] }, `${k} nested`);
    }
  }
});

test('identity: real data with look-alike names survives in every casing, with zero, false and empty values', () => {
  for (const name of SURVIVOR_NAMES) {
    for (const k of casings(name)) {
      assert.equal(A.isIdentityKey?.(k), false, k);
      const input = { activityName: "Owner's ride", [k]: 0, arr: [{ [k]: false }], o: { [k]: [] }, s: { [k]: 'Lakeside loop' } };
      assert.deepEqual(A.stripIdentity(input), input, k);
    }
  }
});

test('identity: the review repro, a lowercase userInfoDto block under metadataDTO, is gone', () => {
  const activity = { activityId: 5, metadataDTO: { userInfoDto: { userProfilePk: 4243, displayname: 'zzid-uuid', fullname: 'ZZID Full', profileImageUrlLarge: 'https://zzid.example/l.png', userPro: false }, lapCount: 0 } };
  assert.deepEqual(A.stripIdentity(activity), { activityId: 5, metadataDTO: { lapCount: 0 } });
});

test('old client fallback: 404 missing, 401 and Skipped rethrown, other statuses a safe gap', async () => {
  assert.deepEqual(await A.optional(Promise.reject(leaky(404)), 'linked workouts'), { value: null, missing: true });
  await assert.rejects(A.optional(Promise.reject(leaky(401)), 'linked workouts'), /Create Key/);
  await assert.rejects(A.optional(Promise.reject(new GarminError('Garmin did not accept the key: …', 403)), 'x'), /did not accept/);
  await assert.rejects(A.optional(Promise.reject(new GarminError('Skipped: an earlier part of this request failed.')), 'x'), /Skipped/);
  const gap = await A.optional(Promise.reject(leaky(503)), 'linked workouts');
  assert.match(gap.failed, /^Linked workouts could not be read/);
  assert.doesNotMatch(gap.failed, /zzpriv|x-service/i);
});

test('stripIdentity: one rule removes owner and user identity at any depth and keeps look-alike data', () => {
  assert.equal(typeof A.stripIdentity, 'function');
  const input = {
    activityId: 21_234_567_890, activityName: "Owner's ride", ownerId: 1, ownerFullName: 'ZZID', ownerProfileImageUrlSmall: 'u', owner: { fullName: 'ZZID' },
    userProfileId: 1, userProfilePK: 1, userId: 1, userNumber: 1, userName: 'ZZID', userDisplayName: 'ZZID', userFullName: 'ZZID', profileId: 1,
    displayName: 'ZZID', fullName: 'ZZID', firstName: 'ZZID', lastName: 'ZZID', nickname: 'ZZID', email: 'ZZID', 'e-mail': 'ZZID', emailAddress: 'ZZID', profileImageUrlLarge: 'u',
    list: [{ userProfilePK: 2, nested: [{ displayName: 'ZZID', keep: 0 }] }],
    displayNameOfCourse: 'Lakeside loop', ownerless: false, ownershipCount: 0, nicknameCount: 0, userMaxHeartRate: 190, deviceId: 777, startLatitude: 1.5, empty: [], zero: 0, no: false,
  };
  assert.deepEqual(A.stripIdentity(input), {
    activityId: 21_234_567_890, activityName: "Owner's ride", list: [{ nested: [{ keep: 0 }] }],
    displayNameOfCourse: 'Lakeside loop', ownerless: false, ownershipCount: 0, nicknameCount: 0, userMaxHeartRate: 190, deviceId: 777, startLatitude: 1.5, empty: [], zero: 0, no: false,
  });
  assert.deepEqual(A.stripIdentity([null, 1, 'a']), [null, 1, 'a']);
});

// The real transport module from the transport branch (round 2), copied beside this branch's activities.js and shared.js.
// The copy lives under node_modules/.cache (git-ignored) because shared.js imports zod, which an OS temp folder cannot resolve.
const TRANSPORT = '2a1498d';
const dir = new URL(`../node_modules/.cache/activities-transport-${process.pid}/`, import.meta.url);
let T, AT, transportMissing;
before(async () => {
  try {
    const src = execFileSync('git', ['show', `${TRANSPORT}:src/garmin.js`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    mkdirSync(dir, { recursive: true });
    writeFileSync(new URL('garmin.js', dir), src);
    copyFileSync(new URL('../src/shared.js', import.meta.url), new URL('shared.js', dir));
    copyFileSync(new URL('../src/activities.js', import.meta.url), new URL('activities.js', dir));
    T = await import(new URL('garmin.js', dir).href);
    AT = await import(new URL('activities.js', dir).href);
  } catch {
    transportMissing = `SKIPPED: transport commit ${TRANSPORT} (src/garmin.js) is not in this repository, so the real-transport error test did not run`;
  }
});
after(() => rmSync(dir, { recursive: true, force: true }));

const jwt = ['e30', Buffer.from(JSON.stringify({ exp: 9e9 })).toString('base64url'), 's'].join('.');
// A fake fetch: POST gives a token, GET runs `onGet`. It never touches the network.
const fakeFetch = (onGet) => async (url, init) => {
  if (init.method === 'POST') return new Response(jwt);
  return onGet(init.signal);
};
const never = (signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
const failWith = async (client, signal) => {
  try {
    await client.get('/activity-service/activity/5', undefined, signal);
  } catch (err) {
    return err;
  }
  assert.fail('expected the transport to fail');
};

test('real transport errors: main call and each optional part', async (t) => {
  if (transportMissing) {
    console.warn(transportMissing); // loud on stderr as well as in the test report
    return t.skip(transportMissing);
  }
  const scenarios = [
    ['missing_key', () => T.createGarminClient('', { fetchImpl: fakeFetch(() => assert.fail('no network')) })],
    ['placeholder_key', () => T.createGarminClient('${user_config.garmin_api_key}', { fetchImpl: fakeFetch(() => assert.fail('no network')) })],
    ['malformed_key', () => T.createGarminClient('two words\nkey', { fetchImpl: fakeFetch(() => assert.fail('no network')) })],
    ['bad_key', () => T.createGarminClient('k', { fetchImpl: async () => new Response('', { status: 401 }) })],
    ['busy', () => T.createGarminClient('k', { deadlineMs: 2_000, fetchImpl: fakeFetch(async () => new Response('', { status: 429, headers: { 'retry-after': '3600' } })) })],
    ['timeout', () => T.createGarminClient('k', { deadlineMs: 50, fetchImpl: fakeFetch(never) })],
    ['offline', () => T.createGarminClient('k', { fetchImpl: fakeFetch(async () => { throw new TypeError('fetch failed'); }) })],
    ['too_large', () => T.createGarminClient('k', { fetchImpl: fakeFetch(async () => new Response('{}', { headers: { 'content-length': String(T.LIMITS.jsonBytes + 1) } })) })],
    ['bad_reply', () => T.createGarminClient('k', { fetchImpl: fakeFetch(async () => new Response('not json')) })],
    ['not_shared', () => T.createGarminClient('k', { fetchImpl: fakeFetch(async () => new Response('', { status: 403 })) })],
    ['no_data', () => T.createGarminClient('k', { fetchImpl: fakeFetch(async () => new Response('', { status: 404 })) })],
    ['http', () => T.createGarminClient('k', { fetchImpl: fakeFetch(async () => new Response('', { status: 500 })) })],
  ];
  for (const [code, make] of scenarios) {
    const err = await failWith(make());
    assert.equal(err.code, code, `transport gave ${err.code} for the ${code} scenario`);
    // This branch's activities.js, bound to the transport's GarminError class.
    await checkMain(err, code, AT);
    await checkOptional(err, code, AT);
  }
  const ac = new AbortController();
  const pending = failWith(T.createGarminClient('k', { fetchImpl: fakeFetch(never) }), ac.signal);
  setTimeout(() => ac.abort(), 20);
  const err = await pending;
  assert.equal(err.code, 'cancelled');
  await checkMain(err, 'cancelled', AT);
  await checkOptional(err, 'cancelled', AT);
});
