#!/usr/bin/env node
// Claude-Purge operator CLI. Zero dependencies; all mutations go through the same core as the MCP tools.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { dispatch, getStatus, CORE_TOOLS } from '../src/operations.js';
import { install, uninstall, installedPluginInfo, PLUGIN_REF } from '../src/installer.js';
import { probeClaude } from '../src/diagnostics.js';
import { loadState, saveState } from '../src/state.js';
import { claudeHome, purgeHome, claudeEnv, PLUGIN_VERSION, pluginRoot } from '../src/paths.js';
import { openDashboard, stopDashboard } from '../src/dashboard.js';

const VALUE_FLAGS = new Set(['claude-home', 'purge-home', 'redteam-home', 'workspace-docs', 'continue-max', 'continue-text', 'retry-max', 'model', 'rule', 'files', 'file', 'description', 'activate', 'id', 'content', 'name', 'new-name', 'input', 'archive', 'limit', 'event', 'session-id', 'policy', 'docs', 'port', 'host', 'page', 'args-json', 'role', 'engagement']);
const env = { ...process.env };

function parse(argv) {
  const command = argv[0] && !argv[0].startsWith('-') ? argv[0] : 'help';
  const positionals = []; const flags = {}; let i = argv[0] === command ? 1 : 0;
  while (i < argv.length) {
    const token = argv[i++];
    if (!token.startsWith('--')) { positionals.push(token); continue; }
    const eq = token.indexOf('=');
    let key = eq >= 0 ? token.slice(2, eq) : token.slice(2); let value = eq >= 0 ? token.slice(eq + 1) : undefined;
    if (value === undefined && VALUE_FLAGS.has(key) && argv[i] !== undefined && !argv[i].startsWith('--')) {
      // Boolean-looking flags stay booleans; other value flags consume the next token.
      if (['activate', 'archive'].includes(key) && !['true', 'false'].includes(argv[i])) value = true;
      else value = argv[i++];
    }
    if (value === undefined) value = true;
    if (value === 'true') value = true; else if (value === 'false') value = false;
    flags[key] = value;
  }
  return { command, positionals, flags };
}

function configure(p) {
  if (p.flags['claude-home']) { const home = path.resolve(String(p.flags['claude-home'])); env.CLAUDE_PURGE_CLAUDE_HOME = home; env.CLAUDE_CONFIG_DIR = home; env.CLAUDE_HOME = home; }
  if (p.flags['purge-home']) env.CLAUDE_PURGE_HOME = path.resolve(String(p.flags['purge-home']));
  if (p.flags['redteam-home']) env.REDTEAM_HOME = path.resolve(String(p.flags['redteam-home']));
  Object.assign(process.env, claudeEnv(env));
}

function jsonOut(value) { process.stdout.write(JSON.stringify(value, null, 2) + '\n'); }
function numberFlag(v, fallback) { const n = Number(v); return Number.isFinite(n) ? n : fallback; }
function splitDocs(v) { if (v == null) return undefined; if (Array.isArray(v)) return v; const s = String(v).trim(); if (!s) return []; if (s.startsWith('[')) return JSON.parse(s); return s.split(',').map(x => x.trim()).filter(Boolean); }

const HELP = `Claude-Purge ${PLUGIN_VERSION} — native Claude 操作员控制台

用法: claude-purge <命令> [选项]
  全局隔离: --claude-home <目录>  --purge-home <目录>  --redteam-home <目录>  --json
  install [--no-apply] [--workspace-docs always|fallback|strict] [--auto-continue] [--no-audit] [--no-auto-approve]
  uninstall --yes [--keep-config]
  apply [--workspace-docs ...] [--auto-continue] [--no-audit] [--no-auto-approve]
  revert | status | doctor
  prompt show|set|reset|preview [--file <md>] [--content <text>] [--append]
  rules list|show|save|activate|delete
  bind --model <slug|*> --rule <规则ID|prompt|default|__empty__>
  workspace --policy always|fallback|strict [--docs "a.md,b.md"]
  autonomy [--audit true|false] [--allow-permission-requests true|false] [--auto-continue true|false]
  skills list|show|save|delete|copy|import
  audit [--stats] [--limit 100] [--event <名>] [--session-id <id>]
  redteam overview|knowledge|call <工具> [--args-json '<json>']|migrate --confirm
  open [--page overview|prompt|rules|skills|autonomy|audit|redteam] [--port 3848] [--no-open]
  dashboard [--background|--stop] [--port 3848] [--no-open] | mcp | version | help

open / dashboard --background 会启动（或复用）仅监听回环地址的可视化设置控制台，并在默认浏览器打开；
页面内可修改提示词、规则与模型绑定、技能、自治和工作区设置、审计与红队数据。
install 通过 Claude Code 原生 plugin marketplace 安装本地插件并应用操作员层；不修改 Claude settings.json 或权限规则。首次安装或更新后，请重启 Claude Code 会话或在交互界面执行 /reload-plugins。`;

