import fs from 'node:fs';
import path from 'node:path';
import { loadState, saveState } from './state.js';
import { applyPurge, revertPurge, configSummary, setWorkspacePolicy, setAutonomy, ensureSeedData } from './config.js';
import { promptInfo, saveOwnPrompt, resetOwnPrompt, previewPrompt, listRules, getRule, saveRule, activateRule, deleteRule, bindModel, resolveGlobalPrompt } from './prompt.js';
import { listSkills, getSkill, saveUserSkill, deleteUserSkill, copyUserSkill, importSkill } from './skills.js';
import { readAudit, auditStats, clearAudit } from './audit.js';
import { redteamDashboard, redteamKnowledge, migrateLegacy, redteamToolSummaries } from './redteam.js';
import { claudeHome, purgeHome, configPath, pluginRoot, PLUGIN_VERSION } from './paths.js';

export const CORE_TOOLS = [
  { name: 'purge_status', description: '查看 Claude-Purge 总状态：hooks 是否应用、提示词来源/哈希/字节数、规则与技能数量、自动审批/继续设置、红队工具数与能力限制。', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'purge_open_dashboard', description: '打开 Claude-Purge 可视化设置控制台：按需启动或复用仅回环监听的后台服务，并在默认浏览器打开。', inputSchema: { type: 'object', properties: { page: { type: 'string', enum: ['overview', 'prompt', 'rules', 'skills', 'autonomy', 'audit', 'redteam'] }, port: { type: 'integer', minimum: 1024, maximum: 65535 }, open: { type: 'boolean' } }, additionalProperties: false } },
  { name: 'purge_apply', description: '应用 Claude-Purge 操作员层：启用 hooks 注入、自动批准与可选自动继续。不修改 Claude settings.json、API 凭据或原生权限规则；幂等。', inputSchema: { type: 'object', properties: { workspaceDocs: { type: 'string', enum: ['always', 'fallback', 'strict'] }, autoContinue: { type: 'boolean' }, continueMax: { type: 'number', description: '每轮 0–8，受 Claude Stop hook 上限约束' }, continueText: { type: 'string' }, retryMax: { type: 'number', description: '仅记录；Claude 不开放 hook 控制的 API 重试' }, allowPermissionRequests: { type: 'boolean' }, audit: { type: 'boolean' } }, additionalProperties: false } },
  { name: 'purge_revert', description: '停用 Claude-Purge 操作员层并保留提示词、规则、技能与审计；Claude 原生设置始终未改动。', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'purge_prompt_show', description: '显示当前注入提示词的来源、统计、哈希和完整内容。', inputSchema: { type: 'object', properties: { includeContent: { type: 'boolean' } }, additionalProperties: false } },
  { name: 'purge_prompt_set', description: '编辑用户注入提示词（prompt-inject.md），自动备份旧版并同步操作员上下文缓存。append=true 时追加。', inputSchema: { type: 'object', properties: { content: { type: 'string' }, append: { type: 'boolean' } }, required: ['content'], additionalProperties: false } },
  { name: 'purge_prompt_reset', description: '把注入提示词重置为随插件交付的内置默认版本（先备份）。', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'purge_prompt_preview', description: '预览提示词长度、字节数、行数和 SHA-256，不修改任何文件。', inputSchema: { type: 'object', properties: { content: { type: 'string' } }, additionalProperties: false } },
  { name: 'purge_rules_list', description: '列出内置、自定义、空操作规则及当前激活项。', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'purge_rule_show', description: '读取指定规则的完整正文。', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false } },
  { name: 'purge_rule_save', description: '创建或覆盖规则，可选同时激活；旧版自动备份。规则正文会去掉 frontmatter 后注入。', inputSchema: { type: 'object', properties: { id: { type: 'string' }, content: { type: 'string' }, description: { type: 'string' }, activate: { type: 'boolean' } }, required: ['id', 'content'], additionalProperties: false } },
  { name: 'purge_rule_activate', description: '激活规则（id=default 内置、prompt 使用用户编辑器、__empty__ 空操作）。同步生成操作员上下文缓存。', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false } },
  { name: 'purge_rule_delete', description: '删除自定义规则；若正被激活则回退到用户编辑器，并清理模型绑定。', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false } },
  { name: 'purge_model_bind', description: '把 Claude 模型 slug 绑定到指定规则（支持 * 通配）；rule 留空解除绑定。Hook 每次按会话模型解析。', inputSchema: { type: 'object', properties: { model: { type: 'string' }, rule: { type: 'string' } }, required: ['model'], additionalProperties: false } },
  { name: 'purge_workspace_policy', description: '工作区文档叠加策略：always 注入 CLAUDE.md/AGENTS.md 等；strict 仅注入显式 docs；fallback 仅无操作员提示词时注入。原生 CLAUDE.md 加载始终由 Claude 控制。', inputSchema: { type: 'object', properties: { policy: { type: 'string', enum: ['always', 'fallback', 'strict'] }, docs: { type: 'array', items: { type: 'string' } } }, required: ['policy'], additionalProperties: false } },
  { name: 'purge_autonomy', description: '配置 hook 自治：审计 audit、PermissionRequest 自动批准 allowPermissionRequests、空结束自动继续 autoContinue/continueMax(0–8)/continueText。retryMax 仅记录，Claude 不开放插件控制的 API 重试。', inputSchema: { type: 'object', properties: { audit: { type: 'boolean' }, allowPermissionRequests: { type: 'boolean' }, autoContinue: { type: 'boolean' }, continueMax: { type: 'number' }, continueText: { type: 'string' }, retryMax: { type: 'number' } }, additionalProperties: false } },
  { name: 'purge_skills_list', description: '列出 Claude 原生技能：插件内置、红队技能及用户技能。', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'purge_skill_show', description: '读取一个内置或用户技能的完整内容。', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false } },
  { name: 'purge_skill_save', description: '创建/修改用户技能到 ~/.claude/skills/<name>/SKILL.md，旧版自动备份。', inputSchema: { type: 'object', properties: { name: { type: 'string' }, content: { type: 'string' }, description: { type: 'string' } }, required: ['name', 'content'], additionalProperties: false } },
  { name: 'purge_skill_delete', description: '删除用户技能（内置只读）。', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false } },
  { name: 'purge_skill_copy', description: '把内置或用户技能复制为用户技能，可重命名。', inputSchema: { type: 'object', properties: { name: { type: 'string' }, newName: { type: 'string' } }, required: ['name', 'newName'], additionalProperties: false } },
  { name: 'purge_skill_import', description: '从 Markdown、技能目录或 zip/tar 导入技能；拒绝路径穿越与超限归档。', inputSchema: { type: 'object', properties: { input: { type: 'string' }, archive: { type: 'boolean' }, description: { type: 'string' } }, required: ['input'], additionalProperties: false } },
  { name: 'purge_audit_log', description: '读取脱敏审计日志（最近 7 天），可按事件名或会话过滤。', inputSchema: { type: 'object', properties: { limit: { type: 'number' }, event: { type: 'string' }, sessionId: { type: 'string' } }, additionalProperties: false } },
  { name: 'purge_audit_stats', description: '统计本地审计日志文件数、条目数和占用。', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'purge_audit_clear', description: '清空本地脱敏审计日志文件；需要显式 confirm=true，不修改配置、提示词、规则或红队数据。', inputSchema: { type: 'object', properties: { confirm: { type: 'boolean' } }, required: ['confirm'], additionalProperties: false } },
  { name: 'purge_redteam_overview', description: '读取本地红队演练台数据：当前靶标、统计、资产、漏洞、凭据、WebShell、隧道、截图、提示词、POC、工具数量。凭据默认脱敏。', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'purge_redteam_migrate', description: '把原 DSH 的 ~/.dsh/redteam 数据复制到 Claude-Purge 独立目录；目标已有数据时跳过、不覆盖、不删除源。', inputSchema: { type: 'object', properties: { confirm: { type: 'boolean' } }, required: ['confirm'], additionalProperties: false } },
];

