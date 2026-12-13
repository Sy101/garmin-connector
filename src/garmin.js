// Garmin Personal API client: exchanges the user's Personal API key for a
// 24-hour bearer token (kept in memory only) and does read-only GETs.
// Endpoints and auth follow Garmin's own client: github.com/garmin/connect-personal-api-python

const BASE_URL = (process.env.GARMIN_PERSONAL_API_BASE_URL || 'https://personal.connectapi.garmin.com').replace(/\/+$/, '');
const TOKEN_PATH = '/personalapitoken-service/personal-api/personal-api-key/token';
const REFRESH_WINDOW_MS = 60 * 60 * 1000; // renew a token that has under an hour left, like Garmin's client
const TIMEOUT_MS = 30_000;

export const KEY_PAGE = 'https://connect.garmin.com/app/settings/personalApiToken';
const HOW_TO_FIX =
  `Tell the user how to fix it: 1) open ${KEY_PAGE} (signed in to Garmin Connect), ` +
  '2) click "Create Key", accept the terms, choose "1 year", and copy the key, ' +
  '3) in Claude Desktop open Settings > Extensions, click the Garmin Connect extension, paste the new key into its settings and save, ' +
  '4) switch the extension off and on again (or restart Claude Desktop) so the new key is used.';
const BAD_KEY = `Garmin did not accept the key: it is mistyped, expired, or was deleted. ${HOW_TO_FIX}`;

export class GarminError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export function createGarminClient(apiKey, { fetchImpl = fetch, now = Date.now } = {}) {
  const key = (apiKey ?? '').trim();
  let token = null; // { value, expiresAt } in ms
  let pending = null; // in-flight exchange, shared by parallel calls

  function getToken(force) {
    if (!key) return Promise.reject(new GarminError(`No Garmin key has been set up yet. ${HOW_TO_FIX}`));
    if (!force && token && token.expiresAt - now() > REFRESH_WINDOW_MS) return Promise.resolve(token.value);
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

  // GET with the bearer token; on a 401 the key is exchanged again once.
  async function send(path, params, accept) {
    const url = new URL(BASE_URL + path);
    for (const [k, v] of Object.entries(params ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
    for (let attempt = 0; ; attempt++) {
      const res = await request(url, { headers: { Accept: accept, Authorization: `Bearer ${await getToken(attempt > 0)}` } });
      if (res.ok) return res;
      if (res.status === 401 && attempt === 0) continue;
      if (res.status === 401) throw new GarminError(BAD_KEY, 401);
      if (res.status === 403) throw new GarminError(`Garmin does not share this data through the Personal API (${url.pathname}).`, 403);
      if (res.status === 404) throw new GarminError(`Garmin has no data for this (${url.pathname}). The watch may not have recorded it that day.`, 404);
      if (res.status === 429) throw new GarminError('Garmin is limiting requests right now. Wait a few minutes, then ask for less data at a time.', 429);
      const body = (await res.text()).slice(0, 300);
      throw new GarminError(`Garmin returned HTTP ${res.status} for ${url.pathname}${body ? `: ${body}` : ''}`, res.status);
    }
  }

  async function get(path, params) {
    const text = await (await send(path, params, 'application/json')).text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      throw new GarminError(`Garmin sent an unexpected reply for ${path}. Garmin may be having problems; try again later.`);
    }
  }

  async function getBytes(path) {
    return new Uint8Array(await (await send(path, undefined, 'application/zip, application/octet-stream')).arrayBuffer());
  }

  return { get, getBytes };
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
