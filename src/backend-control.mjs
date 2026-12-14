import { readFile, mkdir, writeFile, link, unlink, open } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { namedNode } from './processes.mjs';
import { processNames, assertDevelopmentHome } from './development.mjs';

const entry = fileURLToPath(new URL('./command.mjs', import.meta.url));
export async function readJson(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null;throw error; }
}

export async function backendAuth(home) {
  await mkdir(home, { recursive: true, mode: 0o700 });
  const path = join(home, 'backend-auth.json');
  let value = await readJson(path);
  if (!value) {
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify({ token: randomBytes(32).toString('hex') }), { mode: 0o600, flag: 'wx' });
      try { await link(temporary, path); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    } finally { await unlink(temporary); }
    value = await readJson(path);
  }
  if (!/^[a-f0-9]{64}$/.test(value?.token ?? '')) throw new Error('Invalid local backend credential.');
  return { Authorization: `Bearer ${value.token}` };
}

export async function backendStatus(home, { development = false } = {}) {
  const saved = await readJson(join(home, 'backend.json'));
  if (!saved) return { online: false, development };
  // Never send the local credential to an address read from an unchecked file.
  const url = new URL(saved.url);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.pathname !== '/' || url.username || url.password || url.search || url.hash) throw new Error('Invalid local backend address.');
  try {
    const response = await fetch(url.origin + '/health', { headers: await backendAuth(home), redirect: 'error', signal: AbortSignal.timeout(700) });
    if (!response.ok) return { online: false, ...saved };
    const health = await response.json();
    const sameHome = health.instance === saved.instance && health.home === resolve(home);
    const healthDevelopment = health.development === true;
    return { ...saved, ...health, online: sameHome && healthDevelopment === development,
      identity_mismatch: sameHome && healthDevelopment !== development };
  } catch { return { ...saved, online: false }; }
}

export async function ensureBackend(home, { development = false, legacyHome } = {}) {
  home = development ? assertDevelopmentHome(home, { legacyHome }) : resolve(home);
  const status = await backendStatus(home, { development });
  if (status.identity_mismatch) throw Object.assign(new Error('现有后台的开发身份与请求不一致；请使用独立 home，不能复用错误身份后台。'), { code: 'BACKEND_IDENTITY_MISMATCH' });
  if (status.online) return status;
  await backendAuth(home);
  const node = await namedNode(home, processNames(development).backend);
  const log = await open(join(home, 'backend.log'), 'a', 0o600);
  let child;
  try { child = spawn(node, [entry, 'backend-run', '--home', home, ...(development ? ['--development'] : [])], { detached: true, stdio: ['ignore', log.fd, log.fd] });child.unref(); }
  finally { await log.close(); }
  let failed;
  child.once('error', error => { failed = error; });
  for (let attempt = 0; attempt < 80; attempt++) {
    if (failed) throw failed;
    const state = await backendStatus(home, { development });
    if (state.online) return state;
    await delay(100);
  }
  throw new Error('Shared Agents backend did not start. See backend.log in the data directory.');
}

