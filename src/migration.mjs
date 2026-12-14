import { copyFile, lstat, mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { constants } from 'node:fs';
import { OrderBook, TERMINAL } from './orders.mjs';
import { readDelegation } from './delegation.mjs';
import { assertDevelopmentHome } from './development.mjs';

const orderFile = /^[0-9a-f-]{36}\.json$/;
async function optional(path) {
  try { return await readFile(path); }
  catch (error) { if (error.code === 'ENOENT') return null;throw error; }
}
async function files(path) {
  try { return (await readdir(path)).filter(name => orderFile.test(name)); }
  catch (error) { if (error.code === 'ENOENT') return [];throw error; }
}

export async function assertSettled(root) {
  for (const name of await files(join(root, 'requests'))) {
    const state = await optional(join(root, 'states', name));
    if (!state || !TERMINAL.has(JSON.parse(state).status)) throw new Error(`存在未结束的工作单：${name}`);
  }
  for (const name of await files(join(root, 'qoder-receipts'))) {
    if (!TERMINAL.has(JSON.parse(await readFile(join(root, 'qoder-receipts', name))).status)) {
      throw new Error(`存在未结束的 Qoder 回执：${name}`);
    }
  }
}

// Run with both backends stopped. Copy only settled work; an unfinished order
// must never be replayed by a second consumer. Native session IDs, original
// intent fingerprints and receipts remain byte-for-byte intact for follow-ups.
export async function migrateHistory({ legacyHome, home, backupDirectory }) {
  legacyHome = resolve(legacyHome);
  home = assertDevelopmentHome(home, { legacyHome });
  const source = process.platform === 'win32' ? legacyHome.toLowerCase() : legacyHome;
  const target = process.platform === 'win32' ? home.toLowerCase() : home;
  if (source.startsWith(target + sep)) throw new Error('迁移目录不能相互包含。');
  for (const root of [legacyHome, home]) {
    for (const name of ['backend.lock', 'consumer-qoder.lock', 'consumer-hermes.lock', 'consumer-dsh.lock']) {
      const lock = await optional(join(root, name));
      if (!lock) continue;
      const owner = JSON.parse(lock);
      if (!Number.isInteger(owner.pid) || owner.pid <= 0) throw new Error(`无法确认运行锁：${name}`);
      try { process.kill(owner.pid, 0); }
      catch (error) { if (error.code === 'ESRCH') continue;throw error; }
      throw new Error(`迁移前请停止后台和执行端：${root}`);
    }
    await assertSettled(root);
  }
  const settingsBytes = await optional(join(legacyHome, 'settings.json'));
  const settings = settingsBytes ? JSON.parse(settingsBytes) : {};
  const preference = await readDelegation(legacyHome);
  const workspaceBytes = await optional(join(legacyHome, 'sdd-workspace.json'));
  const workspace = workspaceBytes ? JSON.parse(workspaceBytes) : {};
  // Reuse the existing document root, retaining task paths and workspace IDs.
  const sdd = { ...workspace, directory: workspace.directory ?? join(legacyHome, 'sdd') };
  const copies = [];
  for (const directory of ['requests', 'states', 'qoder-receipts']) {
    for (const name of await files(join(legacyHome, directory))) {
      const from = join(legacyHome, directory, name);const to = join(home, directory, name);
      if (!(await lstat(from)).isFile()) throw new Error(`迁移只接受普通文件：${from}`);
      const bytes = await readFile(from);const existing = await optional(to);
      if (existing && !bytes.equals(existing)) throw new Error(`迁移冲突，原文件未覆盖：${to}`);
      if (!existing) copies.push({ from, to, directory, name });
    }
  }
  // Validate every conflict before the first copy. Backups preserve the new
  // workbench's previous preferences so a local rollback remains possible.
  await mkdir(backupDirectory, { recursive: true });
  for (const [label, root] of [['legacy', legacyHome], ['workbench', home]]) {
    for (const name of ['delegation.json', 'settings.json', 'sdd-workspace.json']) {
      const bytes = await optional(join(root, name));
      if (bytes) await writeFile(join(backupDirectory, `${label}-${name}`), bytes, { flag: 'wx', mode: 0o600 });
    }
  }
  // State and receipts precede requests, even though consumers are stopped.
  copies.sort((a, b) => (a.directory === 'requests') - (b.directory === 'requests'));
  for (const item of copies) {
    await mkdir(join(home, item.directory), { recursive: true });
    await copyFile(item.from, item.to, constants.COPYFILE_EXCL);
  }
  const book = new OrderBook(home);await book.open();
  await book.atomic(join(home, 'settings.json'), settings);
  await book.atomic(join(home, 'sdd-workspace.json'), sdd);
  await book.atomic(join(home, 'delegation.json'), { ...preference, enabled: false });
  // Derived receipt indexes are rebuilt from the combined receipt files.
  await unlink(join(home, 'qoder-receipts', '.receipt-index.json')).catch(error => { if (error.code !== 'ENOENT') throw error; });
  return { copied: copies.length, orders: (await files(join(home, 'requests'))).length,
    preference, sdd, backup: backupDirectory };
}

// Only these four registrations change; all unrelated configuration and hook
// trust entries survive. The caller writes a config backup before applying it.
export function cutoverConfig(text) {
  const desired = new Map([
    ['mcp_servers.codex-to-agents', false], ['mcp_servers.codex-to-agents-dev', true],
    ['plugins.agents-board@codex-to-agents-local', false],
    ['plugins.agents-workbench-dev@codex-to-agents-dev-local', true],
  ]);
  const found = new Set();
  const result = text.replace(/^(\[[^\r\n]+\])([\s\S]*?)(?=^\[|(?![\s\S]))/gm, (all, header, body) => {
    const key = header.slice(1, -1).replaceAll('"', '').replaceAll("'", '');
    if (!desired.has(key)) return all;
    found.add(key);const line = `enabled = ${desired.get(key)}`;
    const matches = body.match(/^enabled\s*=.*$/gm) ?? [];
    if (matches.length > 1) throw new Error(`重复的 enabled 设置：${key}`);
    return header + (matches.length ? body.replace(/^enabled\s*=.*$/m, line) : `\n${line}${body}`);
  });
  if (!isDeepStrictEqual([...found].sort(), [...desired.keys()].sort())) throw new Error('新旧 MCP/插件注册不完整，尚未切换。');
  return result;
}
