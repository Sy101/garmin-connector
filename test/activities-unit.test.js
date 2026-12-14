// safeError and optional() from src/activities.js: safe text from the status alone, transport fields kept.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { safeError, optional } from '../src/activities.js';
import { GarminError } from '../src/garmin.js';

const leaky = (status, extra = {}) => Object.assign(new GarminError(`Garmin returned HTTP ${status} for /x-service/ZZPRIV: body C:\\Users\\zzpriv`, status), extra);

test('safeError drops path and body for every status, keeps status, code and retryAt', () => {
  for (const status of [400, 401, 403, 404, 418, 429, 500, 503, undefined]) {
    const e = safeError(leaky(status, { code: 'busy', retryAt: Date.UTC(2026, 11, 14, 12, 0, 0) }), 'this activity');
    assert.ok(e instanceof GarminError);
    assert.doesNotMatch(e.message, /zzpriv|x-service/i, String(status));
    assert.equal(e.status, status);
    assert.equal(e.code, 'busy');
    assert.match(e.message, /2026-12-14T12:00:00\.000Z/);
  }
  assert.match(safeError(leaky(401), 'x').message, /Create Key/);
});

test('safeError passes fixed client text and non-Garmin errors through unchanged', () => {
  const fixed = new GarminError('Could not reach Garmin (timed out). Check the internet connection and try again.');
  assert.equal(safeError(fixed, 'x'), fixed);
  const other = new TypeError('internal');
  assert.equal(safeError(other, 'x'), other);
  assert.doesNotMatch(safeError(Object.assign(leaky(500), { retryAt: 'not a date' }), 'x').message, /after/);
});

test('optional: 404 and empty are missing, auth and cancellation throw, other failures are a safe gap', async () => {
  assert.deepEqual(await optional(Promise.reject(leaky(404)), 'linked workouts'), { value: null, missing: true });
  assert.deepEqual(await optional(Promise.resolve(null), 'linked workouts'), { value: null });
  await assert.rejects(optional(Promise.reject(leaky(401)), 'linked workouts'), /Create Key/);
  await assert.rejects(optional(Promise.reject(new GarminError('Garmin did not accept the key: …', 403)), 'x'), /did not accept/);
  await assert.rejects(optional(Promise.reject(new GarminError('Skipped: an earlier part of this request failed.')), 'x'), /Skipped/);
  const gap = await optional(Promise.reject(leaky(503)), 'linked workouts');
  assert.match(gap.failed, /^Linked workouts could not be read/);
  assert.doesNotMatch(gap.failed, /zzpriv|x-service/i);
});
