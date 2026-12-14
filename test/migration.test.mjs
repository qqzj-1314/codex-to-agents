import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile, access } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { tempDirectory } from './temp.mjs';
import { OrderBook } from '../src/orders.mjs';
import { migrateHistory, cutoverConfig } from '../src/migration.mjs';
import { delegationContext, runDelegationHook, saveDelegation } from '../src/delegation.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcp } from '../src/mcp.mjs';

async function fixture(t) {
  const root = await tempDirectory('cta-migration-');t.after(() => rm(root, { recursive: true, force: true }));
  const legacyHome = join(root, 'old');const home = join(root, 'new');
  const old = new OrderBook(legacyHome);const next = new OrderBook(home);await old.open();await next.open();
  const order = await old.submit('work_submit', { executor: 'qoder', goal: 'synthetic completed work' });
  await old.transition(order.order_id, 'completed', { conversation_id: 'native-session' });
  await mkdir(join(legacyHome, 'qoder-receipts'));
  await old.atomic(join(legacyHome, 'qoder-receipts', `${order.order_id}.json`), {
    status: 'completed', native_session_id: 'native-session', route: { model: 'pinned' }, permission: 'accept_edits',
  });
  await old.atomic(join(legacyHome, 'settings.json'), { qoder: { defaultDirectory: root } });
  await old.atomic(join(legacyHome, 'delegation.json'), { enabled: true, executor: 'qoder', qoder_permission: 'accept_edits' });
  return { root, legacyHome, home, old, next, order, backupDirectory: join(root, 'backup') };
}

test('migration preserves settled work, native receipts and existing new work without replay, and keeps SDD paths', async t => {
  const f = await fixture(t);
  const fresh = await f.next.submit('work_submit', { goal: 'already in new board' });
  await f.next.transition(fresh.order_id, 'failed');
  const result = await migrateHistory(f);
  assert.equal(result.orders, 2);assert.equal(result.copied, 3);
  assert.equal((await f.next.inspect(f.order.order_id)).status, 'completed');
  for (const directory of ['requests', 'states', 'qoder-receipts']) {
    const file = join(directory, `${f.order.order_id}.json`);
    assert.equal(await readFile(join(f.home, file), 'utf8'), await readFile(join(f.legacyHome, file), 'utf8'));
  }
  assert.equal(JSON.parse(await readFile(join(f.home, 'delegation.json'))).enabled, false, 'activate only after installation and cutover');
  assert.equal(result.preference.enabled, true);assert.equal(result.preference.qoder_permission, 'accept_edits');
  assert.equal(result.sdd.directory, join(f.legacyHome, 'sdd'));
  const again = await migrateHistory({ ...f, backupDirectory: join(f.root, 'second-backup') });
  assert.equal(again.copied, 0);assert.equal(again.orders, 2);
});

test('unfinished work, live backends and conflicting IDs block before data or preferences change', async t => {
  const f = await fixture(t);
  await f.old.transition(f.order.order_id, 'executing');
  await assert.rejects(migrateHistory(f), /未结束/);
  await f.old.transition(f.order.order_id, 'completed');
  await f.old.atomic(join(f.legacyHome, 'backend.lock'), { pid: process.pid });
  await assert.rejects(migrateHistory(f), /停止后台/);await rm(join(f.legacyHome, 'backend.lock'));
  await f.next.atomic(join(f.home, 'requests', `${f.order.order_id}.json`), { changed: true });
  await f.next.atomic(join(f.home, 'states', `${f.order.order_id}.json`), { status: 'completed' });
  await assert.rejects(migrateHistory(f), /迁移冲突/);
  await assert.rejects(access(f.backupDirectory), { code: 'ENOENT' });
  await assert.rejects(access(join(f.home, 'settings.json')), { code: 'ENOENT' });
});

test('cutover disables only legacy registrations, keeps trust and unrelated config, and is idempotent', () => {
  const text = 'model = "unchanged"\r\n[mcp_servers.codex-to-agents]\r\ncommand = "old"\r\n'
    + '[mcp_servers."codex-to-agents-dev"]\r\ncommand = "new"\r\n'
    + '[plugins."agents-board@codex-to-agents-local"]\r\nenabled = true\r\n'
    + '[plugins."agents-workbench-dev@codex-to-agents-dev-local"]\r\nenabled = true\r\n'
    + '[hooks.state."legacy:hook"]\r\ntrusted_hash = "unchanged"\r\n';
  const changed = cutoverConfig(text);
  assert.match(changed, /\[mcp_servers.codex-to-agents\]\nenabled = false/);
  assert.match(changed, /\[mcp_servers."codex-to-agents-dev"\]\nenabled = true/);
  assert.match(changed, /\[plugins."agents-board@codex-to-agents-local"\]\r\nenabled = false/);
  assert.ok(changed.endsWith('[hooks.state."legacy:hook"]\r\ntrusted_hash = "unchanged"\r\n'));
  assert.equal(cutoverConfig(changed), changed);
  assert.throws(() => cutoverConfig('[mcp_servers.codex-to-agents]\n'), /注册不完整/);
});

test('development hooks use only development tools and settings, honor OFF, and never submit work', async t => {
  const f = await fixture(t);
  await saveDelegation(f.home, { enabled: true, executor: 'qoder' });
  let context = await delegationContext(f.home, { development: true });
  assert.match(context, /mcp__codex_to_agents_dev/);assert.match(context, /codex-to-agents-dev 的 runtime_info/);
  assert.ok(context.includes(JSON.stringify(join(f.home, 'delegation.json'))));assert.match(context, /只提交一份/);
  assert.ok(!context.includes('通过 codex-to-agents 的'));
  await saveDelegation(f.home, { enabled: false, executor: 'qoder' });
  let output = '';
  await runDelegationHook(f.home, Readable.from(['{"prompt":"synthetic"}']), new Writable({ write(chunk, _, done) { output += chunk;done(); } }), { development: true });
  context = JSON.parse(output).hookSpecificOutput.additionalContext;
  assert.match(context, /codex-to-agents-dev 自动派工开关当前为关闭/);
  assert.match(context, /不要主动通过 codex-to-agents-dev 派发/);
  assert.equal((await f.next.list()).length, 0);
});

test('development panel persists ON and OFF without submitting work or exposing settings to the model', async t => {
  const f = await fixture(t);const server = await createMcp(f.home, { development: true, panelOnly: true });
  const client = new Client({ name: 'migration-test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();await server.connect(a);await client.connect(b);
  t.after(async () => { await client.close();await server.close(); });
  for (const enabled of [true, false]) {
    const result = await client.callTool({ name: 'panel_settings', arguments: { enabled, executor: 'qoder' } });
    assert.equal(result.isError, undefined);assert.equal(result.structuredContent.enabled, enabled);
    assert.equal(JSON.parse(await readFile(join(f.home, 'delegation.json'))).enabled, enabled);
  }
  assert.equal((await f.next.list()).length, 0);
});