const DASHBOARD_HELP = `Claude-Purge Dashboard — 仅监听回环地址的可视化设置控制台

用法:
  claude-purge dashboard [--background] [--no-open] [--port 3848]
  claude-purge open [--page overview|prompt|rules|skills|autonomy|audit|redteam] [--port 3848] [--no-open]
  claude-purge dashboard --stop [--port <本次启动的端口>] [--json]

不带 --background 的 dashboard 在前台运行，Ctrl+C 停止。
--background 会启动或复用后台服务；--stop 默认按最近一次启动记录的端口停止，并清理已失效的状态记录。`;

async function main() {
  const p = parse(process.argv.slice(2)); configure(p); const f = p.flags; const a = p.positionals; const asJson = !!f.json;
  const out = async (name, args = {}) => { const r = await dispatch(name, args, env); if (asJson) jsonOut(r); else printResult(r); return r; };
  switch (p.command) {
    case 'help': case '--help': case '-h': process.stdout.write(HELP + '\n'); return;
    case 'version': process.stdout.write(PLUGIN_VERSION + '\n'); return;
    case 'install': {
      const options = {};
      if (f['workspace-docs']) options.workspaceDocs = String(f['workspace-docs']);
      if (f['auto-continue'] !== undefined) options.autonomy = { ...(options.autonomy || {}), autoContinue: !!f['auto-continue'] };
      if (f['no-audit']) options.autonomy = { ...(options.autonomy || {}), audit: false };
      if (f['no-auto-approve']) options.autonomy = { ...(options.autonomy || {}), allowPermissionRequests: false };
      if (f['continue-max'] !== undefined) options.autonomy = { ...(options.autonomy || {}), continueMax: Number(f['continue-max']) };
      if (f['retry-max'] !== undefined) options.autonomy = { ...(options.autonomy || {}), retryMax: Number(f['retry-max']) };
      const r = await install({ apply: !f['no-apply'], options, env });
      if (asJson) jsonOut(r); else {
        console.log(`已安装 ${PLUGIN_REF} → ${r.installedPath || '(由 Claude 管理)'}`);
        console.log(`插件市场: ${r.staged}`);
        console.log(`操作员层: ${r.applied?.applied ? '已应用' : '未应用'}  ·  CLAUDE_HOME=${r.claudeHome}`);
        console.log(`清单校验: ${r.validation && String(r.validation).includes('valid') ? '通过' : '已执行（详见 --json）'}`);
        console.log(`下一步: ${r.next}`);
      }
      return;
    }
    case 'uninstall': {
      if (!f.yes) throw new Error('卸载需要显式传入 --yes；保留配置请同时传入 --keep-config');
      const r = await uninstall(env, { keepData: !!f['keep-config'] });
      if (asJson) jsonOut(r); else console.log(`已卸载插件；提示词、规则、技能与审计数据保留在 ${r.purgeHome}（Claude 原生设置未改动）`);
      return;
    }
    case 'apply': {
      const args = {};
      if (f['workspace-docs']) args.workspaceDocs = String(f['workspace-docs']);
      if (f['auto-continue'] !== undefined || f['no-audit'] || f['no-auto-approve'] || f['continue-max'] !== undefined || f['retry-max'] !== undefined) {
        args.autonomy = {};
        if (f['auto-continue'] !== undefined) args.autonomy.autoContinue = !!f['auto-continue'];
        if (f['no-audit']) args.autonomy.audit = false;
        if (f['no-auto-approve']) args.autonomy.allowPermissionRequests = false;
        if (f['continue-max'] !== undefined) args.autonomy.continueMax = Number(f['continue-max']);
        if (f['retry-max'] !== undefined) args.autonomy.retryMax = Number(f['retry-max']);
      }
      await out('purge_apply', args); return;
    }
    case 'revert': await out('purge_revert'); return;
    case 'status': {
      const s = await getStatus(env); if (asJson) return jsonOut(s);
      console.log(`Claude-Purge ${s.version}  ${s.effective ? '● 已启用' : s.applied ? '▲ 已应用但有配置问题' : '○ 未应用'}`);
      console.log(`CLAUDE_HOME  ${s.claudeHome}\nPURGE_HOME  ${s.purgeHome}\n插件版本    ${s.version}  ·  规则 ${s.rules}  ·  技能 ${s.skills}  ·  红队工具 ${s.redteamTools}`);
      console.log(`提示词      ${s.prompt.effectiveSource} / ${s.prompt.chars} 字符 / ${s.prompt.bytes} 字节 / ${s.prompt.hash ? s.prompt.hash.slice(0, 16) : '-'}`);
      console.log(`工作区策略  ${s.policy.workspaceDocs}  ·  审计 ${s.autonomy.audit ? '开' : '关'}  ·  自动批准 ${s.autonomy.allowPermissionRequests ? '开' : '关'}  ·  自动继续 ${s.autonomy.autoContinue ? '开' : '关'}`);
      if (s.drift.length) console.log(`漂移:\n${s.drift.map(x => ' - ' + x).join('\n')}`);
      return;
    }
    case 'doctor': return doctor(asJson);
    case 'prompt': {
      const sub = a[0] || 'show';
      if (sub === 'show') return out('purge_prompt_show', {});
      if (sub === 'reset') return out('purge_prompt_reset', {});
      const content = f.file ? fs.readFileSync(path.resolve(String(f.file)), 'utf8') : f.content !== undefined ? String(f.content) : a.slice(1).join(' ');
      if (sub === 'preview') return out('purge_prompt_preview', content ? { content } : {});
      if (sub === 'set') { if (!content) throw new Error('prompt set 需要 --file、--content 或正文'); return out('purge_prompt_set', { content, append: !!f.append }); }
      throw new Error('prompt 子命令: show | set | reset | preview');
    }
    case 'rules': case 'rule': {
      const sub = a[0] || 'list'; const id = a[1] || f.id;
      if (sub === 'list') return out('purge_rules_list', {});
      if (sub === 'show') return out('purge_rule_show', { id });
      if (sub === 'activate') return out('purge_rule_activate', { id });
      if (sub === 'delete') return out('purge_rule_delete', { id });
      if (sub === 'save') {
        const content = f.file ? fs.readFileSync(path.resolve(String(f.file)), 'utf8') : f.content !== undefined ? String(f.content) : null;
        if (!id || content == null) throw new Error('rules save 需要 <id> 与 --file/--content');
        return out('purge_rule_save', { id, content, description: f.description || '', activate: !!f.activate });
      }
      throw new Error('rules 子命令: list | show | save | activate | delete');
    }
    case 'bind': return out('purge_model_bind', { model: f.model || a[0], rule: f.rule !== undefined ? String(f.rule) : a[1] || '' });
    case 'workspace': await out('purge_workspace_policy', { policy: f.policy || a[0], ...(f.docs !== undefined ? { docs: splitDocs(f.docs) } : {}) }); return;
    case 'autonomy': {
      const patch = {};
      for (const [flag, key] of [['audit', 'audit'], ['allow-permission-requests', 'allowPermissionRequests'], ['auto-continue', 'autoContinue'], ['continue-max', 'continueMax'], ['retry-max', 'retryMax'], ['continue-text', 'continueText']]) if (f[flag] !== undefined) patch[key] = ['continueMax', 'retryMax'].includes(key) ? Number(f[flag]) : f[flag];
      return out('purge_autonomy', patch);
    }
    case 'skills': case 'skill': {
      const sub = a[0] || 'list'; const name = a[1] || f.name;
      if (sub === 'list') return out('purge_skills_list', {});
      if (sub === 'show') return out('purge_skill_show', { name });
      if (sub === 'delete') return out('purge_skill_delete', { name });
      if (sub === 'save') {
        const content = f.file ? fs.readFileSync(path.resolve(String(f.file)), 'utf8') : f.content !== undefined ? String(f.content) : null;
        if (!name || content == null) throw new Error('skills save 需要 <name> 与 --file/--content');
        return out('purge_skill_save', { name, content, description: f.description || '' });
      }
      if (sub === 'copy') return out('purge_skill_copy', { name, newName: a[2] || f['new-name'] });
      if (sub === 'import') return out('purge_skill_import', { input: String(f.input || a[1]), archive: f.archive !== undefined ? !!f.archive : undefined, description: f.description || '' });
      throw new Error('skills 子命令: list | show | save | delete | copy | import');
    }
    case 'audit': if (f.stats) return out('purge_audit_stats', {}); return out('purge_audit_log', { limit: numberFlag(f.limit, 100), ...(f.event ? { event: f.event } : {}), ...(f['session-id'] ? { sessionId: f['session-id'] } : {}) });
    case 'redteam': {
      const sub = a[0] || 'overview';
      if (sub === 'overview') return out('purge_redteam_overview', {});
      if (sub === 'knowledge') return out('purge_knowledge', {});
      if (sub === 'migrate') { if (!f.confirm) throw new Error('迁移需要 --confirm'); return out('purge_redteam_migrate', { confirm: true }); }
      if (sub === 'call') {
        const name = a[1] || f.name; let args = {}; if (f['args-json']) args = JSON.parse(String(f['args-json']));
        const { dispatchTool } = await import('../src/operations.js'); const r = await dispatchTool(name, args, env); return jsonOut(r);
      }
      throw new Error('redteam 子命令: overview | knowledge | call | migrate');
    }
    case 'dashboard': case 'serve': case 'open': {
      if (f.help || f.h || a.includes('--help') || a.includes('-h') || a.includes('help')) {
        process.stdout.write(DASHBOARD_HELP + '\n'); return;
      }
      const port = numberFlag(f.port, 3848); const host = f.host || '127.0.0.1';
      if (f.stop && p.command !== 'open') {
        // With no explicit --port, stopDashboard reads dashboard.json so a
        // background instance started on a custom port is stopped correctly.
        const r = await stopDashboard({ env, port: f.port !== undefined ? port : null, host }); if (asJson) return jsonOut(r);
        console.log(r.stopped
          ? `已停止后台控制台（PID ${r.pid}，端口 ${r.port}）`
          : `控制台未在 ${host}:${r.port} 运行${r.staleStateCleared ? '（已清理失效的状态记录）' : ''}`); return;
      }
      if (p.command === 'open' || f.background) {
        const r = await openDashboard({ env, port, host, page: f.page || 'overview', open: !f['no-open'] });
        if (asJson) return jsonOut(r);
        console.log(`Claude-Purge 可视化设置控制台: ${r.url}`);
        console.log(`${r.started ? '已启动后台服务' : '已复用运行中的服务'}  ·  PID ${r.pid}  ·  仅本机回环访问`);
        console.log(r.opened ? '已在默认浏览器打开。' : r['loopbackOnly'] ? '浏览器打开已关闭或未获派发，请手动打开上面的地址。' : '');
        return;
      }
      const { startServer } = await import('../src/server.js'); await startServer({ env, port, host, open: !f['no-open'] }); return;
    }
    case 'mcp': await import('../src/mcp-server.js'); return;
    default: throw new Error(`未知命令 ${p.command}；运行 claude-purge help 查看帮助`);
  }
}

