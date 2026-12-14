import { homedir } from 'node:os';
import { realpathSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';

export const DEVELOPMENT_HOME = join(homedir(), '.codex-to-agents-dev');
export const LEGACY_HOME = join(homedir(), '.codex-to-agents');

const identities = {
  production: {
    plugin: 'agents-board', marketplace: 'codex-to-agents-local', marketplaceName: 'codex-to-agents-local',
    dispatchMcp: 'codex-to-agents', boardMcp: 'agents_board', serverName: 'codex-to-agents',
    resource: 'agents-board', panelUri: 'ui://codex-to-agents/board/v3', appName: 'codex-to-agents-board',
    displayName: 'Agents 看板', selector: 'agents-board@codex-to-agents-local',
  },
  development: {
    plugin: 'agents-workbench-dev', marketplace: 'codex-to-agents-dev-local', marketplaceName: 'codex-to-agents-dev-local',
    dispatchMcp: 'codex-to-agents-dev', boardMcp: 'agents_workbench_dev', serverName: 'agents-workbench-dev',
    resource: 'agents-workbench-dev', panelUri: 'ui://codex-to-agents-dev/board/v1', appName: 'agents-workbench-dev',
    displayName: 'Agents 协作台（开发版）', selector: 'agents-workbench-dev@codex-to-agents-dev-local',
  },
};

export function installationIdentity(development = false) {
  return identities[development ? 'development' : 'production'];
}

function canonicalWithMissing(path) {
  const missing = [];
  let current = resolve(path);
  for (;;) {
    try {
      const existing = (realpathSync.native ?? realpathSync)(current);
      return resolve(existing, ...missing);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const parent = dirname(current);
    if (parent === current) return resolve(path);
    missing.unshift(basename(current));current = parent;
  }
}

export function assertDevelopmentHome(home, { legacyHome = LEGACY_HOME } = {}) {
  const selected = resolve(home);
  const normalize = value => {
    const canonical = canonicalWithMissing(value);
    return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
  };
  const selectedCanonical = normalize(selected);const legacyCanonical = normalize(legacyHome);
  if (selectedCanonical === legacyCanonical || selectedCanonical.startsWith(legacyCanonical + sep)) {
    throw new Error('开发版禁止使用旧数据目录、其子目录或指向旧目录的链接；请使用 .codex-to-agents-dev 或独立的隔离测试目录。');
  }
  return selected;
}

export const processNames = development => development ? {
  backend: 'agents-dev-backend', board: 'agents-dev-board', mcp: 'agents-dev-mcp', hook: 'agents-dev-hook',
  worker: 'agents-dev-worker', monitor: 'agents-dev-monitor', cli: 'agents-dev-cli',
} : {
  backend: 'agents-backend', board: 'agents-board', mcp: 'agents-mcp', hook: 'agents-hook',
  worker: 'agents-hermes', monitor: 'agents-monitor', cli: 'agents-cli',
};
