// healthData() against the pending transport (branch t3/v1-transport, src/garmin.js) with a fake fetchImpl.
// The transport file is copied with git show into a temp folder beside copies of src/health.js and src/shared.js,
// so nothing is merged. Skipped when that branch is not available (e.g. after integration, where e2e covers it).
// shortcut: delete this file once the transport is merged; the same checks then belong in the main suite.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, copyFileSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const REF = process.env.HEALTH_TRANSPORT_REF ?? 't3/v1-transport';
let dir, mod, skip;

before(async () => {
  let source;
  try {
    source = execFileSync('git', ['show', `${REF}:src/garmin.js`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    skip = `${REF} not available`;
    return;
  }
  dir = mkdtempSync(join(tmpdir(), 'health-transport-'));
  writeFileSync(join(dir, 'garmin.js'), source);
  for (const f of ['health.js', 'shared.js']) copyFileSync(resolve('src', f), join(dir, f));
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
  symlinkSync(resolve('node_modules'), join(dir, 'node_modules'), 'junction');
  const [garmin, health] = await Promise.all([import(pathToFileURL(join(dir, 'garmin.js'))), import(pathToFileURL(join(dir, 'health.js')))]);
  mod = { ...garmin, ...health };
});
after(() => dir && rmSync(dir, { recursive: true, force: true }));

const START = '2026-01-01';
const shift = (day, n) => { const d = new Date(`${day}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const args = { metric: 'stress', start_date: START, end_date: shift(START, 8 * 28 - 1) }; // 8 windows, path dates

// Window 0 answers at once, window 3 fails after 20 ms with `status`, the others answer after 300 ms unless aborted.
function fakeFetch(status) {
  return async (url, init) => {
    if (init?.method === 'POST') return new Response('fake.token.value');
    const start = new URL(url).pathname.match(/\d{4}-\d{2}-\d{2}/)[0];
    const i = Math.round((Date.parse(start) - Date.parse(START)) / 864e5 / 28);
    const delay = i === 0 ? 0 : i === 3 ? 20 : 300;
    await new Promise((res, rej) => {
      const t = setTimeout(res, delay);
      init?.signal?.addEventListener('abort', () => { clearTimeout(t); rej(new DOMException('aborted', 'AbortError')); }, { once: true });
    });
    if (i === 3) return new Response('SECRET upstream body', { status });
    return new Response(JSON.stringify([{ calendarDate: start }]), { headers: { 'content-type': 'application/json' } });
  };
}

test('with the real transport, a failing middle window keeps answered parts and skips the rest (not cancelled)', async (t) => {
  if (skip) return t.skip(skip);
  for (const status of [500, 403]) {
    const client = mod.createGarminClient('good-key', { fetchImpl: fakeFetch(status) });
    const { data, meta } = await mod.healthData(client.get, args, { today: '2026-12-01' });
    assert.deepEqual(data[0].data, [{ calendarDate: START }]);
    assert.equal(data[3].status, status === 403 ? 'not_shared' : 'unavailable');
    assert.ok(data.every((e, i) => i === 0 || i === 3 || e.status === 'skipped'), JSON.stringify(data.map((e) => e.status ?? 'data')));
    assert.ok(!JSON.stringify({ data, meta }).includes('SECRET'));
  }
});

test('with the real transport, a 401 on one window gives the key fix, and a caller abort cancels', async (t) => {
  if (skip) return t.skip(skip);
  const client = mod.createGarminClient('good-key', { fetchImpl: fakeFetch(401) });
  await assert.rejects(mod.healthData(client.get, args, { today: '2026-12-01' }), /Create Key/);
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 10); // while every window is still in flight (the failure comes at 20 ms)
  const client2 = mod.createGarminClient('good-key', { fetchImpl: fakeFetch(500) });
  await assert.rejects(mod.healthData(client2.get, args, { today: '2026-12-01', signal: ac.signal }), /cancelled/);
});
