import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import { tempDirectory } from './temp.mjs';
import { SOURCE_META } from '../src/source.mjs';
import { createMcp } from '../src/mcp.mjs';
import { Workbench } from '../src/workbench.mjs';
import { OrderBook } from '../src/orders.mjs';
import { assertDevelopmentHome } from '../src/development.mjs';
import { preparePlugin } from '../src/plugin.mjs';
import { startBackend } from '../src/backend.mjs';
import { backendStatus, ensureBackend, stopBackend } from '../src/backend-control.mjs';
import { mergeOrderEvents, orderEventVersion, safeText } from '../src/order-events.mjs';
import { Consumer } from '../src/worker.mjs';
import { randomUUID } from 'node:crypto';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../src/command.mjs', import.meta.url));

async function fixture(t) {
  const root = await tempDirectory('cta-review-fixes-');
  const home = join(root, 'dev-home');const directory = join(root, 'project');
  await mkdir(home, { recursive: true });await mkdir(directory, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, home, directory };
}

async function connect(t, home, options = {}) {
  const server = await createMcp(home, options);
  const client = new Client({ name: 'review-fixes', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();await server.connect(a);await client.connect(b);
  t.after(async () => { await client.close();await server.close(); });
  return client;
}

test('source metadata stays per request across chats and backend environment never assigns chat IDs', async t => {
  const f = await fixture(t);const client = await connect(t, f.home);
  const previous = process.env.CODEX_THREAD_ID;
  process.env.CODEX_THREAD_ID = 'backend-must-not-inherit';
  t.after(() => { if (previous === undefined) delete process.env.CODEX_THREAD_ID;else process.env.CODEX_THREAD_ID = previous; });
  const submit = (goal, source) => client.callTool({ name: 'work_submit', arguments: { goal },
    ...(source ? { _meta: { [SOURCE_META]: source } } : {}) });
  const first = (await submit('chat A task', { chat_id: 'chat-a', turn_id: 'turn-a' })).structuredContent;
  const second = (await submit('chat B task', { chat_id: 'chat-b' })).structuredContent;
  const unlinked = (await submit('no request source')).structuredContent;
  const work = new Workbench(f.home);t.after(() => work.close());
  assert.deepEqual((await work.list({ filter: 'chat', chat_id: 'chat-a' })).orders.map(order => order.order_id), [first.order_id]);
  assert.deepEqual((await work.list({ filter: 'chat', chat_id: 'chat-b' })).orders.map(order => order.order_id), [second.order_id]);
  assert.deepEqual((await work.list({ filter: 'unlinked' })).orders.map(order => order.order_id), [unlinked.order_id]);
  assert.equal((await work.detail({ order_id: unlinked.order_id })).source, null);
  const spoof = await client.callTool({ name: 'work_submit', arguments: { goal: 'argument source forbidden', source: { chat_id: 'chat-a' } } });
  assert.equal(spoof.isError, true);
  assert.equal((await work.list({ filter: 'all' })).total, 3);
});

test('one long-lived stdio bridge forwards every request verbatim and never inherits its startup chat', async t => {
  const f = await fixture(t);const backend = await startBackend(f.home, { development: true });
  const clients = [];
  t.after(async () => { for (const client of clients.reverse()) await client.close();await backend.close(); });
  // A fixed startup environment: this single bridge process outlives every chat
  // that later reuses it, so it must not attribute any request to startup-chat-a.
  const openBridge = async panelOnly => {
    const client = new Client({ name: panelOnly ? 'bridge-board' : 'bridge-model', version: '1' });
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [cli, 'serve', '--development', '--home', f.home, ...(panelOnly ? ['--panel-only'] : [])],
      env: { ...process.env, CODEX_THREAD_ID: 'startup-chat-a', CODEX_SESSION_ID: 'startup-chat-a', CODEX_TURN_ID: 'startup-turn-a' },
      stderr: 'pipe',
    }));
    clients.push(client);return client;
  };
  const model = await openBridge(false);
  const book = new OrderBook(f.home);
  const submit = async (args, chat) => {
    const result = await model.callTool({ name: 'work_submit', arguments: args,
      ...(chat ? { _meta: { [SOURCE_META]: { chat_id: chat } } } : {}) });
    assert.ok(!result.isError, JSON.stringify(result));
    return result.structuredContent;
  };
  const viaHost = await submit({ executor: 'dsh', goal: 'host attributed chat' }, 'chat-a');
  const secondHost = await submit({ executor: 'dsh', goal: 'second host chat on the same bridge' }, 'chat-b');
  const unlinked = await submit({ executor: 'dsh', goal: 'no source on this request stays unlinked' });
  const declared = await submit({ executor: 'dsh', goal: 'caller declared grouping label', source: { chat_id: 'declared-chat-c', turn_id: 'declared-turn-c' } });
  const sourceOf = async id => (await book.request(id)).payload.source ?? null;
  assert.deepEqual(await sourceOf(viaHost.order_id), { chat_id: 'chat-a' });
  assert.deepEqual(await sourceOf(secondHost.order_id), { chat_id: 'chat-b' });
  assert.equal(await sourceOf(unlinked.order_id), null, 'the bridge startup environment must not become the source');
  assert.deepEqual(await sourceOf(declared.order_id), { chat_id: 'declared-chat-c', turn_id: 'declared-turn-c' });
  const hostWins = await model.callTool({ name: 'work_submit', arguments: { executor: 'dsh', goal: 'host meta beats a declared label' },
    _meta: { [SOURCE_META]: { chat_id: 'chat-a' } } });
  assert.deepEqual(await sourceOf(hostWins.structuredContent.order_id), { chat_id: 'chat-a' });

  // The same shared bridge used by the app-only board: no chat_id, no source.
  const board = await openBridge(true);
  const list = async args => (await board.callTool({ name: 'panel_workbench', arguments: args })).structuredContent;
  assert.equal((await list({ action: 'list' })).source_required, true);
  assert.deepEqual((await list({ action: 'list', chat_id: 'chat-b' })).orders.map(order => order.order_id), [secondHost.order_id]);
  assert.equal((await list({ action: 'list' })).source_required, true);
  const manual = await board.callTool({ name: 'panel_workbench', arguments: { action: 'submit', goal: 'manual without a chat', directory: f.directory, unlinked: true } });
  assert.equal(manual.isError, undefined, JSON.stringify(manual));
  assert.equal(manual.structuredContent.source, null);
});

