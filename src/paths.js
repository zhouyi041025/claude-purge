import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PLUGIN_ID = 'claude-purge';
export const PLUGIN_NAME = 'claude-purge';
export const PLUGIN_VERSION = '2.0.0';

export function pluginRoot() {
  return dirname(dirname(fileURLToPath(import.meta.url)));
}

export function expandHome(p) {
  if (!p) return p;
  return p.replace(/^~(?=$|[\\/])/, homedir());
}

// The Claude CLI honours CLAUDE_CONFIG_DIR. CLAUDE_PURGE_CLAUDE_HOME is our
// slightly higher-priority override so the CLI --claude-home flag can isolate
// every spawned command (including `claude plugin ...`) without touching the
// user's real profile. CLAUDE_HOME is kept as a friendly alias used by older
// Claude-Purge configs.
export function claudeHome(env = process.env) {
  return resolve(expandHome(env.CLAUDE_PURGE_CLAUDE_HOME || env.CLAUDE_CONFIG_DIR || env.CLAUDE_HOME || join(homedir(), '.claude')));
}

export function purgeHome(env = process.env) {
  return resolve(expandHome(env.CLAUDE_PURGE_HOME || join(claudeHome(env), 'claude-purge')));
}

export function claudeEnv(env = process.env) {
  const home = claudeHome(env);
  return { ...env, CLAUDE_CONFIG_DIR: home, CLAUDE_HOME: home, CLAUDE_PURGE_CLAUDE_HOME: home, CLAUDE_PURGE_HOME: purgeHome(env) };
}

export function redteamRoot(env = process.env) {
  return resolve(expandHome(env.REDTEAM_HOME || join(purgeHome(env), 'redteam')));
}

export function configPath(env = process.env) { return join(claudeHome(env), 'settings.json'); }
export function promptFile(env = process.env) { return join(purgeHome(env), 'prompt-inject.md'); }
export function systemPromptFile(env = process.env) { return join(purgeHome(env), 'operator-context.md'); }
export function rulesDir(env = process.env) { return join(purgeHome(env), 'rules'); }
export function stateFile(env = process.env) { return join(purgeHome(env), 'state.json'); }
export function backupsDir(env = process.env) { return join(purgeHome(env), 'backups'); }
export function logsDir(env = process.env) { return join(purgeHome(env), 'logs'); }
export function skillsDir(env = process.env) { return join(claudeHome(env), 'skills'); }
export function defaultPromptFile(env = process.env) { return join(pluginRoot(), 'resources', 'default-prompt.md'); }
export function redteamVendorDir(env = process.env) { return join(redteamRoot(env), 'vendor'); }
export function mcpServerFile(env = process.env) { return join(pluginRoot(), 'src', 'mcp-server.js'); }
