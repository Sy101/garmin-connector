// Test-only network guard for the calendar tests: a fetch to anything but a loopback literal is refused before any
// socket or DNS lookup, recorded, and reported on stderr. Loaded in-process by the unit tests and with
// NODE_OPTIONS=--import in the servers the stdio tests start. Not a test file itself (no .test.js suffix).
export const blocked = [];
const real = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const host = new URL(input instanceof Request ? input.url : String(input)).hostname;
  if (host === '127.0.0.1' || host === '[::1]') return real(input, init);
  blocked.push(host);
  process.stderr.write('NO-NETWORK GUARD: blocked a fetch to a non-loopback host\n');
  return Promise.reject(new TypeError('blocked by the test network guard'));
};
