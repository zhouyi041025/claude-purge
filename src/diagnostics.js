// Read-only diagnostics through Claude Code's public CLI and local installed files.
import fs from 'node:fs';
import path from 'node:path';
import { pluginRoot } from './paths.js';
import { checkClaudeVersion, installedPluginInfo } from './installer.js';
import { readJson } from './util.js';

export function probeClaude(env = process.env) {
  const notes = [];
  const version = checkClaudeVersion(env);
  const info = installedPluginInfo(env);
  const hooksFile = path.join(pluginRoot(), 'hooks', 'hooks.json');
  const hooks = readJson(hooksFile, {});
  const events = Object.keys(hooks.hooks || {});
  const mcp = readJson(path.join(pluginRoot(), '.mcp.json'), {});
  const mcpServers = Object.keys(mcp.mcpServers || {});
  if (!version) notes.push('当前 PATH 中没有可执行的 claude，或 claude --version 执行失败');
  if (!info.plugin) notes.push('当前 Claude 配置未安装 purge-operator 插件');
  if (info.plugin && info.plugin.version && info.plugin.version !== readJson(path.join(pluginRoot(), '.claude-plugin', 'plugin.json'), {}).version) notes.push('已安装插件版本与当前工作区版本不同，可运行 claude-purge install 重新安装');
  return {
    ok: !!version && !!info.plugin,
    userAgent: version ? `Claude Code ${version}` : null,
    version,
    claudeHome: info.raw?.claudeHome || null,
    plugin: info.plugin,
    pluginList: info.listOutput,
    hooks,
    hookEvents: events,
    mcp: mcpServers.map(name => ({ name, tools: {} })),
    notes,
  };
}

// Backwards-compatible alias for callers that still import the old name.
export const probeCodex = probeClaude;
export { fs };