test('development home rejects case variants, old children, links and missing descendants at every low-level entry', async t => {
  const f = await fixture(t);const legacyHome = join(f.root, 'legacy');await mkdir(legacyHome);
  const link = join(f.root, 'legacy-link');await symlink(legacyHome, link, { type: 'junction' });
  for (const candidate of [legacyHome, join(legacyHome, 'child'), join(link, 'missing', 'nested')]) {
    assert.throws(() => assertDevelopmentHome(candidate, { legacyHome }), /旧数据目录/);
  }
  if (process.platform === 'win32') assert.throws(() => assertDevelopmentHome(legacyHome.toUpperCase(), { legacyHome }), /旧数据目录/);
  assert.equal(assertDevelopmentHome(f.home, { legacyHome }), f.home);
  for (const [name, action] of Object.entries({
    createMcp: () => createMcp(join(link, 'child'), { development: true, legacyHome }),
    startBackend: () => startBackend(join(link, 'child'), { development: true, legacyHome }),
    preparePlugin: () => preparePlugin(join(link, 'child'), { development: true, legacyHome, root: join(f.root, 'marketplace') }),
  })) await assert.rejects(action, /旧数据目录/, name);
});

test('backend health binds the development identity and rejects cross-mode reuse', async t => {
  const f = await fixture(t);const backend = await startBackend(f.home, { development: true });
  t.after(() => backend.close());
  const status = await backendStatus(f.home, { development: true });
  assert.equal(status.online, true);assert.equal(status.development, true);
  await assert.rejects(ensureBackend(f.home, { development: false }), error => error.code === 'BACKEND_IDENTITY_MISMATCH');
});

test('safeText hides all common private-key forms and token argument spellings', () => {
  for (const type of ['PRIVATE KEY', 'RSA PRIVATE KEY', 'EC PRIVATE KEY', 'OPENSSH PRIVATE KEY']) {
    const text = `-----BEGIN ${type}-----\nSYNTHETIC_SECRET_BODY\n-----END ${type}-----`;
    assert.equal(safeText(text).includes('SYNTHETIC_SECRET_BODY'), false, type);
    assert.match(safeText(text), /已隐藏私钥/, type);
  }
  for (const text of ['--token=SYNTHETIC_ONLY', '--token SYNTHETIC_ONLY', 'token=SYNTHETIC_ONLY', 'Bearer SYNTHETIC_ONLY']) {
    assert.equal(safeText(text).includes('SYNTHETIC_ONLY'), false, text);
  }
});