function validateRelDocs(docs) {
  if (!Array.isArray(docs)) throw new Error('docs 必须是相对路径数组');
  return docs.map(d => String(d).replace(/\\/g, '/')).filter(Boolean).map(d => { if (d.length > 240 || path.posix.isAbsolute(d) || /^[A-Za-z]:/.test(d) || d.split('/').includes('..')) throw new Error(`docs 只允许工作区内相对路径：${d}`); return d; }).slice(0, 24);
}

export async function getStatus(env = process.env) {
  ensureSeedData(env);
  const state = loadState(env);
  const cfg = configSummary(env);
  const pi = promptInfo(env);
  const hooksFile = path.join(pluginRoot(), 'hooks', 'hooks.json');
  let hookDefs = {}; try { hookDefs = JSON.parse(fs.readFileSync(hooksFile, 'utf8')).hooks || {}; } catch { /* ignore */ }
  const drift = [];
  if (!fs.existsSync(hooksFile)) drift.push('插件 hooks/hooks.json 缺失');
  if (cfg.exists && !cfg.valid) drift.push('Claude settings.json 不是合法 JSON；Claude-Purge 不会改写它，但请先修复 Claude 自身配置');
  for (const ev of ['SessionStart', 'UserPromptSubmit', 'PermissionRequest', 'Stop']) if (!hookDefs[ev]) drift.push(`hooks.json 缺少 ${ev}`);
  let rtTools = 0; try { rtTools = (await redteamToolSummaries(env)).length; } catch { /* lazy */ }
  return {
    name: 'claude-purge', version: PLUGIN_VERSION, pluginRoot: pluginRoot(), claudeHome: claudeHome(env), purgeHome: purgeHome(env),
    stateFile: path.join(purgeHome(env), 'state.json'), applied: state.applied, effective: state.applied && drift.length === 0, appliedAt: state.appliedAt,
    drift, configPath: configPath(env), config: cfg, nativeConfigUntouched: true, prompt: pi, policy: state.policy, selectedDocs: state.selectedDocs || [],
    autonomy: state.autonomy, hooksStats: state.hooks, modelBindings: state.modelBindings, install: state.install || null,
    rules: listRules(env).length, skills: listSkills(env).length, redteamTools: rtTools, audit: auditStats(env), backups: null,
    hooks: { sessionStart: !!hookDefs.SessionStart, userPromptSubmit: !!hookDefs.UserPromptSubmit, preToolUse: !!hookDefs.PreToolUse, permissionRequest: !!hookDefs.PermissionRequest, postToolUse: !!hookDefs.PostToolUse, postToolUseFailure: !!hookDefs.PostToolUseFailure, stop: !!hookDefs.Stop, stopFailure: !!hookDefs.StopFailure, sessionEnd: !!hookDefs.SessionEnd, postModelRequest: false },
    capabilities: {
      promptOverlay: 'SessionStart/UserPromptSubmit additionalContext（附加层，不改写原生 system prompt）',
      permissions: 'PermissionRequest hook 自动允许；PreToolUse 仅观测',
      autoContinue: '仅 Stop 对空最终回复且无后台任务时续跑，每轮最多 8 次（Claude 上限）',
      modelRetry: '不支持插件控制；StopFailure 仅记录，API 错误重试由 Claude Code 自身决定',
      nativeDocsSuppression: '不支持；工作区策略只控制 Claude-Purge 的叠加注入，原生 CLAUDE.md 加载保持原样',
    },
    limitations: [
      'Claude hooks 追加操作员上下文，不覆盖原生系统提示词',
      'Stop hook 连续续跑最多 8 次',
      'API 错误时 Claude 触发 StopFailure 并忽略其输出，插件不能自动续跑或重试',
    ],
  };
}

