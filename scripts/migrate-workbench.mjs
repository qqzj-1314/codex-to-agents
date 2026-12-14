import { parseArgs } from 'node:util';
import { copyFile, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { stopBackend, ensureBackend } from '../src/backend-control.mjs';
import { pluginInstall } from '../src/command.mjs';
import { migrateHistory, cutoverConfig, assertSettled } from '../src/migration.mjs';
import { assertDevelopmentHome } from '../src/development.mjs';
import { OrderBook } from '../src/orders.mjs';
import { readDelegation } from '../src/delegation.mjs';

const { values } = parseArgs({ options: { codex: { type: 'string' }, 'legacy-home': { type: 'string' }, home: { type: 'string' } } });
const legacyHome = resolve(values['legacy-home'] ?? join(homedir(), '.codex-to-agents'));
const home = resolve(values.home ?? join(homedir(), '.codex-to-agents-dev'));
assertDevelopmentHome(home, { legacyHome });assertDevelopmentHome(legacyHome, { legacyHome: home });
await assertSettled(legacyHome);await assertSettled(home);
const configPath = join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'config.toml');
const backupDirectory = join(home, 'backups', `migration-${new Date().toISOString().replaceAll(':', '-')}`);
await mkdir(backupDirectory, { recursive: true });
await copyFile(configPath, join(backupDirectory, 'config.toml'));
const old = new OrderBook(legacyHome);const next = new OrderBook(home);
const oldPreference = await readDelegation(legacyHome);
const priorWorkbench = new Map();
for (const name of ['delegation.json', 'settings.json', 'sdd-workspace.json']) {
  try { priorWorkbench.set(name, await readFile(join(home, name))); }
  catch (error) { if (error.code !== 'ENOENT') throw error;priorWorkbench.set(name, null); }
}
// A later automatic message arriving during installation cannot start another legacy task.
await old.atomic(join(legacyHome, 'delegation.json'), { ...oldPreference, enabled: false });
let imported;
try {
  await stopBackend(legacyHome);
  await stopBackend(home, { development: true });
  imported = await migrateHistory({ legacyHome, home, backupDirectory });
  // Keep the actual pre-cutover preference, since the old switch was closed
  // above before draining its backend.
  imported.preference = oldPreference;
  await writeFile(join(backupDirectory, 'legacy-delegation.json'), JSON.stringify(oldPreference, null, 2) + '\n');
  const installed = await pluginInstall({ home, development: true, codex: values.codex, transport: 'stdio' });
  const currentConfig = await readFile(configPath, 'utf8');
  const switched = cutoverConfig(currentConfig);
  // No trust record is copied, fabricated, or carried from the old plugin.
  await writeFile(configPath, switched, { mode: 0o600 });
  await next.atomic(join(home, 'delegation.json'), { ...oldPreference, updated_at: new Date().toISOString() });
  const backend = await ensureBackend(home, { development: true });
  const result = { migrated: true, copied_files: imported.copied, total_orders: imported.orders,
    backup: backupDirectory, legacy_disabled: true, legacy_data_retained: true,
    delegation: oldPreference, document_workspace: imported.sdd.directory,
    backend_online: backend.online, hook_trust_required: true, restart_codex_required: true,
    plugin: installed.selector };
  await writeFile(join(backupDirectory, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  // Copied terminal history is harmless and remains inspectable. Restore the
  // previous registrations/preferences, then leave the new backend stopped.
  await stopBackend(home, { development: true }).catch(() => {});
  await copyFile(join(backupDirectory, 'config.toml'), configPath);
  await old.atomic(join(legacyHome, 'delegation.json'), oldPreference);
  for (const [name, bytes] of priorWorkbench) {
    if (bytes) await writeFile(join(home, name), bytes, { mode: 0o600 });
    else await unlink(join(home, name)).catch(restoreError => { if (restoreError.code !== 'ENOENT') throw restoreError; });
  }
  await ensureBackend(legacyHome).catch(() => {});
  throw new Error(`迁移未完成，已恢复旧注册及开关。备份：${backupDirectory}。${error.message}`, { cause: error });
}
