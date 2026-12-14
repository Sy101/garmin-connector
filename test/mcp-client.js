// Tiny stdio MCP client for the end-to-end tests: spawns a built server and talks JSON-RPC to it.
import { spawn } from 'node:child_process';

const children = [];
export const killAll = () => children.forEach((c) => c.kill()); // call in after(), so a failed test leaves no process behind

export function startMcp(entry, env) {
  const child = spawn(process.execPath, [entry], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'inherit'] });
  children.push(child);
  const pending = new Map();
  let buf = '', id = 0;
  child.stdout.setEncoding('utf8'); // decode as a stream, so a character split across chunks survives
  child.stdout.on('data', (d) => {
    buf += d;
    for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
      const msg = JSON.parse(buf.slice(0, i));
      pending.get(msg.id)?.(msg);
    }
  });
  child.on('exit', () => pending.forEach((resolve) => resolve({ result: { isError: true, content: [{ text: 'server exited' }] } }))); // fail fast, don't hang
  const send = (m) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
  const rpc = (method, params) => new Promise((resolve) => { pending.set(++id, resolve); send({ id, method, params }); });
  const ready = rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
    .then(() => send({ method: 'notifications/initialized' }));
  const call = async (name, args = {}) => { await ready; return (await rpc('tools/call', { name, arguments: args })).result; };
  return { call, list: async () => { await ready; return (await rpc('tools/list')).result; }, stop: () => child.kill() };
}

export const data = (r) => JSON.parse(r.content[0].text).data;
