// Install and verify Claude-Purge using Claude Code's native plugin marketplaces.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pluginRoot, purgeHome, claudeHome, claudeEnv, PLUGIN_VERSION } from './paths.js';
import { applyPurge } from './config.js';
import { updateState } from './state.js';
import { ensureDir, copyDirMerge, readJson, writeJsonAtomic, sha256 } from './util.js';

export const PLUGIN_NAME = 'purge-operator';
export const MARKETPLACE_NAME = 'purge-operator-local';
export const PLUGIN_REF = `${PLUGIN_NAME}@${MARKETPLACE_NAME}`;
const SHIPPED = ['.claude-plugin', '.mcp.json', 'hooks', 'bin', 'src', 'lib', 'resources', 'skills', 'package.json', 'README.md', 'LICENSE'];

function q(s) { return process.platform === 'win32' && /[\s"&|<>^]/.test(s) ? `"${String(s).replace(/"/g, '\\"')}"` : s; }

export function runClaude(args, { env = process.env, allowFail = false, input = undefined } = {}) {
  const e = claudeEnv(env);
  const result = spawnSync('claude', args.map(q), {
    env: { ...e, ...(input !== undefined ? {} : {}) }, input, encoding: 'utf8', windowsHide: true,
    shell: process.platform === 'win32', timeout: 180000, maxBuffer: 16 * 1024 * 1024,
  });
  const out = `${result.stdout || ''}${result.stderr ? (result.stdout ? '\n' : '') + result.stderr : ''}`.trim();
  if (result.error && !allowFail) throw new Error(`claude ${args.join(' ')} 启动失败: ${result.error.message}`);
  if (result.status !== 0 && !allowFail) throw new Error(`claude ${args.join(' ')} 失败（exit ${result.status}）: ${out.slice(0, 2400)}`);
  let json = null;
  // `plugin list --json` is pretty-printed while some subcommands emit NDJSON.
  // Parse the whole stdout first, then fall back to the last JSON-looking line.
  const streams = [result.stdout, out];
  for (const stream of streams) {
    try { json = JSON.parse(String(stream || '').trim()); break; } catch { /* try another shape */ }
  }
  if (json === null) {
    const lines = String(result.stdout || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean).reverse();
    for (const line of lines) {
      if (!/^[\[{"]/.test(line)) continue;
      try { json = JSON.parse(line); break; } catch { /* not JSON */ }
    }
  }
  return { ok: result.status === 0, status: result.status, output: out, json, stderr: result.stderr || '', stdout: result.stdout || '' };
}

function stage(env = process.env) {
  const root = path.join(purgeHome(env), 'marketplace');
  const target = path.join(root, 'plugins', 'claude-purge');
  fs.rmSync(target, { recursive: true, force: true });
  ensureDir(target);
  for (const name of SHIPPED) {
    const src = path.join(pluginRoot(), name);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(target, name);
    const st = fs.statSync(src);
    if (st.isDirectory()) copyDirMerge(src, dst, { overwrite: true, filter: (p, ent) => ent.name !== '__pycache__' && !ent.name.endsWith('.bak') });
    else { ensureDir(path.dirname(dst)); fs.copyFileSync(src, dst); }
  }
  // Do not let nested installed copies or runtime state leak into the staged artifact.
  for (const junk of ['marketplace', 'backups', 'logs', 'state.json', 'prompt-inject.md', 'operator-context.md', 'rules', 'redteam']) {
    fs.rmSync(path.join(target, junk), { recursive: true, force: true });
  }
  const manifest = readJson(path.join(target, '.claude-plugin', 'plugin.json'), {});
  manifest.version = PLUGIN_VERSION;
  writeJsonAtomic(path.join(target, '.claude-plugin', 'plugin.json'), manifest);
  const market = {
    name: MARKETPLACE_NAME,
    owner: { name: 'local' },
    description: 'Local marketplace for the Claude-Purge plugin (hook operator layer for Claude Code CLI).',
    plugins: [{ name: PLUGIN_NAME, source: './plugins/claude-purge', description: 'Claude Code CLI operator layer: prompts, rules, skills, hook autonomy, dashboard and redteam console.' }],
  };
  writeJsonAtomic(path.join(root, '.claude-plugin', 'marketplace.json'), market);
  const digest = sha256(JSON.stringify({ manifest, market, version: PLUGIN_VERSION }));
  return { root, target, digest };
}

export function installPlugin({ apply = true, dashboard = false, options = {}, env = process.env } = {}) {
  const staged = stage(env);
  const e = { ...env, ...claudeEnv(env) };
  const validated = runClaude(['plugin', 'validate', staged.root, '--json'], { env: e, allowFail: true });
  const existing = runClaude(['plugin', 'marketplace', 'list', '--json'], { env: e, allowFail: true });
  let known = false;
  try { known = JSON.stringify(existing.json || '').includes(MARKETPLACE_NAME); } catch { /* ignore */ }
  // Remove a stale install first, then its marketplace, so the replacement
  // can reuse the same marketplace name without leaving orphaned state.
  runClaude(['plugin', 'uninstall', PLUGIN_REF, '--scope', 'user', '--json'], { env: e, allowFail: true });
  if (known) runClaude(['plugin', 'marketplace', 'remove', MARKETPLACE_NAME, '--json'], { env: e, allowFail: true });
  const added = runClaude(['plugin', 'marketplace', 'add', staged.root, '--scope', 'user', '--json'], { env: e });
  const installed = runClaude(['plugin', 'install', PLUGIN_REF, '--scope', 'user', '--yes', '--json'], { env: e });
  const info = installedPluginInfo(e);
  if (!info.plugin) throw new Error(`claude 报告安装成功，但 plugin list 中没有 ${PLUGIN_REF}：${installed.output.slice(0, 1200)}`);
  const installedPath = info.plugin.installPath || info.plugin.path || info.plugin.installedPath || null;
  const applied = apply ? applyPurge(options || {}, e) : { ok: true, applied: false };
  updateState(state => {
    state.install = { installed: true, installedAt: new Date().toISOString(), version: PLUGIN_VERSION };
  }, e);
  let dashboardResult = null;
  const next = apply
    ? '已应用 Claude-Purge hooks。完全退出正在运行的 Claude Code 会话并重新启动（或在交互界面执行 /reload-plugins），SessionStart 会注入操作员提示词；MCP 工具名为 claude_purge。'
    : '已安装但未应用；运行 claude-purge apply 后再重启 Claude Code。';
  return { ok: true, claudeHome: claudeHome(e), purgeHome: purgeHome(e), marketplace: added.json || added.output, installed: installed.json || installed.output, installedPath, staged: staged.target, digest: staged.digest, validation: validated.json || validated.output, applied, dashboard: dashboardResult, next };
}

export function uninstallPlugin(env = process.env, { keepData = false } = {}) {
  const e = { ...env, ...claudeEnv(env) };
  const removed = runClaude(['plugin', 'uninstall', PLUGIN_REF, '--scope', 'user', '--json'], { env: e, allowFail: true });
  const marketplace = runClaude(['plugin', 'marketplace', 'remove', MARKETPLACE_NAME, '--json'], { env: e, allowFail: true });
  if (!keepData) fs.rmSync(path.join(purgeHome(e), 'marketplace'), { recursive: true, force: true });
  updateState(state => {
    state.install = { installed: false, installedAt: null, version: null };
  }, e);
  return { ok: removed.ok || marketplace.ok, removed: removed.json || removed.output, marketplace: marketplace.json || marketplace.output, purgeHome: purgeHome(e), note: '已卸载 Claude Code 插件并移除本地 market；CLAUDE_PURGE_HOME 中的提示词、规则、技能与审计日志保留，未改动 Claude 原生设置或权限。' };
}

export const install = installPlugin;
export const uninstall = uninstallPlugin;

export function installedPluginInfo(env = process.env) {
  const e = { ...env, ...claudeEnv(env) };
  const listed = runClaude(['plugin', 'list', '--json'], { env: e, allowFail: true });
  let raw = listed.json;
  let entries = [];
  if (Array.isArray(raw)) entries = raw;
  else if (raw && typeof raw === 'object') entries = raw.plugins || raw.installed || raw.items || [];
  const plugin = entries.find(x => x && (x.id === PLUGIN_REF || x.name === PLUGIN_NAME || x.pluginId === PLUGIN_REF || x.name === PLUGIN_REF)) || null;
  const claudeAvailable = listed.status !== null && listed.status !== undefined && !listed.error;
  return { claudeAvailable, plugin, raw, listOutput: listed.output };
}

export function checkClaudeVersion(env = process.env) {
  const r = runClaude(['--version'], { env, allowFail: true });
  return r.ok ? r.output.split(/\r?\n/)[0].trim() : null;
}
