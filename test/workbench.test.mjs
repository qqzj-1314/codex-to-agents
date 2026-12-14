import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { tempDirectory } from './temp.mjs';
import { Workbench } from '../src/workbench.mjs';
import { OrderBook } from '../src/orders.mjs';
import { createMcp, MCP_LIMITS } from '../src/mcp.mjs';
import { panelHtml } from '../src/panel.mjs';
import { preparePlugin } from '../src/plugin.mjs';
import { assertDevelopmentHome, installationIdentity } from '../src/development.mjs';
import { pluginPreview, pluginInstall } from '../src/command.mjs';
import { startBackend } from '../src/backend.mjs';
import { backendAuth } from '../src/backend-control.mjs';
import { mergeOrderEvents, safeText } from '../src/order-events.mjs';

async function fixture(t) {
  const root = await tempDirectory('cta-workbench-');
  const home = join(root, 'dev-home');const directory = join(root, 'synthetic-project');
  await mkdir(home, { recursive: true });await mkdir(directory, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, home, directory };
}

async function connect(t, home, { development = true, panelOnly = true } = {}) {
  const server = await createMcp(home, { development, panelOnly });
  const client = new Client({ name: 'workbench-contract', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);await client.connect(b);
  t.after(async () => { await client.close();await server.close(); });
  return { server, client };
}

const call = (client, name, args) => client.callTool({ name, arguments: args });

test('workbench filters source chats, paginates roots, preserves one-off models and separates verification', async t => {
  const f = await fixture(t);const work = new Workbench(f.home);
  t.after(() => work.close());
  await writeFile(join(f.home, 'delegation.json'), JSON.stringify({
    enabled: false, executor: 'qoder', route: { provider: 'qoder', model: 'Default-Model' },
  }));
  const first = await work.submit({ goal: 'first synthetic goal token=secret-one', directory: f.directory, chat_id: 'chat-a', turn_id: 'turn-a' });
  assert.equal(first.requested_model, 'Default-Model');
  const second = await work.submit({ goal: 'second synthetic goal', directory: f.directory, chat_id: 'chat-b', provider: 'qoder', model: 'One-Off' });
  assert.equal(second.requested_model, 'One-Off');
  const unlinked = await work.submit({ goal: 'explicitly unlinked', directory: f.directory, unlinked: true });
  assert.equal(unlinked.source, null);

  const chatA = await work.list({ filter: 'chat', chat_id: 'chat-a' });
  assert.equal(chatA.total, 1);assert.deepEqual(chatA.orders.map(order => order.order_id), [first.order_id]);
  assert.equal((await work.list({ filter: 'chat' })).source_required, true);
  assert.equal((await work.list({ filter: 'chat', chat_id: 'chat-b' })).orders[0].order_id, second.order_id);
  assert.equal((await work.list({ filter: 'unlinked' })).orders[0].order_id, unlinked.order_id);

  const page1 = await work.list({ filter: 'all', limit: 1 });
  const page2 = await work.list({ filter: 'all', limit: 1, cursor: page1.next_cursor });
  const page3 = await work.list({ filter: 'all', limit: 1, cursor: page2.next_cursor });
  assert.equal(page1.orders.length, 1);assert.equal(page2.orders.length, 1);assert.equal(page3.orders.length, 1);
  assert.equal(new Set([...page1.orders, ...page2.orders, ...page3.orders].map(order => order.order_id)).size, 3);
  await assert.rejects(work.list({ filter: 'all', cursor: 'not-a-cursor' }), /游标/);

  const book = new OrderBook(f.home);
  await book.transition(first.order_id, 'executing', {
    conversation_id: 'native-a', route: { provider: 'qoder', model: 'Default-Model' }, native_model: 'Actual-Model',
    progress: 'running token=progress-secret', output: { text: 'partial password=result-secret' },
    events: [{ event_id: 'tool-1', type: 'tool', tool: 'Bash', text: 'run', summary: 'command --token cli-secret' }],
  });
  const detail = await work.detail({ order_id: first.order_id, event_limit: 10 });
  assert.equal(detail.goal.includes('secret-one'), false);
  assert.equal(detail.output_summary.includes('result-secret'), false);
  assert.equal(detail.reported_model, 'Actual-Model');
  assert.equal(detail.requested_model, 'Default-Model');
  assert.equal(detail.accepted, false);assert.equal(detail.executor_reported_completed, false);
  assert.equal(JSON.stringify(detail.events).includes('cli-secret'), false);
  const toolEvent = detail.events.events.find(event => event.tool === 'Bash');
  assert.ok(toolEvent);assert.equal(toolEvent.summary.includes('[已隐藏]'), true);

  const appended = await work.update('append', { order_id: first.order_id, message: 'continue with original route' });
  assert.equal(appended.operation, 'append_queued');
  const appendRequest = await book.request(appended.order_id);
  assert.equal(appendRequest.payload.model, undefined);assert.equal(appendRequest.payload.executor, 'qoder');
  const withUpdate = await work.detail({ order_id: first.order_id });
  assert.equal(withUpdate.updates.length, 1);assert.equal(withUpdate.activity_status, 'queued');
  assert.equal(withUpdate.requested_model, 'Default-Model');

  const cancelling = await work.update('cancel', { order_id: first.order_id });
  assert.equal(cancelling.operation, 'cancellation_queued');assert.equal(cancelling.cancellation_confirmed, false);
  assert.match(cancelling.message, /不表示任务已经停止/);
  await assert.rejects(work.verify({ order_id: first.order_id, verified: true }), /不能标记|只有/);
  await book.transition(appended.order_id, 'completed');
  await book.transition(cancelling.order_id, 'completed');
  await book.transition(first.order_id, 'completed', { output: { text: 'self reported done' } });
  assert.equal((await work.detail({ order_id: first.order_id })).accepted, false);
  await work.verify({ order_id: first.order_id, verified: true, note: 'synthetic review' });
  const verified = await work.detail({ order_id: first.order_id });
  assert.equal(verified.accepted, true);assert.equal(verified.verification.reviewer, 'user');
  await work.verify({ order_id: first.order_id, verified: false });
  assert.equal((await work.detail({ order_id: first.order_id })).accepted, false);
  await work.verify({ order_id: first.order_id, verified: true });
  const continued = await work.update('append', { order_id: first.order_id, message: 'new work invalidates old review' });
  assert.equal((await work.detail({ order_id: first.order_id })).accepted, false);
  await assert.rejects(work.verify({ order_id: first.order_id, verified: true }), /自报完成|运行中/);
  await book.transition(continued.order_id, 'completed');
  await assert.rejects(book.inspect('../escape'), /Invalid/);
});

test('event retention, redaction and cursor pages stay bounded without duplicate IDs', async t => {
  const f = await fixture(t);const book = new OrderBook(f.home);await book.open();
  const order = await book.submit('work_submit', { goal: 'event bounds', directory: f.directory, source: { chat_id: 'chat-events' } });
  for (let index = 0; index < 130; index++) {
    await book.transition(order.order_id, 'executing', {
      events: [{ event_id: `event-${index}`, type: index % 2 ? 'text' : 'tool', tool: 'Read', text: `event ${index}`, summary: `token=secret-${index}` }],
    });
  }
  await book.transition(order.order_id, 'executing', { events: [{ event_id: 'event-129', type: 'text', text: 'replacement' }] });
  const state = await book.state(order.order_id);
  assert.equal(state.events.length, 100);assert.equal(state.events.filter(event => event.event_id === 'event-129').length, 1);
  assert.ok(state.events_dropped >= 30);
  const work = new Workbench(f.home);t.after(() => work.close());
  const latest = await work.detail({ order_id: order.order_id, event_limit: 20 });
  assert.equal(latest.events.events.length, 20);assert.equal(latest.events.has_more, true);
  assert.equal(latest.events.events.at(-1).text, 'replacement');
  const earlier = await work.detail({ order_id: order.order_id, event_limit: 20, event_cursor: latest.events.next_cursor });
  assert.equal(earlier.events.events.length, 20);
  assert.equal(earlier.events.events.some(event => event.event_id === latest.events.events[0].event_id), false);
  assert.equal(JSON.stringify(latest).includes('secret-129'), false);
  const merged = mergeOrderEvents([], [{ event_id: 'same', type: 'text', text: 'one' }], {});
  const deduped = mergeOrderEvents(merged.events, [{ event_id: 'same', type: 'text', text: 'two' }], { eventSeq: merged.eventSeq });
  assert.equal(deduped.events.length, 1);assert.equal(deduped.events[0].text, 'two');
  assert.equal(safeText('Authorization: Bearer abcdefghijklmnop').includes('abcdefghijklmnop'), false);
});

test('development plugin has independent hook identity, isolated preview and development panel contract', async t => {
  const f = await fixture(t);const root = join(f.root, 'dev-marketplace');
  const plugin = await preparePlugin(f.home, { root, development: true });
  const identity = installationIdentity(true);
  assert.equal(plugin.selector, 'agents-workbench-dev@codex-to-agents-dev-local');
  assert.equal(plugin.panel_uri, 'ui://codex-to-agents-dev/board/v1');
  const manifest = JSON.parse(await readFile(join(plugin.plugin, '.codex-plugin/plugin.json'), 'utf8'));
  assert.equal(manifest.name, identity.plugin);assert.equal(manifest.hooks, './hooks/hooks.json');
  assert.equal(manifest.interface.displayName, 'Agents 协作台（开发版）');
  const mcp = JSON.parse(await readFile(join(plugin.plugin, '.mcp.json'), 'utf8'));
  assert.ok(mcp.mcpServers.agents_workbench_dev);assert.equal(mcp.mcpServers.agents_board, undefined);
  assert.ok(mcp.mcpServers.agents_workbench_dev.args.includes('--development'));
  const hook = JSON.parse(await readFile(join(plugin.plugin, 'hooks/hooks.json'), 'utf8')).hooks.UserPromptSubmit[0].hooks[0];
  assert.match(hook.command, /--development/);assert.ok(hook.command.includes(f.home));
  assert.throws(() => assertDevelopmentHome(f.root, { legacyHome: f.root }), /旧数据目录/);

  const preview = await pluginPreview({ home: join(f.root, 'preview-home'), transport: 'stdio' }, { root: join(f.root, 'preview-marketplace') });
  assert.equal(preview.installed, false);assert.equal(preview.global_changes, 'none');
  assert.equal(preview.original_installation, 'untouched');assert.equal(preview.hooks_installed, true);

  const registrations = [];const codexCalls = [];
  const installed = await pluginInstall({ home: join(f.root, 'install-home'), development: true, codex: 'synthetic', transport: 'stdio' }, {
    root: join(f.root, 'install-marketplace'),
    register: async (...args) => { registrations.push(args); },
    runCodex: async args => { codexCalls.push(args); },
  });
  assert.equal(installed.backup, null);assert.equal(installed.mcp, 'codex-to-agents-dev');
  assert.equal(installed.hook_trust_required, true);assert.equal(registrations.length, 1);
  assert.deepEqual(codexCalls.map(args => args.slice(0, 3)), [
    ['plugin', 'marketplace', 'add'], ['plugin', 'add', installed.selector],
  ]);
  await assert.rejects(access(join(f.root, 'install-home', 'backups')), { code: 'ENOENT' });

  const { client } = await connect(t, f.home);
  const tools = (await client.listTools()).tools;
  assert.ok(tools.some(tool => tool.name === 'panel_workbench'));
  assert.deepEqual(tools.find(tool => tool.name === 'panel_workbench')._meta.ui.visibility, ['app']);
  assert.ok(!tools.find(tool => tool.name === 'panel_workbench').inputSchema.properties.action.enum.includes('steer'));
  const snapshot = (await call(client, 'panel_snapshot', {})).structuredContent;
  assert.equal(snapshot.usage.enabled, false);assert.equal(snapshot.activation.status, 'unknown');
  assert.equal(snapshot.orders, undefined);
  const update = (await call(client, 'panel_update', { action: 'check_daily' })).structuredContent;
  assert.equal(update.status, 'blocked');assert.equal(update.auto_update, false);
  const html = await panelHtml({ development: true });
  assert.match(html, /Agents 协作台/);assert.match(html, /panel_workbench/);assert.match(html, /wb-events/);
  const resources = (await client.listResources()).resources;
  assert.deepEqual(resources.map(resource => resource.uri), ['ui://codex-to-agents-dev/board/v1']);

  const normal = await connect(t, f.home, { development: false, panelOnly: false });
  assert.ok(!(await normal.client.listTools()).tools.some(tool => tool.name === 'panel_workbench'));
  const spoofed = await call(normal.client, 'work_submit', { goal: 'model cannot assign a chat', source: { chat_id: 'chat-a' } });
  assert.equal(spoofed.isError, true);
  assert.deepEqual(await new OrderBook(f.home).list(), []);
});

test('MCP tool input element cap rejects oversized arguments before saving work', async t => {
  const f = await fixture(t);const { client } = await connect(t, f.home, { development: false, panelOnly: false });
  const input = { goal: 'must not save' };
  for (let index = 0; index <= MCP_LIMITS.maxToolInputElements; index++) input[`extra_${index}`] = index;
  const response = await call(client, 'work_submit', input).catch(error => ({ isError: true, content: [{ type: 'text', text: error.message }] }));
  assert.equal(response.isError, true);assert.match(response.content[0].text, /maximum|maxToolInputElements|elements/);
  assert.deepEqual(await new OrderBook(f.home).list(), []);
});

test('authenticated HTTP transport enforces request body limit and keeps local authorization', async t => {
  const f = await fixture(t);const backend = await startBackend(f.home, { development: true });
  t.after(() => backend.close());
  const headers = await backendAuth(f.home);
  const unauthorized = await fetch(`${backend.url}/board`, { method: 'POST', body: '{}' });
  assert.equal(unauthorized.status, 403);
  const response = await fetch(`${backend.url}/board`, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: 'x'.repeat(MCP_LIMITS.maxRequestBodySize + 1),
  });
  assert.equal(response.status, 413);
  assert.match(await response.text(), /body|size|large|maximum/i);
});