test('mergeOrderEvents keeps sequence and dropped count stable across identical bounded refreshes', () => {
  const incoming = Array.from({ length: 100 }, (_, index) => ({ event_id: `native-${index}`, type: 'text', text: `event ${index}` }));
  let before = [];let eventSeq = 0;let dropped = 0;let retired = [];
  let merged = mergeOrderEvents(before, incoming, { eventSeq, dropped, retired, status: 'executing', statusChanged: true });
  const initial = { seq: merged.eventSeq, dropped: merged.dropped, ids: merged.events.map(event => event.event_id) };
  assert.equal(initial.seq, 101);assert.equal(initial.dropped, 1);
  for (let index = 0; index < 3; index++) {
    merged = mergeOrderEvents(merged.events, incoming, { eventSeq: merged.eventSeq, dropped: merged.dropped, retired: merged.retired, status: 'executing' });
    assert.equal(merged.eventSeq, initial.seq);assert.equal(merged.dropped, initial.dropped);
    assert.deepEqual(merged.events.map(event => event.event_id), initial.ids);
  }
});

test('unchanged native observations do not rewrite state or advance sequence, while real changes write once', async t => {
  const f = await fixture(t);const book = new OrderBook(f.home);await book.open();
  const order = await book.submit('work_submit', { goal: 'observation stability' });
  const nativeEvents = [{ event_id: 'native-1', type: 'text', text: 'same native event' }];
  await book.transition(order.order_id, 'executing', {
    conversation_id: 'native', progress: 'same', events: nativeEvents, event_version: orderEventVersion(nativeEvents),
  });
  const desktop = {
    async describe() { return { models: [] }; },
    observe(ids) { return ids.map(id => ({ id, status: 'running' })); },
    async progress() { return { status: 'executing', progress: 'same', events: nativeEvents, event_version: orderEventVersion(nativeEvents) }; },
  };
  const consumer = new Consumer(f.home, desktop);await consumer.open();
  try {
    const transition = consumer.book.transition.bind(consumer.book);let writes = 0;
    consumer.book.transition = async (...args) => { writes++;return transition(...args); };
    const before = await book.state(order.order_id);
    await consumer.tick();await consumer.tick();
    assert.equal(writes, 0);
    const after = await book.state(order.order_id);
    assert.equal(after.event_seq, before.event_seq);assert.equal(after.events_dropped, before.events_dropped);
    const changedEvents = [...nativeEvents, { event_id: 'native-2', type: 'tool', tool: 'Read', summary: 'file' }];
    desktop.progress = async () => ({ status: 'executing', progress: 'same', events: changedEvents, event_version: orderEventVersion(changedEvents) });
    await consumer.tick();assert.equal(writes, 1);
    assert.equal((await book.state(order.order_id)).event_seq, before.event_seq + 1);
  } finally { await consumer.close(); }
});

test('app request UUIDs make submit, append and cancel idempotent without mixing target IDs', async t => {
  const f = await fixture(t);const work = new Workbench(f.home);t.after(() => work.close());
  const input = { request_id: randomUUID(), goal: 'idempotent submit', directory: f.directory, unlinked: true };
  const first = await work.submit(input);const retry = await work.submit(input);
  assert.equal(first.order_id, input.request_id);assert.equal(retry.order_id, first.order_id);assert.equal(retry.reused, true);
  await assert.rejects(work.submit({ ...input, goal: 'changed payload must not replay' }), /different work/);
  const aliasInput = { order_id: randomUUID(), goal: 'order_id alias', directory: f.directory, unlinked: true };
  const alias = await work.submit(aliasInput);const aliasRetry = await work.submit(aliasInput);
  assert.equal(alias.order_id, aliasInput.order_id);assert.equal(aliasRetry.reused, true);
  await assert.rejects(work.submit({ ...aliasInput, request_id: randomUUID() }), /必须一致/);
  assert.equal((await work.list({ filter: 'all' })).total, 2);

  const append = { order_id: first.order_id, request_id: randomUUID(), message: 'append once' };
  const appended = await work.update('append', append);const appendRetry = await work.update('append', append);
  assert.equal(appended.order_id, append.request_id);assert.equal(appendRetry.reused, true);
  await assert.rejects(work.update('append', { ...append, message: 'changed append' }), /different work/);
  const cancel = { order_id: first.order_id, request_id: randomUUID() };
  const cancelled = await work.update('cancel', cancel);const cancelRetry = await work.update('cancel', cancel);
  assert.equal(cancelled.order_id, cancel.request_id);assert.equal(cancelRetry.reused, true);
  await assert.rejects(work.update('cancel', { order_id: first.order_id, request_id: first.order_id }), /独立/);
  assert.equal((await work.list({ filter: 'all' })).total, 2);
});