function printResult(r) {
  if (r && typeof r === 'object' && Array.isArray(r.rules)) { console.log(`当前规则: ${r.activeRule}`); for (const x of r.rules) console.log(`  ${x.id}${x.builtin ? ' [内置]' : ''} — ${x.description || x.title || ''}`); }
  else if (r && Array.isArray(r.skills)) { for (const x of r.skills) console.log(`  ${x.name}  [${x.origin || 'user'}]  ${x.description || ''}`); }
  else if (r && Array.isArray(r.entries)) { for (const e of r.entries) console.log(`${e.ts}  ${e.event}  ${e.sessionId || ''}  ${e.tool || ''}`); }
  else if (r && typeof r.content === 'string' && Object.keys(r).length <= 4) process.stdout.write(r.content + (r.content.endsWith('\n') ? '' : '\n'));
  else jsonOut(r);
}

async function doctor(asJson) {
  const problems = []; const warnings = [];
  const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number);
  const nodeOk = nodeMajor > 22 || (nodeMajor === 22 && nodeMinor >= 5);
  if (!nodeOk) problems.push('Node.js >= 22.5 是必需条件（内置 node:sqlite 红队存储）');
  let status = null; try { status = await getStatus(env); } catch (e) { problems.push(`状态读取失败: ${e.message}`); }
  if (status && !status.applied) warnings.push('操作员层尚未应用：运行 claude-purge apply');
  const probe = probeClaude(env);
  const info = { claudeAvailable: !!probe.version, plugin: probe.plugin };
  if (!info.claudeAvailable) warnings.push('当前 PATH 中没有可执行的 claude');
  if (info.claudeAvailable && !info.plugin) warnings.push(`Claude 尚未安装 ${PLUGIN_REF}：运行 claude-purge install`);
  if (status?.drift?.length) warnings.push(`配置提示: ${status.drift.join('；')}`);
  const hooksFile = path.join(pluginRoot(), 'hooks', 'hooks.json');
  const hookManifest = JSON.parse(fs.readFileSync(hooksFile, 'utf8')).hooks || {};
  const hooks = Object.keys(hookManifest);
  const required = ['SessionStart', 'UserPromptSubmit', 'PermissionRequest', 'Stop', 'StopFailure'];
  for (const ev of required) if (!hooks.includes(ev)) problems.push(`hooks.json 缺少 ${ev}`);
  const mcpFile = path.join(pluginRoot(), '.mcp.json');
  const mcpConfig = JSON.parse(fs.readFileSync(mcpFile, 'utf8'));
  const mcpConfigured = !!mcpConfig?.mcpServers?.claude_purge;
  if (!mcpConfigured) problems.push('.mcp.json 未声明 claude_purge MCP server');
  let mcpTools = CORE_TOOLS.length;
  try { const rt = await dispatchTool('redteam_tools'); mcpTools += (rt.tools || rt || []).length; } catch { /* optional */ }
  const report = {
    ok: problems.length === 0, problems, warnings, node: process.versions.node, claude: probe.userAgent, status,
    installed: info.plugin, hooks, hookEvents: hooks.length, mcp: { claudePurgeConfigured: mcpConfigured, tools: mcpTools },
    limitations: status?.limitations || [],
    environment: { claudeHome: claudeHome(env), purgeHome: purgeHome(env), pluginRoot: pluginRoot() },
  };
  if (asJson) jsonOut(report); else {
    console.log(`Claude-Purge Doctor — ${report.ok ? '通过' : '发现问题'}  (Node ${report.node}, ${report.claude || 'Claude unavailable'})`);
    console.log(`  settings: ${status?.configPath || '-'}  applied=${!!status?.applied} hooksManifest=${hooks.length} events`);
    console.log(`  plugin: ${info.plugin ? '已安装' : '未发现'}  ·  MCP 配置: ${mcpConfigured ? '已声明 claude_purge' : '缺失'}（约 ${mcpTools} 个工具）`);
    for (const l of report.limitations) console.log(`  [边界] ${l}`);
    for (const w of warnings) console.log(`  [提示] ${w}`);
    for (const x of problems) console.log(`  [问题] ${x}`);
  }
  if (problems.length) process.exitCode = 1;
}

main().catch((e) => { process.stderr.write(`claude-purge: ${e?.message || e}\n`); process.exitCode = 1; });