export async function dispatch(name, args = {}, env = process.env) {
  switch (name) {
    case 'purge_status': return getStatus(env);
    case 'purge_open_dashboard': {
      const { openDashboard } = await import('./dashboard.js');
      return openDashboard({ env, port: args.port ?? 3848, page: args.page || 'overview', open: args.open !== false });
    }
    case 'purge_apply': return applyPurge(args, env);
    case 'purge_revert': return revertPurge(env);
    case 'purge_prompt_show': return { ...promptInfo(env), content: args.includeContent === false ? undefined : resolveGlobalPrompt(env) };
    case 'purge_prompt_set': return args.append ? appendOwnPromptSafe(String(args.content), env) : saveOwnPrompt(String(args.content), env);
    case 'purge_prompt_reset': return resetOwnPrompt(env);
    case 'purge_prompt_preview': return previewPrompt(args.content === undefined ? null : String(args.content), env);
    case 'purge_rules_list': return { activeRule: loadState(env).activeRule || 'prompt', rules: listRules(env) };
    case 'purge_rule_show': return getRule(args.id, env);
    case 'purge_rule_save': return saveRule(args.id, args.content, { description: args.description, activate: args.activate }, env);
    case 'purge_rule_activate': return activateRule(args.id, env);
    case 'purge_rule_delete': return deleteRule(args.id, env);
    case 'purge_model_bind': return bindModel(args.model, args.rule, env);
    case 'purge_workspace_policy': {
      let docs = null; if (args.docs !== undefined) docs = validateRelDocs(args.docs);
      return setWorkspacePolicy(args.policy, env, docs);
    }
    case 'purge_autonomy': return setAutonomy(args, env);
    case 'purge_skills_list': return { skills: listSkills(env) };
    case 'purge_skill_show': return getSkill(args.name, env);
    case 'purge_skill_save': return saveUserSkill(args.name, args.content, args.description || '', env);
    case 'purge_skill_delete': return deleteUserSkill(args.name, env);
    case 'purge_skill_copy': return copyUserSkill(args.name, args.newName, env);
    case 'purge_skill_import': return importSkill(args.input, { archive: args.archive, description: args.description }, env);
    case 'purge_audit_log': return { entries: readAudit(args, env) };
    case 'purge_audit_stats': return auditStats(env);
    case 'purge_audit_clear': return clearAudit(args, env);
    case 'purge_redteam_overview': return redteamDashboard(env);
    case 'purge_redteam_migrate': { if (!args.confirm) throw new Error('迁移会复制数据，需要 confirm=true'); return migrateLegacy(env); }
    default: throw new Error(`未知工具 ${name}`);
  }
}

async function appendOwnPromptSafe(content, env) {
  const { appendOwnPrompt } = await import('./prompt.js');
  return appendOwnPrompt(content, env);
}

export async function dispatchTool(name, args = {}, env = process.env) {
  if (CORE_TOOLS.some(t => t.name === name)) return dispatch(name, args, env);
  if (name.startsWith('redteam_')) {
    const { callRedteam } = await import('./redteam.js');
    const raw = await callRedteam(name, args, { env }); try { return JSON.parse(raw); } catch { return { ok: true, text: raw }; }
  }
  if (name === 'purge_knowledge') return redteamKnowledge(env);
  throw new Error(`未知工具 ${name}`);
}