test('verification binds the current whole-task result across model appends, failures and state changes', async t => {
  const f = await fixture(t);const book = new OrderBook(f.home);await book.open();
  const work = new Workbench(f.home);t.after(() => work.close());
  const root = await work.submit({ goal: 'whole task verification', directory: f.directory, unlinked: true });
  await book.transition(root.order_id, 'completed', { output: { text: 'root done' } });
  await book.setVerification(root.order_id, { verified: true });
  assert.equal((await work.detail({ order_id: root.order_id })).accepted, true);

  const appended = await book.submit('work_update', { target_order: root.order_id, action: 'append', message: 'model direct append' });
  assert.equal((await work.detail({ order_id: root.order_id })).accepted, false);
  await assert.rejects(book.setVerification(root.order_id, { verified: true }), /运行中|整个任务/);
  await book.transition(appended.order_id, 'failed', { error: 'append failed' });
  await assert.rejects(book.setVerification(root.order_id, { verified: true }), /失败|整个任务/);
  assert.equal((await work.detail({ order_id: root.order_id })).accepted, false);

  await book.transition(appended.order_id, 'completed', { output: { text: 'append done' } });
  await book.setVerification(root.order_id, { verified: true });
  assert.equal((await work.detail({ order_id: root.order_id })).accepted, true);
  const second = await book.submit('work_update', { target_order: root.order_id, action: 'append', message: 'new result version' });
  assert.equal((await work.detail({ order_id: root.order_id })).accepted, false);
  await book.setVerification(root.order_id, { verified: false });
  await book.transition(second.order_id, 'completed', { output: { text: 'second done' } });
  await book.setVerification(root.order_id, { verified: true });
  assert.equal((await work.detail({ order_id: root.order_id })).accepted, true);
  await book.transition(second.order_id, 'failed', { error: 'result changed after review' });
  assert.equal((await work.detail({ order_id: root.order_id })).accepted, false);
  assert.equal((await work.list({ filter: 'all' })).orders.find(order => order.order_id === root.order_id).verification_status, 'unverified');
  await book.setVerification(root.order_id, { verified: false });
});

test('development cold start, its polling and the CLI status all keep the development identity', async t => {
  const f = await fixture(t);
  t.after(() => stopBackend(f.home, { development: true }).catch(() => {}));
  const started = await ensureBackend(f.home, { development: true });
  assert.equal(started.online, true, 'the first development cold start must not fall back to production polling');
  assert.equal(started.development, true);
  assert.equal((await backendStatus(f.home, { development: true })).online, true);
  const status = args => run(process.execPath, [cli, 'backend', 'status', '--home', f.home, ...args]);
  const development = JSON.parse((await status(['--development'])).stdout);
  assert.equal(development.online, true, 'the CLI must not report a running development backend as offline');
  assert.equal(development.development, true);
  const production = JSON.parse((await status([])).stdout);
  assert.equal(production.online, false);
  assert.equal(production.identity_mismatch, true, 'the development backend is never reused as a production backend');
});