export async function stopBackend(home, { development = false } = {}) {
  const status = await backendStatus(home, { development });
  if (!status.online) return { stopped: false };
  const response = await fetch(status.url + '/control/stop', { method: 'POST', headers: await backendAuth(home), redirect: 'error', signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error('Could not stop the shared backend.');
  for (let attempt = 0; attempt < 100; attempt++) {
    if (!(await backendStatus(home, { development })).online && !await readJson(join(home, 'backend.lock'))) {
      let running = true;
      try { process.kill(status.pid, 0); }
      catch (error) { if (error.code === 'ESRCH') running = false;else throw error; }
      if (!running) return { stopped: true, pid: status.pid };
    }
    await delay(100);
  }
  throw new Error('Shared backend is still stopping; native work has not been cancelled.');
}

export async function backendConnection(home, path, { development = false } = {}) {
  const backend = await ensureBackend(home, { development });
  const node = await namedNode(home, processNames(development).hook);
  const quote = value => "'" + value.replaceAll("'", "'\"'\"'") + "'";
  return { url: backend.url + path, http_headers_helper: [node, entry, 'backend-headers', '--home', resolve(home), ...(development ? ['--development'] : [])].map(quote).join(' ') };
}

// The stdio entry is a protocol bridge, not a second execution service: it
// forwards each MCP message to the same authenticated shared backend. Command
// and args stay separate so spaces, quotes and non-ASCII data-directory paths
// never pass through a shell.
export async function stdioConnection(home, path, { node = process.execPath, development = false } = {}) {
  const names = processNames(development);
  const name = path === '/board' ? names.board : path === '/mcp' ? names.mcp : null;
  if (!name) throw new Error('Unknown MCP endpoint.');
  const command = await namedNode(home, name, { node });
  return {
    command,
    args: [entry, 'serve', '--home', resolve(home), ...(path === '/board' ? ['--panel-only'] : []), ...(development ? ['--development'] : [])],
  };
}

export async function connectionConfig(home, transport, path, options) {
  if (transport === 'stdio') return stdioConnection(home, path, options);
  if (transport === 'http') return backendConnection(home, path, options);
  throw new Error('--transport must be stdio or http.');
}

// The stdio entry is a protocol bridge, not a second execution service: it
// forwards MCP messages to the same authenticated shared backend. Each message
// is forwarded verbatim: the bridge never rewrites arguments from its own
// startup environment, because one long-lived bridge outlives every chat that
// may reuse it. Request source therefore stays per message (host `_meta` or an
// explicitly declared `source`). Forwarding is concurrent so a long-running
// read-only call (work_wait) can never block a cancellation notification or a
// later query. Command and args stay separate so spaces, quotes and non-ASCII
// data-directory paths never pass through a shell.
const BRIDGE_MAX_IN_FLIGHT = 64;

export async function bridgeStdio(home, { panelOnly = false, development = false, input = process.stdin, output = process.stdout } = {}) {
  const { createInterface } = await import('node:readline');
  if (development) assertDevelopmentHome(home);
  const backend = await ensureBackend(home, { development });
  const url = backend.url + (panelOnly ? '/board' : '/mcp');
  const headers = { ...await backendAuth(home), 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-06-18' };
  const lines = createInterface({ input, crlfDelay: Infinity });
  // Only protocol frames may reach stdout. A failed write (client already gone)
  // must never surface as console noise.
  const write = text => {
    if (!text) return;
    try { output.write(text.endsWith('\n') ? text : text + '\n'); } catch { /* stdout closed */ }
  };
  const failureText = message => message.method === 'tools/call'
    ? 'Shared backend could not confirm this operation. Inspect the original work order before retrying.'
    : 'Shared backend is unavailable. Check backend status and backend.log; the transport was not changed automatically.';
  const errorFrame = (message, text) => JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: text } });
  // id -> AbortController. A request stays registered until its HTTP response
  // settles or the client cancels it, so notifications/cancelled can abort the
  // exact backend observation and let the shared backend release its watcher.
  const pending = new Map();
  const jobs = new Set();
  const forward = (line, entry) => {
    const job = (async () => {
      try {
        const response = await fetch(url, {
          method: 'POST', headers, body: line, redirect: 'error',
          signal: entry
            ? AbortSignal.any([entry.controller.signal, AbortSignal.timeout(120000)])
            : AbortSignal.timeout(120000),
        });
        if (!response.ok) throw new Error('Shared backend rejected the request.');
        if (response.status !== 202) {
          const text = await response.text();
          if (text.trim()) write(text);
        }
      } catch (error) {
        // A client cancellation is not a failure: JSON-RPC requires no response
        // for it, and the cancelled call was already rejected by the caller.
        if (entry?.controller.signal.aborted) return;
        if (entry) write(errorFrame(entry.message, failureText(entry.message)));
        // Notifications carry no response; forwarding failures stay silent.
      } finally {
        if (entry && pending.get(entry.message.id) === entry) pending.delete(entry.message.id);
        jobs.delete(job);
      }
    })();
    jobs.add(job);
  };
  try {
    for await (const line of lines) {
      let message;
      try { message = JSON.parse(line); }
      catch { continue; }
      if (message?.method === 'notifications/cancelled') {
        const cancelled = pending.get(message.params?.requestId);
        if (cancelled) cancelled.controller.abort();
        continue;
      }
      if (message?.id === undefined) { forward(line); continue; }
      if (pending.size >= BRIDGE_MAX_IN_FLIGHT) {
        write(errorFrame(message, 'Too many concurrent requests on the stdio bridge.'));
        continue;
      }
      const entry = { message, controller: new AbortController() };
      pending.set(message.id, entry);
      forward(line, entry);
    }
  } finally {
    // stdin EOF or transport close: abort every forwarded observation and wait
    // for the HTTP requests to settle, then exit. The shared backend itself is
    // left running for other clients.
    for (const entry of pending.values()) entry.controller.abort();
    pending.clear();
    await Promise.allSettled([...jobs]);
  }
}
