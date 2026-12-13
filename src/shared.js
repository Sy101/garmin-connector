// Helpers shared by the Garmin and TrainingPeaks MCP servers.
import * as z from 'zod';

const MAX_CHARS = 80_000; // well inside Claude Desktop's ~150k-character tool-result limit

// An error whose message is meant for the user (shown as-is, without a stack trace).
export class UserError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export const READ_ONLY = { readOnlyHint: true, openWorldHint: true };

export const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
  .refine((d) => !Number.isNaN(Date.parse(`${d}T12:00:00Z`)) && shiftDate(d, 0) === d, 'Not a real calendar date');

// Runs a tool body and turns the result or a UserError into an MCP tool result.
export async function run(fn) {
  try {
    let text = JSON.stringify({ today: localDate(new Date()), data: compact(await fn()) ?? null });
    if (text.length > MAX_CHARS) text = text.slice(0, MAX_CHARS) + '\n[TRUNCATED: result too large. Ask for a shorter date range or fewer items.]';
    return { content: [{ type: 'text', text }] };
  } catch (err) {
    if (!(err instanceof UserError)) console.error(err); // stderr goes to Claude Desktop's MCP log
    return { content: [{ type: 'text', text: err instanceof UserError ? err.message : `Unexpected error: ${err.message}` }], isError: true };
  }
}

// Every day from start to end inclusive, stopping one past `cap` so callers can detect "too long".
export function daysBetween(start, end, cap) {
  const out = [];
  for (let d = start; d <= end && out.length <= cap; d = shiftDate(d, 1)) out.push(d);
  return out;
}

export function shiftDate(isoDay, n) {
  const d = new Date(`${isoDay}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export const localDate = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// Drops null and empty fields from objects to save space. Array items are kept in place
// (as null if empty), because Garmin uses array positions as columns, e.g. [timestamp, value].
export function compact(v) {
  if (Array.isArray(v)) return v.map((x) => compact(x) ?? null);
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    const o = {};
    for (const [k, x] of Object.entries(v)) {
      const c = compact(x);
      if (c !== undefined) o[k] = c;
    }
    return Object.keys(o).length ? o : undefined;
  }
  return v === null || v === '' ? undefined : v;
}