test('development board defaults steer new model and board submissions, and a retry keeps the original order', async t => {
  const f = await fixture(t);
  const preference = async model => writeFile(join(f.home, 'delegation.json'),
    JSON.stringify({ enabled: false, executor: 'qoder', route: { provider: 'qoder', model } }));
  await preference('Efficient');
  const client = await connect(t, f.home, { development: true });
  const book = new OrderBook(f.home);
  const call = async args => {
    const result = await client.callTool({ name: 'work_submit', arguments: args });
    assert.ok(!result.isError, JSON.stringify(result));
    return result.structuredContent;
  };
  const input = { order_id: randomUUID(), goal: 'board default route', directory: f.directory };
  const first = await call(input);
  const stored = (await book.request(first.order_id)).payload;
  assert.equal(stored.executor, 'qoder');assert.equal(stored.provider, 'qoder');assert.equal(stored.model, 'Efficient');
  const explicit = await call({ goal: 'explicit one-off model', directory: f.directory, executor: 'qoder', provider: 'qoder', model: 'Auto' });
  assert.equal((await book.request(explicit.order_id)).payload.model, 'Auto');
  const other = await call({ executor: 'dsh', goal: 'a different executor keeps its own default model' });
  const otherPayload = (await book.request(other.order_id)).payload;
  assert.equal(otherPayload.executor, 'dsh');
  assert.equal(otherPayload.provider, undefined);assert.equal(otherPayload.model, undefined);assert.equal(otherPayload.effort, undefined);

  const work = new Workbench(f.home);t.after(() => work.close());
  const manual = { request_id: randomUUID(), goal: 'board manual default', directory: f.directory, unlinked: true };
  const submitted = await work.submit(manual);
  assert.equal((await book.request(submitted.order_id)).payload.model, 'Efficient');

  await preference('Auto');
  const retry = await call(input);
  assert.equal(retry.order_id, first.order_id);assert.equal(retry.reused, true);
  assert.equal((await book.request(first.order_id)).payload.model, 'Efficient', 'a changed default must not rewrite the saved order');
  const changed = await client.callTool({ name: 'work_submit', arguments: { ...input, goal: 'changed work' } });
  assert.equal(changed.isError, true);assert.match(changed.content[0].text, /already bound to different work/);
  const manualRetry = await work.submit(manual);
  assert.equal(manualRetry.order_id, submitted.order_id);assert.equal(manualRetry.reused, true);
  assert.equal(manualRetry.requested_model, 'Efficient', 'the retry receipt reports the route the first submission resolved');
  assert.equal((await book.request(submitted.order_id)).payload.model, 'Efficient');
  await assert.rejects(work.submit({ ...manual, goal: 'changed manual work' }), /different work/);
  // A saved order is never re-gated by a permission choice made afterwards: the
  // original request already owns its work order and must stay retryable.
  await writeFile(join(f.home, 'delegation.json'), JSON.stringify({
    enabled: false, executor: 'qoder', route: { provider: 'qoder', model: 'Auto' }, qoder_permission: 'bypass_permissions',
  }));
  assert.equal((await call(input)).order_id, first.order_id);
  assert.equal((await work.submit(manual)).order_id, submitted.order_id);
  const appended = await work.update('append', { order_id: submitted.order_id, request_id: randomUUID(), message: 'follow the original session' });
  const followUp = (await book.request(appended.order_id)).payload;
  assert.equal(followUp.executor, 'qoder');
  assert.equal(followUp.provider, undefined);assert.equal(followUp.model, undefined, 'an append reuses the original conversation model instead of the new default');
});

test('production model submissions ignore board defaults and still reject a declared source', async t => {
  const f = await fixture(t);
  await writeFile(join(f.home, 'delegation.json'),
    JSON.stringify({ enabled: true, executor: 'qoder', route: { provider: 'qoder', model: 'Efficient' } }));
  const client = await connect(t, f.home);
  const book = new OrderBook(f.home);
  const order = (await client.callTool({ name: 'work_submit', arguments: { goal: 'production untouched' } })).structuredContent;
  const payload = (await book.request(order.order_id)).payload;
  assert.equal(payload.executor, undefined);assert.equal(payload.model, undefined);
  const declared = await client.callTool({ name: 'work_submit', arguments: { goal: 'declared source', source: { chat_id: 'chat-x' } } });
  assert.equal(declared.isError, true);
});

test('work_submit tools/list describes the saved board default only in development mode', async t => {
  const f = await fixture(t);
  const described = async (options) => {
    const client = await connect(t, f.home, options);
    const tool = (await client.listTools()).tools.find(item => item.name === 'work_submit');
    return tool.description;
  };
  const development = await described({ development: true });
  const production = await described({});
  assert.ok(!development.includes('dsh (default)'), 'development must not claim a DSH fallback: ' + development);
  assert.match(development, /default executor and pinned model saved at the top of this board/);
  assert.match(development, /explicit choice on this request always wins/);
  assert.match(development, /never applied to another/);
  assert.match(development, /even if the board defaults changed afterwards/);
  assert.match(development, /caller-declared, never verified/, 'the declared source is still labelled as grouping, not authentication');
  assert.ok(production.includes('executor selects dsh (default)'), 'production keeps the DSH default: ' + production);
  assert.ok(!production.includes('saved at the top of this board'), 'production does not advertise board defaults');
  assert.ok(!production.includes('caller-declared'), 'production keeps no declared-source note');
});
