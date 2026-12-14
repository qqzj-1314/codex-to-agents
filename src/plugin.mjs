import { mkdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OrderBook } from './orders.mjs';
import { namedNode } from './processes.mjs';
import { connectionConfig } from './backend-control.mjs';
import { resolveTransport } from './transport.mjs';
import { installationIdentity, assertDevelopmentHome } from './development.mjs';

const entry = fileURLToPath(new URL('./command.mjs', import.meta.url));
function hookCommandLine(args) {
  // Codex invokes the Windows hook with PowerShell. A quoted executable
  // needs the call operator, and literal apostrophes are doubled.
  if (process.platform === 'win32') return '& ' + args.map(value => "'" + value.replaceAll("'", "''") + "'").join(' ');
  return args.map(value => "'" + value.replaceAll("'", "'\"'\"'") + "'").join(' ');
}

// A local plugin deliberately points to the installed checkout and Node
// executable. This avoids copying node_modules into Codex's plugin cache.
export async function preparePlugin(home, { transport, root, node = process.execPath, development = false, legacyHome } = {}) {
  home = development ? assertDevelopmentHome(home, { legacyHome }) : resolve(home);
  const identity = installationIdentity(development);
  root = resolve(root ?? fileURLToPath(new URL(development ? '../.local/dev-plugin-marketplace/' : '../.local/plugin-marketplace/', import.meta.url)));
  const plugin = join(root, 'plugins', identity.plugin);
  const book = new OrderBook(home);
  const selected = await resolveTransport(home, transport);
  const [connection, hookNode] = await Promise.all([
    connectionConfig(home, selected, '/board', { node, development }),
    namedNode(home, development ? 'agents-dev-hook' : 'agents-hook', { node }),
  ]);
  const directories = [mkdir(join(root, '.agents', 'plugins'), { recursive: true }), mkdir(join(plugin, '.codex-plugin'), { recursive: true })];
  directories.push(mkdir(join(plugin, 'hooks'), { recursive: true }));
  await Promise.all(directories);
  const manifest = {
    name: identity.plugin, version: '0.1.0',
    description: development ? 'Agents 协作台开发版：自动派工、手动提交、来源聊天任务、模型与有界事件时间线。' : 'Codex 左侧 Agents 看板：手动切换自动派工，选择 Hermes、DSH 或 Qoder 及其可用模型。',
    author: { name: 'sneezeforever' }, mcpServers: './.mcp.json',
    interface: {
      displayName: identity.displayName,
      shortDescription: '开关自动派工，选择执行端与可用模型。',
      longDescription: development
        ? 'Agents 协作台开发版使用独立插件、MCP 和 .codex-to-agents-dev 数据目录。支持自动派工、手动提交和任务跟进；首次自动派工需审核并信任插件 Hook。迁移后停用原版入口，保留原任务数据；自动更新禁用，遥测默认关闭。'
        : 'Codex 内嵌 Agents 看板。自动派工默认关闭，由用户在看板中开启并选择执行端（Hermes、DSH 或 Qoder）、模型；Codex 负责拆解、跟进和验收。首次使用自动派工需要在 Codex 审核并信任插件 Hook。',
      developerName: 'sneezeforever', category: 'Developer Tools', capabilities: ['Read', 'Write'], brandColor: development ? '#805AD5' : '#46734D',
    },
  };
  manifest.hooks = './hooks/hooks.json';
  await book.atomic(join(plugin, '.codex-plugin', 'plugin.json'), manifest);
  await book.atomic(join(plugin, '.mcp.json'), { mcpServers: { [identity.boardMcp]: {
    ...connection, startup_timeout_sec: 20,
  } } });
  {
    const hookCommand = hookCommandLine([hookNode, entry, 'delegation-hook', '--home', home, ...(development ? ['--development'] : [])]);
    await book.atomic(join(plugin, 'hooks', 'hooks.json'), { description: 'Each user message reads the user-owned automatic delegation switch. Never dispatches work or changes permissions itself.',
      hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: hookCommand, timeout: 5 }] }] },
    });
  }
  await book.atomic(join(root, '.agents', 'plugins', 'marketplace.json'), {
    name: identity.marketplaceName, interface: { displayName: development ? 'Agents Workbench Development' : 'Codex to Agents' }, plugins: [{
      name: identity.plugin, source: { source: 'local', path: `./plugins/${identity.plugin}` },
      policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' }, category: 'Developer Tools',
    }],
  });
  return {
    root, plugin, selector: identity.selector, transport: selected, identity: development ? 'development' : 'production',
    dispatch_mcp: identity.dispatchMcp, board_mcp: identity.boardMcp, panel_uri: identity.panelUri,
    ...(development ? { automatic_delegation: 'user_switch', hooks_installed: true, auto_update: false, telemetry_default: false } : {}),
  };
}
