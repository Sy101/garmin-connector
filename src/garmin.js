// Garmin Personal API client: exchanges the user's Personal API key for a
// 24-hour bearer token (kept in memory only) and does read-only GETs.
// Endpoints and auth follow Garmin's own client: github.com/garmin/connect-personal-api-python

import { UserError } from './shared.js';

const BASE_URL = (process.env.GARMIN_PERSONAL_API_BASE_URL || 'https://personal.connectapi.garmin.com').replace(/\/+$/, '');
const TOKEN_PATH = '/personalapitoken-service/personal-api/personal-api-key/token';
const REFRESH_WINDOW_MS = 60 * 60 * 1000; // renew a token that has under an hour left, like Garmin's client
const TIMEOUT_MS = 30_000;
const MAX_PARALLEL = 6; // requests in flight at once, across all tool calls; long ranges fan out up to this
const MAX_BUSY_RETRIES = 2; // a 429 or 503 is retried after a short wait (at most 10 s in all) before giving up

export const KEY_PAGE = 'https://connect.garmin.com/app/settings/personalApiToken';
const HOW_TO_FIX =
  `Tell the user how to fix it: 1) open ${KEY_PAGE} (signed in to Garmin Connect), ` +
  '2) click "Create Key", accept the terms, choose "1 year", and copy the key, ' +
  '3) in Claude Desktop open Settings > Extensions, click the Garmin Connect extension, paste the new key into its settings and save, ' +
  '4) switch the extension off and on again (or restart Claude Desktop) so the new key is used.';
const BAD_KEY = `Garmin did not accept the key: it is mistyped, expired, or was deleted. ${HOW_TO_FIX}`;

export class GarminError extends UserError {}

export function createGarminClient(apiKey, { fetchImpl = fetch, now = Date.now } = {}) {
  const key = (apiKey ?? '').trim();
  let token = null; // { value, expiresAt } in ms
  let pending = null; // in-flight exchange, shared by parallel calls
  let active = 0;
  const queue = [];

  // Runs fn once fewer than MAX_PARALLEL others are running; a finishing call hands its slot straight to the next.
  // A request whose signal was aborted while it waited is skipped.
  async function slot(fn, signal) {
    if (active < MAX_PARALLEL) active++;
    else await new Promise((resolve) => queue.push(resolve));
    try {
      if (signal?.aborted) throw new GarminError('Skipped: an earlier part of this request failed.');
      return await fn();
    } finally {
      const next = queue.shift();
      if (next) setImmediate(next); // next turn, so a failed caller can abort its queued siblings first
      else active--;
    }
  }

  // `stale` is a token Garmin just rejected: it is exchanged again unless a parallel call already replaced it.
  function getToken(stale) {
    if (!key) return Promise.reject(new GarminError(`No Garmin key has been set up yet. ${HOW_TO_FIX}`));
    if (token && token.value !== stale && token.expiresAt - now() > REFRESH_WINDOW_MS) return Promise.resolve(token.value);
    pending ??= exchange().finally(() => (pending = null));
    return pending;
  }

  async function exchange() {
    const res = await request(BASE_URL + TOKEN_PATH, { method: 'POST', headers: { Accept: '*/*', Authorization: `ApiKey ${key}` } });
    if ([400, 401, 403].includes(res.status)) throw new GarminError(BAD_KEY, res.status);
    if (!res.ok) throw new GarminError(`Garmin sign-in failed (HTTP ${res.status}). Garmin may be having problems; try again in a few minutes.`, res.status);
    const value = (await res.text()).trim();
    token = { value, expiresAt: jwtExpiryMs(value) ?? now() + 23 * 60 * 60 * 1000 };
    return value;
  }

  async function request(url, init) {
    try {
      return await fetchImpl(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (err) {
      throw new GarminError(`Could not reach Garmin (${err.name === 'TimeoutError' ? 'timed out' : 'no connection'}). Check the internet connection and try again.`);
    }
  }

  // GET with the bearer token; on a 401 the key is exchanged again once, and a busy Garmin is retried after a wait.
  async function send(path, params, accept) {
    const url = new URL(BASE_URL + path);
    for (const [k, v] of Object.entries(params ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
    for (let stale = null, busy = 0; ; ) {
      const bearer = await getToken(stale);
      const res = await request(url, { headers: { Accept: accept, Authorization: `Bearer ${bearer}` } });
      if (res.ok) return res;
      const body = (await res.text().catch(() => '')).slice(0, 300); // read it all, so the connection is freed
      if ((res.status === 429 || res.status === 503) && busy < MAX_BUSY_RETRIES) {
        await sleep(retryAfterMs(res.headers.get('retry-after'), busy++));
        continue;
      }
      if (res.status === 401 && stale === null) {
        stale = bearer;
        continue;
      }
      if (res.status === 401) throw new GarminError(BAD_KEY, 401);
      if (res.status === 403) throw new GarminError(`Garmin does not share this data through the Personal API (${url.pathname}).`, 403);
      if (res.status === 404) throw new GarminError(`Garmin has no data for this (${url.pathname}). The watch may not have recorded it that day.`, 404);
      if (res.status === 429) throw new GarminError('Garmin is limiting requests right now. Wait a few minutes, then ask for less data at a time.', 429);
      throw new GarminError(`Garmin returned HTTP ${res.status} for ${url.pathname}${body ? `: ${body}` : ''}`, res.status);
    }
  }

  // The slot is held until the body is read, so MAX_PARALLEL bounds whole requests.
  const get = (path, params, signal) => slot(async () => {
    const text = await (await send(path, params, 'application/json')).text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      throw new GarminError(`Garmin sent an unexpected reply for ${path}. Garmin may be having problems; try again later.`);
    }
  }, signal);

  const getBytes = (path) =>
    slot(async () => new Uint8Array(await (await send(path, undefined, 'application/zip, application/octet-stream')).arrayBuffer()));

  return { get, getBytes };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Garmin's Retry-After in seconds when it sends one (capped at 5 s), else 1 s, then 2 s.
function retryAfterMs(header, attempt) {
  const s = header === null || header === '' ? NaN : Number(header);
  return Math.min(Number.isFinite(s) && s >= 0 ? s * 1000 : 1000 * 2 ** attempt, 5_000);
}

// Reads the JWT "exp" claim without verifying it; null when the token is not a JWT.
export function jwtExpiryMs(jwt) {
  try {
    const exp = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString()).exp;
    return Number.isFinite(exp) ? exp * 1000 : null;
  } catch {
    return null;
  }
}
